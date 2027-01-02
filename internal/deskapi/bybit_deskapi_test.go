package deskapi_test

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/ArchdevilForge/kairos/internal/cache"
	"github.com/ArchdevilForge/kairos/internal/deskapi"
	"github.com/ArchdevilForge/kairos/internal/exchange"
	"github.com/ArchdevilForge/kairos/internal/storage"
	"github.com/ArchdevilForge/kairos/internal/types"
	"github.com/coder/websocket"
)

type fnRT func(*http.Request) (*http.Response, error)

func (f fnRT) RoundTrip(r *http.Request) (*http.Response, error) { return f(r) }

func TestBybitStockPerpBarsBootstrapAndStatsBySymbol(t *testing.T) {
	rt := fnRT(func(req *http.Request) (*http.Response, error) {
		var body string
		switch req.URL.Path {
		case "/v5/market/instruments-info":
			body = `{"retCode":0,"result":{"nextPageCursor":"","list":[
				{"symbol":"BTCUSDT","contractType":"LinearPerpetual","status":"Trading","quoteCoin":"USDT","settleCoin":"USDT","launchTime":"1600000000000","symbolType":""},
				{"symbol":"NVDAUSDT","contractType":"LinearPerpetual","status":"Trading","quoteCoin":"USDT","settleCoin":"USDT","launchTime":"1700000000000","symbolType":"stock","fullName":"NVIDIA","underlyingTicker":"NVDA","marketRegion":"US"},
				{"symbol":"AMDSTOCKUSDT","contractType":"LinearPerpetual","status":"Trading","quoteCoin":"USDT","settleCoin":"USDT","launchTime":"1700000000000","symbolType":"stock","fullName":"Advanced Micro Devices","underlyingTicker":"AMD","marketRegion":"US"}
			]}}`
		case "/v5/market/tickers":
			body = `{"retCode":0,"result":{"list":[
				{"symbol":"BTCUSDT","turnover24h":"5000000000"},
				{"symbol":"NVDAUSDT","turnover24h":"120000000"},
				{"symbol":"AMDSTOCKUSDT","turnover24h":"60000000"}
			]}}`
		case "/v5/market/kline":
			body = `{"retCode":0,"result":{"list":[
				["1776003600000","129.5","130.5","129.0","130.1","1200","156000"],
				["1776002700000","128.0","129.6","127.9","129.5","1100","142000"]
			]}}`
		default:
			body = `{"retCode":0,"result":{"list":[]}}`
		}
		return &http.Response{
			StatusCode: http.StatusOK,
			Header:     http.Header{"Content-Type": []string{"application/json"}},
			Body:       io.NopCloser(strings.NewReader(body)),
		}, nil
	})
	cleanup := exchange.SetBybitTestHooks(rt, "")
	defer cleanup()

	store, err := cache.Open(filepath.Join(t.TempDir(), "desk-bybit.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = store.Close() }()

	ctx := context.Background()
	now := time.Now().Unix()
	_ = store.ReplaceSyncedTradesForExchange(ctx, "bybit", []cache.SyncedTrade{
		{
			Exchange:     "bybit",
			ID:           "trd-bybit-nvda-1",
			Symbol:       "NVDA/USDT:USDT",
			Direction:    "long",
			PositionSide: "BOTH",
			MarginMode:   "cross",
			Leverage:     10,
			EntryPrice:   128.03,
			ExitPrice:    130.08,
			Qty:          0.78,
			EntryTimeMs:  (now - 7200) * 1000,
			ExitTimeMs:   (now - 3600) * 1000,
			RealizedPnL:  1.599,
			FeeUSD:       0.0554,
			NetPnL:       1.5436,
			Margin:       9.9863,
			Status:       "closed",
		},
	})
	_ = store.ReplaceOpenPositionsForExchange(ctx, "bybit", []cache.OpenPosition{
		{
			Exchange:       "bybit",
			Symbol:         "ETH/USDT:USDT",
			PositionSide:   "BOTH",
			MarginMode:     "cross",
			Leverage:       10,
			Qty:            -0.33,
			EntryPrice:     1699.66,
			MarkPrice:      1702.63,
			UnrealizedPnL:  -0.98,
			LiqPrice:       3119.72,
			IsolatedWallet: 56.53,
			StopLoss:       1731.95,
			TakeProfit:     1605.0,
			PositionValue:  561.87,
			BreakEvenPrice: 1697.79,
			UpdatedAt:      now,
		},
	})
	_ = store.SetExchangeMeta(ctx, "bybit", "account_type", "UNIFIED")
	_ = store.SetExchangeMeta(ctx, "bybit", "margin_mode", "cross")
	_ = store.SetExchangeMeta(ctx, "bybit", "wallet_balance_usd", "471.49")
	_ = store.SetExchangeMeta(ctx, "bybit", "total_equity_usd", "469.86")
	_ = store.SetExchangeMeta(ctx, "bybit", "available_balance_usd", "413.42")
	_ = store.SetExchangeMeta(ctx, "bybit", "initial_margin_usd", "56.44")
	_ = store.SetExchangeMeta(ctx, "bybit", "unrealized_pnl_usd", "-0.98")
	_ = store.SetExchangeMeta(ctx, "bybit", "last_sync_at", "1776007200")

	srv := deskapi.NewServer(nil, store, "tok")
	defer srv.Close()
	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()

	getJSON := func(path string, dst any) int {
		req, _ := http.NewRequest(http.MethodGet, ts.URL+path, nil)
		req.Header.Set("Authorization", "Bearer tok")
		resp, err := ts.Client().Do(req)
		if err != nil {
			t.Fatalf("GET %s: %v", path, err)
		}
		defer func() { _ = resp.Body.Close() }()
		if dst != nil {
			_ = json.NewDecoder(resp.Body).Decode(dst)
		}
		return resp.StatusCode
	}

	// 1. NVDA stock perpetual bars succeed with 200 (canonical, fullName, and underlying ticker aliases).
	var nvdaBars deskapi.MarketBarsResponse
	if code := getJSON("/api/v1/market/bars?symbol=NVDA/USDT:USDT&tf=15m&limit=10", &nvdaBars); code != http.StatusOK || len(nvdaBars.Bars) != 2 {
		t.Fatalf("expected 200 + 2 NVDA bars, got code=%d len=%d", code, len(nvdaBars.Bars))
	}
	var nvidiaAliasBars deskapi.MarketBarsResponse
	if code := getJSON("/api/v1/market/bars?symbol=NVIDIA&tf=15m&limit=10", &nvidiaAliasBars); code != http.StatusOK || nvidiaAliasBars.Symbol != "NVDA/USDT:USDT" || len(nvidiaAliasBars.Bars) != 2 {
		t.Fatalf("expected NVIDIA alias to resolve to NVDA/USDT:USDT, got code=%d sym=%q len=%d", code, nvidiaAliasBars.Symbol, len(nvidiaAliasBars.Bars))
	}
	var amdAliasBars deskapi.MarketBarsResponse
	if code := getJSON("/api/v1/market/bars?symbol=AMD&tf=15m&limit=10", &amdAliasBars); code != http.StatusOK || amdAliasBars.Symbol != "AMDSTOCK/USDT:USDT" || len(amdAliasBars.Bars) != 2 {
		t.Fatalf("expected AMD alias to resolve to AMDSTOCK/USDT:USDT, got code=%d sym=%q len=%d", code, amdAliasBars.Symbol, len(amdAliasBars.Bars))
	}

	// 2. Truly unknown symbol still returns 400.
	if code := getJSON("/api/v1/market/bars?symbol=FAKECOIN/USDT:USDT&tf=15m", nil); code != http.StatusBadRequest {
		t.Fatalf("expected 400 for FAKECOIN, got %d", code)
	}

	// 3. Bootstrap exposes NVDA in available_symbols, symbol_catalog metadata, and enriched open position + UTA account.
	var boot deskapi.BootstrapPayload
	if code := getJSON("/api/v1/bootstrap", &boot); code != http.StatusOK {
		t.Fatalf("bootstrap code=%d", code)
	}
	foundNVDA := false
	for _, s := range boot.Status.AvailableSymbols {
		if s == "NVDA/USDT:USDT" {
			foundNVDA = true
			break
		}
	}
	if !foundNVDA {
		t.Fatalf("NVDA/USDT:USDT missing from available_symbols: %v", boot.Status.AvailableSymbols)
	}
	foundNVDACatalog := false
	for _, item := range boot.Status.SymbolCatalog {
		if item.Symbol == "NVDA/USDT:USDT" && item.FullName == "NVIDIA" && item.SymbolType == "stock" && item.UnderlyingTicker == "NVDA" {
			foundNVDACatalog = true
			break
		}
	}
	if !foundNVDACatalog {
		t.Fatalf("NVDA catalog metadata missing from bootstrap.status.symbol_catalog: %+v", boot.Status.SymbolCatalog)
	}
	if boot.Status.Account.TotalEquityUSD != 469.86 || boot.Status.Account.AccountType != "UNIFIED" {
		t.Fatalf("unexpected account status: %+v", boot.Status.Account)
	}
	if len(boot.OpenPositions) != 1 || boot.OpenPositions[0].StopLoss != 1731.95 || boot.OpenPositions[0].TakeProfit != 1605 {
		t.Fatalf("unexpected open positions: %+v", boot.OpenPositions)
	}

	// 4. Stats returns equity curve with baseline (2 points for 1 trade), BySymbol rows, and UTA reconciliation.
	var stats deskapi.StatsPayload
	if code := getJSON("/api/v1/stats", &stats); code != http.StatusOK {
		t.Fatalf("stats code=%d", code)
	}
	if len(stats.EquityCurve) != 2 {
		t.Fatalf("expected baseline + 1 closed trade = 2 equity points, got %d", len(stats.EquityCurve))
	}
	if len(stats.BySymbol) != 2 {
		t.Fatalf("expected 2 BySymbol rows (NVDA + ETH), got %+v", stats.BySymbol)
	}
	if stats.WalletReconciliation.ClosedTradesCount != 1 || stats.WalletReconciliation.OpenPositionsCount != 1 || stats.WalletReconciliation.AvgLeverage != 10 {
		t.Fatalf("unexpected reconciliation summary: %+v", stats.WalletReconciliation)
	}

	// 5. WS subscribe resolves cold-start alias (NVIDIA/USDT:USDT -> NVDA/USDT:USDT, AMD -> AMDSTOCK/USDT:USDT).
	wsURL := "ws" + strings.TrimPrefix(ts.URL, "http") + "/api/v1/ws?token=tok"
	wsCtx, wsCancel := context.WithTimeout(ctx, 5*time.Second)
	defer wsCancel()
	wsConn, _, err := websocket.Dial(wsCtx, wsURL, nil)
	if err != nil {
		t.Fatalf("ws dial: %v", err)
	}
	defer func() { _ = wsConn.Close(websocket.StatusNormalClosure, "") }()

	subPayload := `{"type":"subscribe","subs":[{"symbol":"NVIDIA/USDT:USDT","tfs":[]},{"symbol":"AMD","tfs":[]}]}`
	if err := wsConn.Write(wsCtx, websocket.MessageText, []byte(subPayload)); err != nil {
		t.Fatalf("ws write subscribe: %v", err)
	}
	_, rawAck, err := wsConn.Read(wsCtx)
	if err != nil {
		t.Fatalf("ws read ack: %v", err)
	}
	var rawMap map[string]any
	if err := json.Unmarshal(rawAck, &rawMap); err != nil {
		t.Fatalf("decode ws ack map: %v", err)
	}
	if _, hasSymbol := rawMap["symbol"]; hasSymbol {
		t.Fatalf("ws ack must not echo legacy top-level symbol: %s", string(rawAck))
	}
	if _, hasTFs := rawMap["tfs"]; hasTFs {
		t.Fatalf("ws ack must not echo legacy top-level tfs: %s", string(rawAck))
	}
	var ack struct {
		Type string `json:"type"`
		Subs []struct {
			Symbol string `json:"symbol"`
		} `json:"subs"`
	}
	if err := json.Unmarshal(rawAck, &ack); err != nil {
		t.Fatalf("decode ws ack: %v", err)
	}
	if ack.Type != "subscribed" || len(ack.Subs) != 2 || ack.Subs[0].Symbol != "NVDA/USDT:USDT" || ack.Subs[1].Symbol != "AMDSTOCK/USDT:USDT" {
		t.Fatalf("expected WS alias resolution to NVDA & AMDSTOCK, got %+v (raw=%s)", ack, string(rawAck))
	}

	// Legacy top-level {symbol, tfs} payload without subs must not subscribe.
	legacyPayload := `{"type":"subscribe","symbol":"NVDA/USDT:USDT","tfs":["5m"]}`
	if err := wsConn.Write(wsCtx, websocket.MessageText, []byte(legacyPayload)); err != nil {
		t.Fatalf("ws write legacy subscribe: %v", err)
	}
	_, rawLegacyAck, err := wsConn.Read(wsCtx)
	if err != nil {
		t.Fatalf("ws read legacy ack: %v", err)
	}
	ack = struct {
		Type string `json:"type"`
		Subs []struct {
			Symbol string `json:"symbol"`
		} `json:"subs"`
	}{}
	if err := json.Unmarshal(rawLegacyAck, &ack); err != nil {
		t.Fatalf("decode legacy ws ack: %v", err)
	}
	if ack.Type != "subscribed" || len(ack.Subs) != 0 {
		t.Fatalf("expected legacy subscribe payload to result in empty subs, got %+v (raw=%s)", ack, string(rawLegacyAck))
	}
}

type fakeAccountClient struct {
	exName   string
	hasKeys  bool
	syncFn   func(ctx context.Context, store *cache.Store) (*exchange.AccountSyncOutcome, error)
	syncCall atomic.Int32
}

func (f *fakeAccountClient) Exchange() string { return f.exName }
func (f *fakeAccountClient) HasKeys() bool    { return f.hasKeys }
func (f *fakeAccountClient) APIKeyMasked() string {
	if !f.hasKeys {
		return ""
	}
	return "test****key"
}
func (f *fakeAccountClient) SetKeys(k, s string) { f.hasKeys = k != "" && s != "" }
func (f *fakeAccountClient) ReloadKeys()         {}
func (f *fakeAccountClient) SyncToCache(
	ctx context.Context,
	store *cache.Store,
	_ *storage.Journal,
	_ []string,
) (*exchange.AccountSyncOutcome, error) {
	f.syncCall.Add(1)
	if f.syncFn != nil {
		return f.syncFn(ctx, store)
	}
	nowSec := time.Now().Unix()
	_ = store.SetExchangeMeta(ctx, f.exName, "wallet_balance_usd", "500.00")
	_ = store.SetExchangeMeta(ctx, f.exName, "last_sync_at", "1795858000")
	return &exchange.AccountSyncOutcome{
		SyncedTrades:     2,
		SyncedFills:      4,
		OpenPositions:    1,
		WalletBalanceUSD: 500,
		LastSyncAt:       nowSec,
	}, nil
}

func TestAccountSyncStaleAwareCoalescingAndBackgroundAutoSync(t *testing.T) {
	rt := fnRT(func(req *http.Request) (*http.Response, error) {
		var body string
		switch req.URL.Path {
		case "/v5/market/instruments-info":
			body = `{"retCode":0,"result":{"nextPageCursor":"","list":[
				{"symbol":"BTCUSDT","contractType":"LinearPerpetual","status":"Trading","quoteCoin":"USDT","settleCoin":"USDT","launchTime":"1600000000000","symbolType":""},
				{"symbol":"NVDAUSDT","contractType":"LinearPerpetual","status":"Trading","quoteCoin":"USDT","settleCoin":"USDT","launchTime":"1700000000000","symbolType":"stock","fullName":"NVIDIA","underlyingTicker":"NVDA"}
			]}}`
		default:
			body = `{"retCode":0,"result":{"list":[]}}`
		}
		return &http.Response{
			StatusCode: http.StatusOK,
			Header:     http.Header{"Content-Type": []string{"application/json"}},
			Body:       io.NopCloser(strings.NewReader(body)),
		}, nil
	})
	cleanup := exchange.SetBybitTestHooks(rt, "")
	defer cleanup()

	store, err := cache.Open(filepath.Join(t.TempDir(), "desk-autosync.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = store.Close() }()

	srv := deskapi.NewServer(nil, store, "tok")
	defer srv.Close()

	// 1. Unconfigured client: stale-aware sync returns 200 skipped=true; forced sync returns 400.
	unconfigured := &fakeAccountClient{exName: "bybit", hasKeys: false}
	srv.SetAccountClient("bybit", unconfigured)

	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()

	postSync := func(path string) (int, deskapi.AccountSyncResponse) {
		req, _ := http.NewRequest(http.MethodPost, ts.URL+path, nil)
		req.Header.Set("Authorization", "Bearer tok")
		resp, err := ts.Client().Do(req)
		if err != nil {
			t.Fatalf("POST %s: %v", path, err)
		}
		defer func() { _ = resp.Body.Close() }()
		var out deskapi.AccountSyncResponse
		_ = json.NewDecoder(resp.Body).Decode(&out)
		return resp.StatusCode, out
	}

	if code, out := postSync("/api/v1/account/sync?if_stale_sec=30"); code != http.StatusOK || !out.Ok || !out.Skipped {
		t.Fatalf("expected 200 skipped=true when unconfigured, got code=%d out=%+v", code, out)
	}
	if code, _ := postSync("/api/v1/account/sync"); code != http.StatusBadRequest {
		t.Fatalf("expected 400 for manual sync without keys, got %d", code)
	}

	// 2. Configured client: concurrent sync requests coalesce into a single upstream SyncToCache call.
	gate := make(chan struct{})
	started := make(chan struct{}, 2)
	configured := &fakeAccountClient{
		exName:  "bybit",
		hasKeys: true,
		syncFn: func(ctx context.Context, st *cache.Store) (*exchange.AccountSyncOutcome, error) {
			select {
			case started <- struct{}{}:
			default:
			}
			<-gate
			nowSec := time.Now().Unix()
			_ = st.SetExchangeMeta(ctx, "bybit", "wallet_balance_usd", "612.50")
			_ = st.SetExchangeMeta(ctx, "bybit", "last_sync_at", "1795858500")
			_ = st.SetExchangeMeta(ctx, "bybit", "sync_error", "")
			return &exchange.AccountSyncOutcome{
				SyncedTrades:     3,
				SyncedFills:      6,
				OpenPositions:    1,
				WalletBalanceUSD: 612.50,
				LastSyncAt:       nowSec,
			}, nil
		},
	}
	srv.SetAccountClient("bybit", configured)

	var wg sync.WaitGroup
	results := make([]deskapi.AccountSyncResponse, 2)
	codes := make([]int, 2)
	for i := 0; i < 2; i++ {
		wg.Add(1)
		go func(idx int) {
			defer wg.Done()
			codes[idx], results[idx] = postSync("/api/v1/account/sync?if_stale_sec=60")
		}(i)
	}
	<-started
	time.Sleep(25 * time.Millisecond)
	close(gate)
	wg.Wait()

	if codes[0] != http.StatusOK || codes[1] != http.StatusOK {
		t.Fatalf("expected both coalesced calls to return 200, got %v", codes)
	}
	if configured.syncCall.Load() != 1 {
		t.Fatalf("expected coalesced concurrent syncs to call SyncToCache once, got %d", configured.syncCall.Load())
	}
	if results[0].SyncedTrades != 3 || results[1].SyncedTrades != 3 {
		t.Fatalf("expected both callers to receive synced_trades=3, got %+v", results)
	}

	// 3. Immediate stale-aware request skips because sync just finished; forced sync runs again.
	if code, out := postSync("/api/v1/account/sync?if_stale_sec=60"); code != http.StatusOK || !out.Skipped {
		t.Fatalf("expected fresh sync to skip with if_stale_sec=60, got code=%d out=%+v", code, out)
	}
	if configured.syncCall.Load() != 1 {
		t.Fatalf("expected skipped sync not to call SyncToCache, got %d", configured.syncCall.Load())
	}
	if code, out := postSync("/api/v1/account/sync"); code != http.StatusOK || out.Skipped {
		t.Fatalf("expected forced manual sync to run, got code=%d out=%+v", code, out)
	}
	if configured.syncCall.Load() != 2 {
		t.Fatalf("expected forced manual sync to increment call count to 2, got %d", configured.syncCall.Load())
	}

	// 4. StartBackgroundLoops triggers automatic periodic sync without manual HTTP calls.
	autoClient := &fakeAccountClient{exName: "bybit", hasKeys: true}
	srv2 := deskapi.NewServer(nil, store, "tok")
	srv2.SetAccountClient("bybit", autoClient)
	srv2.SetAutoSyncInterval(50*time.Millisecond, 5*time.Millisecond)
	srv2.StartBackgroundLoops()
	defer srv2.Close()

	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) && autoClient.syncCall.Load() < 2 {
		time.Sleep(15 * time.Millisecond)
	}
	if autoClient.syncCall.Load() < 2 {
		t.Fatalf("expected StartBackgroundLoops to run automatic syncs (>=2), got %d", autoClient.syncCall.Load())
	}
}

func TestHistoricalGapRefetchCooldown(t *testing.T) {
	var klineCalls atomic.Int64
	rt := fnRT(func(req *http.Request) (*http.Response, error) {
		var body string
		switch req.URL.Path {
		case "/v5/market/instruments-info":
			body = `{"retCode":0,"result":{"nextPageCursor":"","list":[
				{"symbol":"BTCUSDT","contractType":"LinearPerpetual","status":"Trading","quoteCoin":"USDT","settleCoin":"USDT","launchTime":"1600000000000"}
			]}}`
		case "/v5/market/tickers":
			body = `{"retCode":0,"result":{"list":[{"symbol":"BTCUSDT","turnover24h":"5000000000"}]}}`
		case "/v5/market/kline":
			klineCalls.Add(1)
			body = `{"retCode":0,"result":{"list":[
				["1750010400000","60100","60200","60000","60150","100","6015000"],
				["1750009500000","60000","60150","59950","60100","95","5709500"]
			]}}`
		default:
			body = `{"retCode":0,"result":{"list":[]}}`
		}
		return &http.Response{
			StatusCode: http.StatusOK,
			Header:     http.Header{"Content-Type": []string{"application/json"}},
			Body:       io.NopCloser(strings.NewReader(body)),
		}, nil
	})
	cleanup := exchange.SetBybitTestHooks(rt, "")
	defer cleanup()

	store, err := cache.Open(filepath.Join(t.TempDir(), "hist-cooldown.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = store.Close() }()

	// Seed 200 historical 15m candles with a synthetic gap in the middle so hasGap=true.
	baseTS := int64(1749800000)
	candles := make([]types.Candle, 0, 200)
	for i := 0; i < 200; i++ {
		ts := baseTS + int64(i)*900
		if i >= 50 {
			ts += 3600 // 1h gap
		}
		candles = append(candles, types.Candle{
			Timestamp: ts,
			Open:      60000,
			High:      60100,
			Low:       59900,
			Close:     60050,
			Volume:    100,
		})
	}
	ctx := context.Background()
	if err := store.UpsertKlines(ctx, "BTC/USDT:USDT", "15m", "bybit", candles); err != nil {
		t.Fatal(err)
	}

	srv := deskapi.NewServer(nil, store, "test-tok")
	defer srv.Close()

	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()

	beforeTS := baseTS + 201*900 + 3600
	url := ts.URL + "/api/v1/market/bars?symbol=BTC%2FUSDT%3AUSDT&tf=15m&limit=200&before_ts=" + "1750000000"
	_ = beforeTS

	req1, _ := http.NewRequest(http.MethodGet, url, nil)
	req1.Header.Set("Authorization", "Bearer test-tok")
	resp1, err := http.DefaultClient.Do(req1)
	if err != nil {
		t.Fatal(err)
	}
	_ = resp1.Body.Close()
	if resp1.StatusCode != http.StatusOK {
		t.Fatalf("first historical bars call status=%d", resp1.StatusCode)
	}
	afterFirst := klineCalls.Load()
	if afterFirst != 1 {
		t.Fatalf("expected 1 upstream kline call on first gapped historical read, got %d", afterFirst)
	}

	req2, _ := http.NewRequest(http.MethodGet, url, nil)
	req2.Header.Set("Authorization", "Bearer test-tok")
	resp2, err := http.DefaultClient.Do(req2)
	if err != nil {
		t.Fatal(err)
	}
	_ = resp2.Body.Close()
	if resp2.StatusCode != http.StatusOK {
		t.Fatalf("second historical bars call status=%d", resp2.StatusCode)
	}
	if got := klineCalls.Load(); got != 1 {
		t.Fatalf("expected historical gap cooldown to block duplicate kline call, got %d calls", got)
	}
}

func TestBitlanglangSnapshotAPI_DefaultFirstAndImmutable(t *testing.T) {
	store, err := cache.Open(filepath.Join(t.TempDir(), "traders-snap.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = store.Close() }()

	// Seed SQLite trader_list_cache with a fresh live leaderboard payload (simulating post-SWR cache).
	liveList := exchange.TraderListResult{
		Traders: []exchange.TraderProfile{
			{
				ID:         "okx:live-top-roi",
				Source:     "okx",
				ExternalID: "live-top-roi",
				Nickname:   "LiveHighROI",
				ROI30d:     9999.9,
				PnL30d:     12000,
				WinRate:    85,
			},
		},
		Total:     1,
		Source:    "all",
		FetchedAt: time.Now().Unix(),
	}
	rawLive, _ := json.Marshal(liveList)
	if err := store.UpsertTraderListCache(context.Background(), cache.TraderListCacheRow{
		CacheKey:    "list:v1:all",
		Source:      "all",
		PayloadJSON: string(rawLive),
		FetchedAt:   time.Now().Unix(),
	}); err != nil {
		t.Fatal(err)
	}

	srv := deskapi.NewServer(nil, store, "tok")
	defer srv.Close()
	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()

	doReq := func(method, path string) (*http.Response, []byte) {
		req, _ := http.NewRequest(method, ts.URL+path, nil)
		req.Header.Set("Authorization", "Bearer tok")
		resp, err := ts.Client().Do(req)
		if err != nil {
			t.Fatalf("%s %s: %v", method, path, err)
		}
		defer func() { _ = resp.Body.Close() }()
		body, _ := io.ReadAll(resp.Body)
		return resp, body
	}

	// 1. Default trader list keeps Bitlanglang pinned at index 0 even when live SWR cache exists.
	resp, body := doReq(http.MethodGet, "/api/v1/traders?source=all&sort=roi&limit=60")
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("GET /api/v1/traders status=%d body=%s", resp.StatusCode, string(body))
	}
	var listRes exchange.TraderListResult
	if err := json.Unmarshal(body, &listRes); err != nil {
		t.Fatal(err)
	}
	if len(listRes.Traders) < 2 {
		t.Fatalf("expected Bitlanglang + live cached trader, got %d", len(listRes.Traders))
	}
	if listRes.Traders[0].ID != "snapshot:bitlanglang-okx" || !listRes.Traders[0].Snapshot || !listRes.Traders[0].Pinned {
		t.Fatalf("expected Bitlanglang pinned at index 0, got %+v", listRes.Traders[0])
	}

	// 2. Imported-only query never exposes static snapshot.
	respImp, bodyImp := doReq(http.MethodGet, "/api/v1/traders?source=imported")
	if respImp.StatusCode != http.StatusOK {
		t.Fatalf("GET imported status=%d", respImp.StatusCode)
	}
	var impList exchange.TraderListResult
	_ = json.Unmarshal(bodyImp, &impList)
	if len(impList.Traders) != 0 {
		t.Fatalf("expected 0 imported traders, got %+v", impList.Traders)
	}

	// 3. Records endpoint serves all 4,807 deliveries directly even with force=1 (no live OKX overwrite).
	respRec, bodyRec := doReq(http.MethodGet, "/api/v1/traders/records?source=snapshot&id=bitlanglang-okx&force=1")
	if respRec.StatusCode != http.StatusOK {
		t.Fatalf("GET records status=%d body=%s", respRec.StatusCode, string(bodyRec))
	}
	var recRes exchange.TraderRecordsResult
	if err := json.Unmarshal(bodyRec, &recRes); err != nil {
		t.Fatal(err)
	}
	if len(recRes.Deliveries) != 4807 || !recRes.Cached || recRes.Stale {
		t.Fatalf("expected 4807 cached non-stale deliveries, got len=%d cached=%v stale=%v", len(recRes.Deliveries), recRes.Cached, recRes.Stale)
	}

	// 4. Delete imported endpoint rejects static snapshot ID.
	respDel, _ := doReq(http.MethodDelete, "/api/v1/traders/import/snapshot:bitlanglang-okx")
	if respDel.StatusCode != http.StatusBadRequest {
		t.Fatalf("expected 400 when attempting to delete bundled snapshot, got %d", respDel.StatusCode)
	}
}

func TestHistoricalBarsSyncFetchCoversLaterWindow(t *testing.T) {
	// Reproduces Anomaly A: SQLite already holds 600 1m candles ending at 03:14,
	// then a later trade requests before_ts=06:21 (limit=600) while background loops run.
	// The endpoint must fetch synchronously and return candles covering 04:15..06:20,
	// never returning the stale 03:14 cache.
	const (
		earlyEndSec  int64 = 1653419640 // 2022-05-25 03:14:00 UTC+8
		laterEndSec  int64 = 1653430860 // 2022-05-25 06:21:00 UTC+8
		entrySec     int64 = 1653423300 // 2022-05-25 04:15:00 UTC+8
		exitSec      int64 = 1653423660 // 2022-05-25 04:21:00 UTC+8
		perPageLimit       = 250
	)

	var klineCalls atomic.Int32
	rt := fnRT(func(req *http.Request) (*http.Response, error) {
		var body string
		switch req.URL.Path {
		case "/v5/market/instruments-info":
			body = `{"retCode":0,"result":{"nextPageCursor":"","list":[
				{"symbol":"BTCUSDT","contractType":"LinearPerpetual","status":"Trading","quoteCoin":"USDT","settleCoin":"USDT","launchTime":"1600000000000"}
			]}}`
		case "/v5/market/tickers":
			body = `{"retCode":0,"result":{"list":[{"symbol":"BTCUSDT","turnover24h":"5000000000"}]}}`
		case "/v5/market/kline":
			klineCalls.Add(1)
			endMs := laterEndSec * 1000
			if rawEnd := req.URL.Query().Get("end"); rawEnd != "" {
				var parsed int64
				for _, ch := range rawEnd {
					if ch >= '0' && ch <= '9' {
						parsed = parsed*10 + int64(ch-'0')
					}
				}
				if parsed > 0 {
					endMs = parsed
				}
			}
			endSec := (endMs / 1000 / 60) * 60
			rows := make([]string, 0, perPageLimit)
			for i := 0; i < perPageLimit; i++ {
				tsSec := endSec - int64(i)*60
				msRaw, _ := json.Marshal(tsSec * 1000)
				rows = append(rows, `["`+string(msRaw)+`","29390.0","29405.0","29310.0","29350.0","100","2935000"]`)
			}
			body = `{"retCode":0,"result":{"list":[` + strings.Join(rows, ",") + `]}}`
		default:
			body = `{"retCode":0,"result":{"list":[]}}`
		}
		return &http.Response{
			StatusCode: http.StatusOK,
			Header:     http.Header{"Content-Type": []string{"application/json"}},
			Body:       io.NopCloser(strings.NewReader(body)),
		}, nil
	})
	cleanup := exchange.SetBybitTestHooks(rt, "")
	defer cleanup()

	store, err := cache.Open(filepath.Join(t.TempDir(), "desk-hist.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = store.Close() }()

	// Pre-seed 600 earlier 1m bars ending at 03:14 (just like a prior trade cached them).
	seed := make([]types.Candle, 0, 600)
	for i := 599; i >= 0; i-- {
		seed = append(seed, types.Candle{
			Timestamp: earlyEndSec - int64(i)*60,
			Open:      29230,
			High:      29240,
			Low:       29220,
			Close:     29236.5,
			Volume:    10,
			QuoteVol:  292365,
		})
	}
	if err := store.UpsertKlines(context.Background(), "BTC/USDT:USDT", "1m", "bybit", seed); err != nil {
		t.Fatal(err)
	}

	srv := deskapi.NewServer(nil, store, "tok")
	srv.StartBackgroundLoops()
	defer srv.Close()
	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()

	req, _ := http.NewRequest(
		http.MethodGet,
		ts.URL+"/api/v1/market/bars?symbol=BTC/USDT:USDT&tf=1m&limit=600&before_ts=1653430860&include_cycle=0",
		nil,
	)
	req.Header.Set("Authorization", "Bearer tok")
	resp, err := ts.Client().Do(req)
	if err != nil {
		t.Fatalf("GET historical bars: %v", err)
	}
	defer func() { _ = resp.Body.Close() }()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("expected 200, got %d", resp.StatusCode)
	}
	var out deskapi.MarketBarsResponse
	if err := json.NewDecoder(resp.Body).Decode(&out); err != nil {
		t.Fatal(err)
	}
	if out.Stale {
		t.Fatalf("expected non-stale historical response, got stale=true")
	}
	if len(out.Bars) < 500 {
		t.Fatalf("expected multi-page historical bars (>=500), got len=%d (klineCalls=%d)", len(out.Bars), klineCalls.Load())
	}
	firstT := out.Bars[0].Time
	lastT := out.Bars[len(out.Bars)-1].Time
	if firstT > entrySec || lastT < exitSec {
		t.Fatalf("expected bars [%d..%d] to cover trade [%d..%d]", firstT, lastT, entrySec, exitSec)
	}
	if laterEndSec-lastT > 120 {
		t.Fatalf("expected right edge near before_ts=%d, got lastT=%d", laterEndSec, lastT)
	}
}
