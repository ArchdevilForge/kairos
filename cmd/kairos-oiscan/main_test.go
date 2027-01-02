package main

import (
	"bufio"
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"strconv"
	"sync/atomic"
	"testing"
	"time"
)

type rewriteTransport struct {
	base *url.URL
	orig http.RoundTripper
}

func (rt *rewriteTransport) RoundTrip(req *http.Request) (*http.Response, error) {
	if req.URL.Host == "capi.coinglass.com" {
		clone := req.Clone(req.Context())
		clone.URL.Scheme = rt.base.Scheme
		clone.URL.Host = rt.base.Host
		return rt.orig.RoundTrip(clone)
	}
	return rt.orig.RoundTrip(req)
}

func withMockDefaultTransport(t *testing.T, srv *httptest.Server) {
	t.Helper()
	u, err := url.Parse(srv.URL)
	if err != nil {
		t.Fatal(err)
	}
	orig := http.DefaultTransport
	http.DefaultTransport = &rewriteTransport{base: u, orig: orig}
	t.Cleanup(func() {
		http.DefaultTransport = orig
	})
}

func TestClassifyQuadrant(t *testing.T) {
	cases := []struct {
		oi, price float64
		want      string
	}{
		{+15, +8, "new_long"},
		{+15, -8, "new_short"},
		{-15, +8, "short_cover"},
		{-15, -8, "long_exit"},
		{+0.5, +0.2, "long_exit"}, // below thresholds → default (flat)
	}
	for _, c := range cases {
		got, _ := classifyQuadrant(c.oi, c.price)
		if got != c.want {
			t.Errorf("classifyQuadrant(%v, %v) = %q, want %q", c.oi, c.price, got, c.want)
		}
	}
}

func TestSortRowsByH1OI(t *testing.T) {
	rows := []marketRow{
		{Symbol: "A", H1OIChangePercent: 5},
		{Symbol: "B", H1OIChangePercent: -40},
		{Symbol: "C", H1OIChangePercent: 12},
	}
	sortRowsByH1OI(rows)
	if rows[0].Symbol != "B" || rows[2].Symbol != "A" {
		t.Fatalf("unexpected order: %+v", rows)
	}
}

func TestFetchMarkets_ParallelBoundedAndDirectDecode(t *testing.T) {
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

		page, _ := strconv.Atoi(r.URL.Query().Get("pageNum"))
		time.Sleep(30 * time.Millisecond)

		var payload []marketRow
		if page <= 5 {
			payload = []marketRow{
				{Symbol: fmt.Sprintf("P%dA", page), OpenInterest: 10_000_000, H1OIChangePercent: float64(page * 10)},
				{Symbol: fmt.Sprintf("P%dB", page), OpenInterest: 8_000_000, H1OIChangePercent: float64(page * 5)},
			}
		} else {
			// Short final page (< pageSize) plus an invalid row (OpenInterest == 0).
			payload = []marketRow{
				{Symbol: "P6A", OpenInterest: 6_000_000, H1OIChangePercent: 15},
				{Symbol: "INVALID", OpenInterest: 0, H1OIChangePercent: 99},
			}
		}
		_ = json.NewEncoder(w).Encode(map[string]any{"code": "0", "data": payload})
	}))
	defer srv.Close()
	withMockDefaultTransport(t, srv)

	cfg := config{
		httpTimeout: 2 * time.Second,
		pageWorkers: 3,
		maxPages:    6,
		pageSize:    2,
	}
	rows, err := fetchMarkets(context.Background(), cfg)
	if err != nil {
		t.Fatalf("fetchMarkets: %v", err)
	}
	if got := maxInFlight.Load(); got < 2 || got > 3 {
		t.Fatalf("expected bounded page concurrency in [2, 3], got %d", got)
	}
	// 5 full pages * 2 + 1 valid row on page 6 = 11 rows in exact page order.
	if len(rows) != 11 {
		t.Fatalf("expected 11 valid rows, got %d: %+v", len(rows), rows)
	}
	if rows[0].Symbol != "P1A" || rows[1].Symbol != "P1B" || rows[10].Symbol != "P6A" {
		t.Fatalf("unexpected row order: first=%s second=%s last=%s", rows[0].Symbol, rows[1].Symbol, rows[10].Symbol)
	}
}

func TestConfirmSymbol_ConcurrentFourEndpoints(t *testing.T) {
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

		time.Sleep(40 * time.Millisecond)

		switch r.URL.Path {
		case "/fapi/v1/klines":
			// open0=100, close1=105 => +5%
			_, _ = w.Write([]byte(`[[0,"100","106","99","102"],[1,"102","107","101","105"]]`))
		case "/futures/data/openInterestHist":
			// prior 6 bars = 100 each (600), recent 6 bars = 110 each (660) => +10%
			rows := make([]map[string]string, 12)
			for i := 0; i < 12; i++ {
				oi := "100"
				if i >= 6 {
					oi = "110"
				}
				rows[i] = map[string]string{
					"sumOpenInterest":      oi,
					"sumOpenInterestValue": "25000000",
				}
			}
			_ = json.NewEncoder(w).Encode(rows)
		case "/futures/data/topLongShortPositionRatio":
			_, _ = w.Write([]byte(`[{"longAccount":"0.62"}]`))
		case "/fapi/v1/premiumIndex":
			_, _ = w.Write([]byte(`{"lastFundingRate":"0.0005"}`))
		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()

	cli := newFapiClient(2*time.Second, srv.URL)
	start := time.Now()
	bc, err := cli.confirmSymbol(context.Background(), config{}, "BTCUSDT")
	elapsed := time.Since(start)
	if err != nil {
		t.Fatalf("confirmSymbol: %v", err)
	}
	if got := maxInFlight.Load(); got < 2 {
		t.Fatalf("expected 4 endpoints to run concurrently, got maxInFlight=%d", got)
	}
	if elapsed > 140*time.Millisecond {
		t.Fatalf("expected concurrent execution (<140ms vs 160ms+ serial), got %v", elapsed)
	}
	if bc.Quadrant != "new_long" {
		t.Fatalf("quadrant = %q, want new_long", bc.Quadrant)
	}
	if bc.PriceH1Pct < 4.99 || bc.PriceH1Pct > 5.01 {
		t.Fatalf("PriceH1Pct = %v, want 5.0", bc.PriceH1Pct)
	}
	if bc.OI5mTrendPct < 9.99 || bc.OI5mTrendPct > 10.01 {
		t.Fatalf("OI5mTrendPct = %v, want 10.0", bc.OI5mTrendPct)
	}
	if bc.TopLongPct < 61.9 || bc.TopLongPct > 62.1 {
		t.Fatalf("TopLongPct = %v, want 62.0", bc.TopLongPct)
	}
	if bc.FundingRate < 0.049 || bc.FundingRate > 0.051 {
		t.Fatalf("FundingRate = %v, want 0.05", bc.FundingRate)
	}
	if bc.OIUsd != 25_000_000 {
		t.Fatalf("OIUsd = %v, want 25000000", bc.OIUsd)
	}
}

func TestScanOnce_ParallelConfirmDeterministicEventOrder(t *testing.T) {
	t.Setenv("KAIROS_COINGLASS_USE_PYTHON", "0")

	// Mock CoinGlass markets server returning 5 symbols in unsorted order.
	cgSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		page, _ := strconv.Atoi(r.URL.Query().Get("pageNum"))
		if page != 1 {
			_ = json.NewEncoder(w).Encode(map[string]any{"code": "0", "data": []marketRow{}})
			return
		}
		rows := []marketRow{
			{Symbol: "ALPHA", OpenInterest: 10_000_000, H1OIChangePercent: 15},
			{Symbol: "BETA", OpenInterest: 10_000_000, H1OIChangePercent: -45},
			{Symbol: "GAMMA", OpenInterest: 10_000_000, H1OIChangePercent: 30},
			{Symbol: "DELTA", OpenInterest: 10_000_000, H1OIChangePercent: 20},
			{Symbol: "SKIP", OpenInterest: 10_000_000, H1OIChangePercent: 90},
		}
		_ = json.NewEncoder(w).Encode(map[string]any{"code": "0", "data": rows})
	}))
	defer cgSrv.Close()
	withMockDefaultTransport(t, cgSrv)

	// Mock Binance Futures server with inverted delays so lower-ranked symbols finish first.
	var inFlight, maxInFlight atomic.Int32
	delays := map[string]time.Duration{
		"BETAUSDT":  60 * time.Millisecond,
		"GAMMAUSDT": 45 * time.Millisecond,
		"DELTAUSDT": 20 * time.Millisecond,
		"ALPHAUSDT": 5 * time.Millisecond,
	}
	fapiSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		cur := inFlight.Add(1)
		for {
			prev := maxInFlight.Load()
			if cur <= prev || maxInFlight.CompareAndSwap(prev, cur) {
				break
			}
		}
		defer inFlight.Add(-1)

		sym := r.URL.Query().Get("symbol")
		if d := delays[sym]; d > 0 {
			time.Sleep(d)
		}

		switch r.URL.Path {
		case "/fapi/v1/klines":
			if sym == "BETAUSDT" {
				// long_exit: price down
				_, _ = w.Write([]byte(`[[0,"100","101","94","96"],[1,"96","97","92","93"]]`))
			} else {
				// new_long: price up
				_, _ = w.Write([]byte(`[[0,"100","106","99","102"],[1,"102","107","101","105"]]`))
			}
		case "/futures/data/openInterestHist":
			rows := make([]map[string]string, 12)
			for i := 0; i < 12; i++ {
				oi := "100"
				if i >= 6 {
					if sym == "BETAUSDT" {
						oi = "90" // OI down => long_exit
					} else {
						oi = "110" // OI up => new_long
					}
				}
				rows[i] = map[string]string{"sumOpenInterest": oi, "sumOpenInterestValue": "12000000"}
			}
			_ = json.NewEncoder(w).Encode(rows)
		case "/futures/data/topLongShortPositionRatio":
			_, _ = w.Write([]byte(`[{"longAccount":"0.60"}]`))
		case "/fapi/v1/premiumIndex":
			_, _ = w.Write([]byte(`{"lastFundingRate":"0.0001"}`))
		default:
			http.NotFound(w, r)
		}
	}))
	defer fapiSrv.Close()

	outDir := t.TempDir()
	cfg := config{
		outDir:         outDir,
		minOIUsd:       5e6,
		minH1OI:        10.0,
		maxCand:        10,
		minTopLong:     55.0,
		blacklist:      map[string]bool{"SKIP": true},
		httpTimeout:    2 * time.Second,
		pageWorkers:    2,
		confirmWorkers: 3,
		maxPages:       2,
		pageSize:       10,
		fapiBaseURL:    fapiSrv.URL,
	}

	if err := scanOnce(context.Background(), cfg); err != nil {
		t.Fatalf("scanOnce: %v", err)
	}
	if got := maxInFlight.Load(); got < 2 {
		t.Fatalf("expected concurrent candidate confirmations, got maxInFlight=%d", got)
	}

	// Read JSONL output and verify deterministic ranked order: BETA (-45), GAMMA (30), DELTA (20), ALPHA (15).
	jsonlPath := filepath.Join(outDir, time.Now().UTC().Format("2006-01-02")+".jsonl")
	f, err := os.Open(jsonlPath)
	if err != nil {
		t.Fatalf("open output jsonl: %v", err)
	}
	defer func() { _ = f.Close() }()

	var gotPairs []string
	sc := bufio.NewScanner(f)
	for sc.Scan() {
		var ev event
		if err := json.Unmarshal(sc.Bytes(), &ev); err != nil {
			t.Fatalf("unmarshal event: %v", err)
		}
		gotPairs = append(gotPairs, ev.Symbol+":"+ev.EventType)
	}
	if err := sc.Err(); err != nil {
		t.Fatal(err)
	}

	wantPairs := []string{
		"BETAUSDT:oi_surge",
		"BETAUSDT:launch_fading",
		"GAMMAUSDT:oi_surge",
		"GAMMAUSDT:launch_confirmed",
		"DELTAUSDT:oi_surge",
		"DELTAUSDT:launch_confirmed",
		"ALPHAUSDT:oi_surge",
		"ALPHAUSDT:launch_confirmed",
	}
	if len(gotPairs) != len(wantPairs) {
		t.Fatalf("events count = %d, want %d\ngot:  %v\nwant: %v", len(gotPairs), len(wantPairs), gotPairs, wantPairs)
	}
	for i := range wantPairs {
		if gotPairs[i] != wantPairs[i] {
			t.Fatalf("event[%d] = %q, want %q\ngot:  %v\nwant: %v", i, gotPairs[i], wantPairs[i], gotPairs, wantPairs)
		}
	}
}
