package exchange

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/ArchdevilForge/kairos/internal/data"
	"github.com/ArchdevilForge/kairos/internal/types"
	"github.com/coder/websocket"
)

func TestKlineMux_IdleShutdownAndReconnect(t *testing.T) {
	var connCount atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		c, err := websocket.Accept(w, r, nil)
		if err != nil {
			return
		}
		defer func() { _ = c.CloseNow() }()

		n := connCount.Add(1)
		// Wait for subscribe frame.
		readCtx, cancel := context.WithTimeout(r.Context(), 3*time.Second)
		_, raw, err := c.Read(readCtx)
		cancel()
		if err != nil {
			return
		}
		var sub struct {
			Topic string `json:"topic"`
		}
		_ = json.Unmarshal(raw, &sub)

		payload, _ := json.Marshal(map[string]any{
			"topic": sub.Topic,
			"ts":    1700000000 + int64(n)*60,
			"close": 100.0 + float64(n),
		})
		_ = c.Write(r.Context(), websocket.MessageText, payload)

		if n == 1 {
			// Force reconnect on first connection.
			_ = c.Close(websocket.StatusGoingAway, "force reconnect")
			return
		}
		// Keep second connection alive until client disconnects.
		for {
			if _, _, err := c.Read(r.Context()); err != nil {
				return
			}
		}
	}))
	defer srv.Close()

	wsURL := "ws" + strings.TrimPrefix(srv.URL, "http")
	pool := newKlineMuxPool[string]()
	hooks := klineMuxHooks[string]{
		name:           "test",
		idleGrace:      40 * time.Millisecond,
		initialBackoff: 15 * time.Millisecond,
		subscribeOne: func(ctx context.Context, wconn *wsTextConn, key string) error {
			return wconn.writeJSON(ctx, map[string]string{"topic": key})
		},
		subscribeAll: func(ctx context.Context, wconn *wsTextConn, keys []string) error {
			for _, k := range keys {
				if err := wconn.writeJSON(ctx, map[string]string{"topic": k}); err != nil {
					return err
				}
			}
			return nil
		},
		handleMessage: func(_ context.Context, _ *wsTextConn, msg []byte) (string, []types.Candle, []bool, bool, error) {
			var p struct {
				Topic string  `json:"topic"`
				TS    int64   `json:"ts"`
				Close float64 `json:"close"`
			}
			if err := json.Unmarshal(msg, &p); err != nil || p.Topic == "" {
				return "", nil, nil, false, nil
			}
			return p.Topic, []types.Candle{{Timestamp: p.TS, Close: p.Close}}, []bool{true}, true, nil
		},
	}

	mux := pool.get(wsURL, hooks)
	ctx, cancel := context.WithCancel(context.Background())

	gotCh := make(chan types.Candle, 4)
	errCh := make(chan error, 1)
	go func() {
		errCh <- mux.subscribe(ctx, "BTCUSDT", func(c types.Candle, _ bool) {
			gotCh <- c
		})
	}()

	// Expect two candles: one from initial connection, one after reconnect.
	for i := 1; i <= 2; i++ {
		select {
		case c := <-gotCh:
			wantClose := 100.0 + float64(i)
			if c.Close != wantClose {
				t.Fatalf("candle %d close = %v, want %v", i, c.Close, wantClose)
			}
		case <-time.After(3 * time.Second):
			t.Fatalf("timed out waiting for candle %d (connections=%d)", i, connCount.Load())
		}
	}

	// Cancel subscriber and verify idle-grace closes the mux and removes it from the pool.
	cancel()
	if err := <-errCh; err != context.Canceled {
		t.Fatalf("subscribe err = %v, want context.Canceled", err)
	}

	deadline := time.Now().Add(2 * time.Second)
	for !mux.isClosed() && time.Now().Before(deadline) {
		time.Sleep(10 * time.Millisecond)
	}
	if !mux.isClosed() {
		t.Fatal("expected mux to close after idle grace elapsed")
	}

	fresh := pool.get(wsURL, hooks)
	if fresh == mux {
		t.Fatal("expected pool.get to return a new mux after idle close")
	}
	pool.reset()
	if !fresh.isClosed() {
		t.Fatal("expected pool.reset to close active mux")
	}
}

func TestTradableCatalogCache_SingleFlightAndReset(t *testing.T) {
	var calls atomic.Int32
	blockCh := make(chan struct{})
	startedCh := make(chan struct{}, 2)

	cache := &tradableCatalogCache{
		ttl:          50 * time.Millisecond,
		fetchTimeout: 2 * time.Second,
		fetch: func(_ context.Context) ([]TradableInstrument, map[string]bool, error) {
			n := calls.Add(1)
			startedCh <- struct{}{}
			if n == 1 {
				<-blockCh
			}
			sym := "BTC/USDT:USDT"
			if n >= 2 {
				sym = "ETH/USDT:USDT"
			}
			return []TradableInstrument{{Symbol: sym, SymbolType: "crypto"}}, map[string]bool{sym: true}, nil
		},
	}

	// Launch 5 concurrent cold callers; all must share single in-flight fetch.
	const waiters = 5
	var wg sync.WaitGroup
	results := make([][]TradableInstrument, waiters)
	errs := make([]error, waiters)
	for i := 0; i < waiters; i++ {
		wg.Add(1)
		go func(idx int) {
			defer wg.Done()
			cat, _, err := cache.fetchCatalog(context.Background())
			results[idx] = cat
			errs[idx] = err
		}(i)
	}

	<-startedCh
	// Give other goroutines a chance to attach to inFlight.
	time.Sleep(20 * time.Millisecond)
	if got := calls.Load(); got != 1 {
		t.Fatalf("expected 1 in-flight fetch call, got %d", got)
	}
	close(blockCh)
	wg.Wait()

	for i := 0; i < waiters; i++ {
		if errs[i] != nil || len(results[i]) != 1 || results[i][0].Symbol != "BTC/USDT:USDT" {
			t.Fatalf("waiter %d got (%v, %v), want BTC/USDT:USDT", i, results[i], errs[i])
		}
	}

	// Non-blocking resolution hits warm cache.
	if resolved, known, allowed := cache.resolveNonBlocking("BTC/USDT:USDT"); !known || !allowed || resolved != "BTC/USDT:USDT" {
		t.Fatalf("resolveNonBlocking = (%q, %v, %v), want (BTC/USDT:USDT, true, true)", resolved, known, allowed)
	}

	// Reset invalidates cache and increments generation so next fetch refreshes.
	cache.reset()
	if _, _, ok := cache.tryGet(); ok {
		t.Fatal("expected tryGet to miss after reset")
	}

	cat, allow, err := cache.fetchCatalog(context.Background())
	if err != nil {
		t.Fatalf("fetchCatalog after reset: %v", err)
	}
	if len(cat) != 1 || cat[0].Symbol != "ETH/USDT:USDT" || !allow["ETH/USDT:USDT"] {
		t.Fatalf("unexpected catalog after reset: %+v %+v", cat, allow)
	}
	if got := calls.Load(); got != 2 {
		t.Fatalf("expected 2 total fetch calls, got %d", got)
	}
}

func TestTradableCatalogCache_ResetDiscardsStaleInFlight(t *testing.T) {
	started := make(chan struct{})
	release := make(chan struct{})
	var calls atomic.Int32

	cache := &tradableCatalogCache{
		ttl:          time.Hour,
		fetchTimeout: 2 * time.Second,
		fetch: func(_ context.Context) ([]TradableInstrument, map[string]bool, error) {
			n := calls.Add(1)
			if n == 1 {
				close(started)
				<-release
				return []TradableInstrument{{Symbol: "STALE/USDT:USDT"}}, map[string]bool{"STALE/USDT:USDT": true}, nil
			}
			return []TradableInstrument{{Symbol: "FRESH/USDT:USDT"}}, map[string]bool{"FRESH/USDT:USDT": true}, nil
		},
	}

	done := make(chan struct{})
	go func() {
		_, _, _ = cache.fetchCatalog(context.Background())
		close(done)
	}()

	<-started
	cache.reset()
	close(release)
	<-done

	// Stale result must not have been stored because generation advanced.
	if _, _, ok := cache.tryGet(); ok {
		t.Fatal("stale in-flight fetch populated cache after reset")
	}
	cat, _, err := cache.fetchCatalog(context.Background())
	if err != nil || len(cat) != 1 || cat[0].Symbol != "FRESH/USDT:USDT" {
		t.Fatalf("expected FRESH/USDT:USDT after reset, got (%+v, %v)", cat, err)
	}
}

func TestFilterTop100Universe_HysteresisCapsAndPinning(t *testing.T) {
	nowMs := time.Now().UnixMilli()
	oldListing := nowMs - int64(90*24*time.Hour/time.Millisecond)
	newListing := nowMs - int64(5*24*time.Hour/time.Millisecond)

	ptr := func(v float64) *float64 { return &v }
	tickers := map[string]*types.Ticker{
		"BTC/USDT:USDT":    {Symbol: "BTC/USDT:USDT", QuoteVolume: ptr(1e9), LastPrice: ptr(60000)},
		"ETH/USDT:USDT":    {Symbol: "ETH/USDT:USDT", QuoteVolume: ptr(5e8), LastPrice: ptr(3000)},
		"SOL/USDT:USDT":    {Symbol: "SOL/USDT:USDT", QuoteVolume: ptr(200e6), LastPrice: ptr(150)},
		"INC/USDT:USDT":    {Symbol: "INC/USDT:USDT", QuoteVolume: ptr(12e6), LastPrice: ptr(10)},   // passes via 0.75x incumbent hysteresis (11.25M floor)
		"NEWB/USDT:USDT":   {Symbol: "NEWB/USDT:USDT", QuoteVolume: ptr(12e6), LastPrice: ptr(10)},  // fails MinQuoteVol24h (15M) as non-incumbent
		"YOUNG/USDT:USDT":  {Symbol: "YOUNG/USDT:USDT", QuoteVolume: ptr(80e6), LastPrice: ptr(5)},  // fails MinListingDays
		"NOSPOT/USDT:USDT": {Symbol: "NOSPOT/USDT:USDT", QuoteVolume: ptr(80e6), LastPrice: ptr(5)}, // fails RequireSpotPair
		"OICAP/USDT:USDT":  {Symbol: "OICAP/USDT:USDT", QuoteVolume: ptr(80e6), LastPrice: ptr(5)},  // fails MaxOIToMCapRatio
		"CHURN/USDT:USDT":  {Symbol: "CHURN/USDT:USDT", QuoteVolume: ptr(600e6), LastPrice: ptr(5)}, // rank 50, Vol/OI = 30 > 20
		"TOP20/USDT:USDT":  {Symbol: "TOP20/USDT:USDT", QuoteVolume: ptr(600e6), LastPrice: ptr(5)}, // rank 10, Vol/OI = 30 <= 35 (allowed)
		"ADA/USDT:USDT":    {Symbol: "ADA/USDT:USDT", QuoteVolume: ptr(50e6), LastPrice: ptr(1)},
	}

	mcap := map[string]data.MarketCapEntry{
		"SOL":    {Rank: 5, CapUSD: 50e9},
		"INC":    {Rank: 40, CapUSD: 2e9},
		"NEWB":   {Rank: 41, CapUSD: 2e9},
		"YOUNG":  {Rank: 42, CapUSD: 2e9},
		"NOSPOT": {Rank: 43, CapUSD: 2e9},
		"OICAP":  {Rank: 44, CapUSD: 100e6},
		"CHURN":  {Rank: 50, CapUSD: 5e9},
		"TOP20":  {Rank: 10, CapUSD: 20e9},
		"ADA":    {Rank: 12, CapUSD: 15e9},
	}

	oiBySym := map[string]float64{
		"SOL/USDT:USDT":   100e6,
		"INC/USDT:USDT":   12e6, // passes 0.75x incumbent OI floor (11.25M)
		"OICAP/USDT:USDT": 80e6, // 80M / 100M = 0.80 > 0.50
		"CHURN/USDT:USDT": 20e6, // 600M / 20M = 30 > 20
		"TOP20/USDT:USDT": 20e6, // 600M / 20M = 30 <= 35 for rank <= 20
		"ADA/USDT:USDT":   30e6,
	}

	out, ok := filterTop100Universe(
		context.Background(),
		tickers,
		mcap,
		[]string{"INC/USDT:USDT"},
		10,
		UniverseFilterConfig{RequireSpotPair: true},
		top100UniverseHooks{
			loadListingMs: func(_ context.Context, _ map[string]*types.Ticker) (map[string]int64, bool) {
				m := make(map[string]int64, len(tickers))
				for sym := range tickers {
					m[sym] = oldListing
				}
				m["YOUNG/USDT:USDT"] = newListing
				return m, true
			},
			loadSpotBases: func(_ context.Context) (map[string]bool, bool) {
				return map[string]bool{
					"SOL": true, "INC": true, "NEWB": true, "YOUNG": true,
					"OICAP": true, "CHURN": true, "TOP20": true, "ADA": true,
				}, true
			},
			populateOI: func(_ context.Context, _ map[string]*types.Ticker, candidates []universeCandidate) {
				for i := range candidates {
					candidates[i].oiUSD = oiBySym[candidates[i].symbol]
				}
			},
		},
	)
	if !ok {
		t.Fatal("expected filterTop100Universe to succeed")
	}

	// BTC and ETH must be pinned first.
	if len(out) != 6 {
		t.Fatalf("unexpected filtered universe (%d): %v", len(out), out)
	}
	if out[0] != "BTC/USDT:USDT" || out[1] != "ETH/USDT:USDT" {
		t.Fatalf("expected BTC/ETH pinned first, got %v", out[:2])
	}

	gotSet := make(map[string]bool, len(out))
	for _, s := range out {
		gotSet[s] = true
	}
	for _, want := range []string{"SOL/USDT:USDT", "TOP20/USDT:USDT", "ADA/USDT:USDT", "INC/USDT:USDT"} {
		if !gotSet[want] {
			t.Errorf("expected %s in filtered universe, got %v", want, out)
		}
	}
	for _, reject := range []string{"NEWB/USDT:USDT", "YOUNG/USDT:USDT", "NOSPOT/USDT:USDT", "OICAP/USDT:USDT", "CHURN/USDT:USDT"} {
		if gotSet[reject] {
			t.Errorf("expected %s to be excluded, got %v", reject, out)
		}
	}
}

func TestReadonlyCredStore_ConcurrencyPassphraseAndRedaction(t *testing.T) {
	var reloadCalls atomic.Int32
	store := newPassphraseReadonlyCredStore("init_key_1234", "init_sec_5678", "", func() (string, string, string) {
		reloadCalls.Add(1)
		return "reloaded_key_9999", "reloaded_sec_8888", "reloaded_pass"
	})

	// Passphrase required: HasKeys is false until passphrase is set.
	if store.HasKeys() {
		t.Fatal("expected HasKeys() == false when passphrase is missing")
	}
	if store.hasPassphrase() {
		t.Fatal("expected hasPassphrase() == false")
	}
	store.setKeysWithPassphrase("", "", "my-pass")
	if !store.HasKeys() || !store.hasPassphrase() {
		t.Fatal("expected HasKeys() and hasPassphrase() to be true after setting passphrase")
	}
	if masked := store.APIKeyMasked(); masked != "init****1234" {
		t.Fatalf("APIKeyMasked() = %q, want %q", masked, "init****1234")
	}

	// Verify concurrent reads/writes/reloads are race-free.
	var wg sync.WaitGroup
	for i := 0; i < 8; i++ {
		wg.Add(1)
		go func(id int) {
			defer wg.Done()
			for j := 0; j < 50; j++ {
				store.SetKeys("abcd1234wxyz", "secret_val")
				store.setTimeOffsetMs(int64(id*100 + j))
				_ = store.HasKeys()
				_ = store.APIKeyMasked()
				_, _, _ = store.credentials()
				_, _, _ = store.credentialsWithPassphrase()
				if j%10 == 0 {
					store.ReloadKeys()
				}
			}
		}(i)
	}
	wg.Wait()
	if reloadCalls.Load() == 0 {
		t.Fatal("expected ReloadKeys to invoke reloadFn")
	}

	// Verify interface separation: only OKXAccountClient implements PassphraseAccountClient.
	var binanceCli AccountClient = NewBinanceAccountClient()
	var bybitCli AccountClient = NewBybitAccountClient()
	var okxCli AccountClient = NewOKXAccountClient()
	if _, ok := binanceCli.(PassphraseAccountClient); ok {
		t.Fatal("BinanceAccountClient must not implement PassphraseAccountClient")
	}
	if _, ok := bybitCli.(PassphraseAccountClient); ok {
		t.Fatal("BybitAccountClient must not implement PassphraseAccountClient")
	}
	if _, ok := okxCli.(PassphraseAccountClient); !ok {
		t.Fatal("OKXAccountClient must implement PassphraseAccountClient")
	}

	// Verify JSON marshaling never leaks credentials.
	okx := NewOKXAccountClient()
	okx.SetKeysWithPassphrase("SENSITIVE_KEY_123456", "SENSITIVE_SECRET_789", "SENSITIVE_PASS_000")
	raw, err := json.Marshal(okx) //nolint:staticcheck // SA9005: intentionally verifying OKXAccountClient exposes no JSON-serializable credential fields
	if err != nil {
		t.Fatalf("json.Marshal(okx): %v", err)
	}
	s := string(raw)
	for _, secret := range []string{"SENSITIVE_KEY", "SENSITIVE_SECRET", "SENSITIVE_PASS"} {
		if strings.Contains(s, secret) {
			t.Fatalf("json.Marshal leaked credential %q: %s", secret, s)
		}
	}
}

func TestExchangeTransportHooks_OverrideAndRestore(t *testing.T) {
	h := newExchangeTransportHooks("wss://default.example/ws", "https://default.example")
	if h.wsEndpoint() != "wss://default.example/ws" {
		t.Fatalf("wsEndpoint = %q", h.wsEndpoint())
	}
	if h.restEndpoint() != "https://default.example" {
		t.Fatalf("restEndpoint = %q", h.restEndpoint())
	}
	if cli := h.httpClient(0); cli.Timeout != 15*time.Second {
		t.Fatalf("default timeout = %v, want 15s", cli.Timeout)
	}

	var resets atomic.Int32
	customRT := &http.Transport{}
	restore := h.setTestHooks(customRT, "wss://override.example/ws", func() {
		resets.Add(1)
	})
	if h.transport() != customRT {
		t.Fatal("expected transport override to be active")
	}
	if h.wsEndpoint() != "wss://override.example/ws" {
		t.Fatalf("wsEndpoint = %q, want override", h.wsEndpoint())
	}
	if resets.Load() != 1 {
		t.Fatalf("resets = %d, want 1", resets.Load())
	}

	restore()
	if h.transport() != h.base {
		t.Fatal("expected base transport to be restored")
	}
	if h.wsEndpoint() != "wss://default.example/ws" {
		t.Fatalf("wsEndpoint = %q, want default", h.wsEndpoint())
	}
	if resets.Load() != 2 {
		t.Fatalf("resets = %d, want 2", resets.Load())
	}
}
