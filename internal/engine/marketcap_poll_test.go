package engine

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/ArchdevilForge/kairos/internal/config"
	"github.com/ArchdevilForge/kairos/internal/detector"
	"github.com/ArchdevilForge/kairos/internal/exchange"
	"github.com/ArchdevilForge/kairos/internal/types"
)

type rewriteHTTPTransport struct {
	base *url.URL
	orig http.RoundTripper
}

func (rt *rewriteHTTPTransport) RoundTrip(req *http.Request) (*http.Response, error) {
	clone := req.Clone(req.Context())
	clone.URL.Scheme = rt.base.Scheme
	clone.URL.Host = rt.base.Host
	return rt.orig.RoundTrip(clone)
}

func withMockHTTPTransport(t *testing.T, srv *httptest.Server) {
	t.Helper()
	u, err := url.Parse(srv.URL)
	if err != nil {
		t.Fatal(err)
	}
	orig := http.DefaultTransport
	http.DefaultTransport = &rewriteHTTPTransport{base: u, orig: orig}
	t.Cleanup(func() {
		http.DefaultTransport = orig
	})
}

func TestLoadMarketCaps_NoDuplicateCoinGlassCallOnFailure(t *testing.T) {
	t.Setenv("KAIROS_COINGLASS_USE_PYTHON", "0")
	var cgHits atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if strings.Contains(r.URL.Path, "/api/marketCapRank") {
			cgHits.Add(1)
		}
		http.Error(w, "unavailable", http.StatusServiceUnavailable)
	}))
	defer srv.Close()
	withMockHTTPTransport(t, srv)

	cfg, err := config.LoadString(`
alertPolicy:
  liquidityWeight:
    enabled: true
`)
	if err != nil {
		t.Fatal(err)
	}
	p := NewPipeline(cfg, nil)
	p.marketCapSyncTimeout = 300 * time.Millisecond

	start := time.Now()
	timedOut := p.loadMarketCaps(context.Background())
	elapsed := time.Since(start)
	if timedOut {
		t.Fatal("expected fast HTTP 503 failure not to be treated as timeout")
	}
	if got := cgHits.Load(); got != 1 {
		t.Fatalf("expected /api/marketCapRank to be called once, got %d", got)
	}
	if elapsed > 300*time.Millisecond {
		t.Fatalf("loadMarketCaps took too long on fast failure: %v", elapsed)
	}
}

func TestPipelineStart_BoundedMarketCapStartupAndBackgroundRefresh(t *testing.T) {
	t.Setenv("KAIROS_COINGLASS_USE_PYTHON", "0")

	var releaseBg atomic.Bool
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if !releaseBg.Load() {
			// Hang until the startup budget cancels this request.
			select {
			case <-time.After(3 * time.Second):
				http.Error(w, "timeout", http.StatusGatewayTimeout)
			case <-r.Context().Done():
			}
			return
		}
		if strings.Contains(r.URL.Path, "/api/v3/coins/markets") {
			_ = json.NewEncoder(w).Encode([]map[string]any{
				{"symbol": "btc", "market_cap": 1_800_000_000_000},
				{"symbol": "eth", "market_cap": 400_000_000_000},
			})
			return
		}
		http.NotFound(w, r)
	}))
	defer srv.Close()
	withMockHTTPTransport(t, srv)

	old := exchangeNew
	defer func() { exchangeNew = old }()
	mock := newRefreshMock("BTC/USDT:USDT", "ETH/USDT:USDT")
	exchangeNew = func(name string, _ exchange.Endpoints) (exchange.Exchange, error) { return mock, nil }

	cfg, err := config.LoadString(`
dataManager:
  topSymbols: 5
  refreshIntervalHours: 999
longShortRatio:
  enabled: false
liquidation:
  enabled: false
alertPolicy:
  liquidityWeight:
    enabled: true
`)
	if err != nil {
		t.Fatal(err)
	}
	cfg.Exchanges.Primary = "mock"
	cfg.DataManager.Exchanges = []string{"mock"}

	p := NewPipeline(cfg, nil)
	p.marketCapSyncTimeout = 120 * time.Millisecond
	p.marketCapBgTimeout = 2 * time.Second

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	start := time.Now()
	done := make(chan error, 1)
	go func() { done <- p.Start(ctx) }()

	// Pipeline.Start must proceed to WS subscription within the bounded startup wait.
	subDeadline := time.Now().Add(1 * time.Second)
	for len(mock.subscriptions()) == 0 && time.Now().Before(subDeadline) {
		time.Sleep(10 * time.Millisecond)
	}
	if len(mock.subscriptions()) == 0 {
		t.Fatal("Pipeline.Start did not reach WS subscription within bounded startup wait")
	}
	if elapsed := time.Since(start); elapsed > 600*time.Millisecond {
		t.Fatalf("Pipeline.Start blocked too long on hanging market caps: %v", elapsed)
	}

	// Unblock upstream so background refresh succeeds asynchronously.
	releaseBg.Store(true)
	// If the background refresh already started while blocked, wait for market caps to load.
	bgDeadline := time.Now().Add(3 * time.Second)
	var loaded bool
	for time.Now().Before(bgDeadline) {
		p.liqMu.RLock()
		if p.marketCapEntries["BTC"].Rank == 1 && p.marketCapByCoin["BTC"] > 0 {
			loaded = true
		}
		p.liqMu.RUnlock()
		if loaded {
			break
		}
		time.Sleep(20 * time.Millisecond)
	}
	// Trigger a bounded refresh if the first background attempt finished before releaseBg.
	if !loaded {
		p.loadMarketCapsBounded(ctx)
		p.liqMu.RLock()
		loaded = p.marketCapEntries["BTC"].Rank == 1 && p.marketCapByCoin["BTC"] > 0
		p.liqMu.RUnlock()
	}
	if !loaded {
		t.Fatal("expected market caps to be populated after upstream recovered")
	}

	cancel()
	select {
	case <-done:
	case <-time.After(3 * time.Second):
		t.Fatal("pipeline did not stop")
	}
	p.Close()
}

func TestPollLongShort_BoundedConcurrencyAndCancellation(t *testing.T) {
	t.Setenv("KAIROS_COINGLASS_USE_PYTHON", "0")

	var inFlight, maxInFlight atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		cur := inFlight.Add(1)
		for {
			prev := maxInFlight.Load()
			if cur <= prev || maxInFlight.CompareAndSwap(prev, cur) {
				break
			}
		}
		defer inFlight.Add(-1)

		select {
		case <-time.After(30 * time.Millisecond):
		case <-r.Context().Done():
			return
		}
		_ = json.NewEncoder(w).Encode(map[string]any{
			"code": "0",
			"data": []map[string]any{
				{"longVolUsd": 90.0, "shortVolUsd": 10.0},
			},
		})
	}))
	defer srv.Close()
	withMockHTTPTransport(t, srv)

	cfg := &types.Config{}
	cfg.Exchanges.Primary = "mock"
	cfg.LongShortRatio = types.LongShortRatioConfig{
		Enabled:             true,
		AbsThreshold:        80.0,
		PollIntervalSeconds: 300,
		MinNotifyInterval:   "1m",
	}
	p := NewPipeline(cfg, nil)
	p.longShortDet = detector.NewLongShortRatioDetector(cfg.LongShortRatio)
	p.coinglassPollWorkers = 4

	syms := make([]string, 12)
	for i := range syms {
		syms[i] = fmt.Sprintf("COIN%d/USDT:USDT", i)
	}
	p.setSymbols("mock", syms)

	p.pollLongShort(context.Background())

	if got := maxInFlight.Load(); got < 2 || got > 4 {
		t.Fatalf("expected bounded concurrency in [2, 4], got maxInFlight=%d", got)
	}

	// Verify all 12 snapshots were applied to the detector without races.
	gotEvents := 0
	for {
		select {
		case <-p.longShortDet.Events():
			gotEvents++
		default:
			goto doneLS
		}
	}
doneLS:
	if gotEvents != 12 {
		t.Fatalf("expected 12 L/S events, got %d", gotEvents)
	}

	// Verify sweep deadline / context cancellation stops promptly.
	slowSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		select {
		case <-time.After(2 * time.Second):
			_, _ = w.Write([]byte(`{"data":[]}`))
		case <-r.Context().Done():
		}
	}))
	defer slowSrv.Close()
	withMockHTTPTransport(t, slowSrv)

	p.coinglassSweepTimeout = 80 * time.Millisecond
	start := time.Now()
	p.pollLongShort(context.Background())
	if elapsed := time.Since(start); elapsed > 300*time.Millisecond {
		t.Fatalf("pollLongShort did not respect sweep deadline: elapsed=%v", elapsed)
	}
}

func TestPollLiquidations_BoundedConcurrencyAndCancellation(t *testing.T) {
	t.Setenv("KAIROS_COINGLASS_USE_PYTHON", "0")

	var inFlight, maxInFlight atomic.Int32
	var seenMu sync.Mutex
	seen := make(map[string]bool)

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		cur := inFlight.Add(1)
		for {
			prev := maxInFlight.Load()
			if cur <= prev || maxInFlight.CompareAndSwap(prev, cur) {
				break
			}
		}
		defer inFlight.Add(-1)

		seenMu.Lock()
		seen[r.URL.Query().Get("symbol")] = true
		seenMu.Unlock()

		select {
		case <-time.After(30 * time.Millisecond):
		case <-r.Context().Done():
			return
		}
		_ = json.NewEncoder(w).Encode(map[string]any{
			"code": "0",
			"data": map[string]any{
				"liquidationUsd":      2_000_000.0,
				"longLiquidationUsd":  1_800_000.0,
				"shortLiquidationUsd": 200_000.0,
			},
		})
	}))
	defer srv.Close()
	withMockHTTPTransport(t, srv)

	cfg := &types.Config{}
	cfg.Exchanges.Primary = "mock"
	cfg.Liquidation = types.LiquidationConfig{
		Enabled:             true,
		AbsThresholdUsd:     1_000_000.0,
		ImbalanceThreshold:  0.80,
		PollIntervalSeconds: 300,
		MinNotifyInterval:   "1m",
	}
	p := NewPipeline(cfg, nil)
	p.liqDet = detector.NewLiquidationDetector(cfg.Liquidation)
	p.coinglassPollWorkers = 4

	syms := make([]string, 12)
	for i := range syms {
		syms[i] = fmt.Sprintf("TOK%d/USDT:USDT", i)
	}
	p.setSymbols("mock", syms)

	p.pollLiquidations(context.Background())

	if got := maxInFlight.Load(); got < 2 || got > 4 {
		t.Fatalf("expected bounded concurrency in [2, 4], got maxInFlight=%d", got)
	}
	if len(seen) != 12 {
		t.Fatalf("expected 12 unique symbols polled, got %d", len(seen))
	}

	// Verify detector received snapshots (each symbol emits absolute + imbalance = 2 events).
	gotEvents := 0
	for {
		select {
		case <-p.liqDet.Events():
			gotEvents++
		default:
			goto doneLiq
		}
	}
doneLiq:
	if gotEvents < 12 {
		t.Fatalf("expected at least 12 liquidation events, got %d", gotEvents)
	}

	// Verify parent context cancellation aborts promptly.
	slowSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		select {
		case <-time.After(2 * time.Second):
			_, _ = w.Write([]byte(`{"data":{}}`))
		case <-r.Context().Done():
		}
	}))
	defer slowSrv.Close()
	withMockHTTPTransport(t, slowSrv)

	ctx, cancel := context.WithTimeout(context.Background(), 80*time.Millisecond)
	defer cancel()
	start := time.Now()
	p.pollLiquidations(ctx)
	if elapsed := time.Since(start); elapsed > 300*time.Millisecond {
		t.Fatalf("pollLiquidations did not respect context cancellation: elapsed=%v", elapsed)
	}
}
