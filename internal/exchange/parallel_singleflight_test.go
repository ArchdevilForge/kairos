package exchange

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

func setTraderTestHTTPClient(t *testing.T, cli *http.Client) {
	t.Helper()
	traderHTTPClientMu.Lock()
	prev := traderHTTPClientOverride
	traderHTTPClientOverride = cli
	traderHTTPClientMu.Unlock()

	traderListCacheMu.Lock()
	clear(traderListCache)
	traderListCacheMu.Unlock()

	hlLeaderMu.Lock()
	hlLeaderRows = nil
	hlLeaderFetchedAt = time.Time{}
	hlLeaderMu.Unlock()

	t.Cleanup(func() {
		traderHTTPClientMu.Lock()
		traderHTTPClientOverride = prev
		traderHTTPClientMu.Unlock()

		traderListCacheMu.Lock()
		clear(traderListCache)
		traderListCacheMu.Unlock()

		hlLeaderMu.Lock()
		hlLeaderRows = nil
		hlLeaderFetchedAt = time.Time{}
		hlLeaderMu.Unlock()
	})
}

func resetBybitCryptoCacheForTest(t *testing.T) {
	t.Helper()
	clearCache := func() {
		bybitCryptoCache.mu.Lock()
		bybitCryptoCache.fetchedAt = time.Time{}
		bybitCryptoCache.allow = nil
		bybitCryptoCache.sorted = nil
		bybitCryptoCache.mu.Unlock()

		bybitUniverseInfoCache.mu.Lock()
		bybitUniverseInfoCache.fetchedAt = time.Time{}
		bybitUniverseInfoCache.meta = nil
		bybitUniverseInfoCache.mu.Unlock()
	}
	clearCache()
	t.Cleanup(clearCache)
}

func TestBinanceFetchTickers_ParallelAndFallback(t *testing.T) {
	resetBinanceTestCaches()
	t.Cleanup(resetBinanceTestCaches)

	// Barrier requires all 3 independent endpoints to be in-flight concurrently.
	var arrived atomic.Int32
	allArrived := make(chan struct{})
	signalAndWait := func() {
		if arrived.Add(1) == 3 {
			close(allArrived)
		}
		select {
		case <-allArrived:
		case <-time.After(2 * time.Second):
		}
	}

	var failOptional atomic.Bool

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if !failOptional.Load() {
			signalAndWait()
		}
		switch {
		case strings.Contains(r.URL.Path, "/fapi/v1/ticker/24hr"):
			_ = json.NewEncoder(w).Encode([]map[string]string{
				{"symbol": "BTCUSDT", "lastPrice": "65000", "quoteVolume": "2000000", "priceChangePercent": "1.2"},
				{"symbol": "AAPLUSDT", "lastPrice": "200", "quoteVolume": "500000", "priceChangePercent": "0.5"},
			})
		case strings.Contains(r.URL.Path, "/fapi/v1/exchangeInfo"):
			if failOptional.Load() {
				http.Error(w, "upstream down", http.StatusInternalServerError)
				return
			}
			_ = json.NewEncoder(w).Encode(map[string]any{
				"symbols": []map[string]string{
					{"symbol": "BTCUSDT", "status": "TRADING", "contractType": "PERPETUAL", "quoteAsset": "USDT", "underlyingType": "COIN"},
					{"symbol": "AAPLUSDT", "status": "TRADING", "contractType": "PERPETUAL", "quoteAsset": "USDT", "underlyingType": "EQUITY"},
				},
			})
		case strings.Contains(r.URL.Path, "/fapi/v1/premiumIndex"):
			if failOptional.Load() {
				http.Error(w, "funding down", http.StatusInternalServerError)
				return
			}
			_ = json.NewEncoder(w).Encode([]map[string]string{
				{"symbol": "BTCUSDT", "lastFundingRate": "0.0002"},
			})
		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()

	b := newBinance()
	b.httpCli = testHTTPClient(srv)

	tickers, err := b.FetchTickers(context.Background())
	if err != nil {
		t.Fatalf("FetchTickers failed: %v", err)
	}
	if arrived.Load() != 3 {
		t.Fatalf("expected all 3 independent endpoints to execute concurrently, got %d arrivals", arrived.Load())
	}
	if len(tickers) != 1 || tickers["BTC/USDT:USDT"] == nil {
		t.Fatalf("expected only crypto perp BTC/USDT:USDT, got %+v", tickers)
	}
	if tickers["BTC/USDT:USDT"].FundingRate == nil || *tickers["BTC/USDT:USDT"].FundingRate != 0.0002 {
		t.Fatalf("expected funding rate 0.0002, got %+v", tickers["BTC/USDT:USDT"].FundingRate)
	}

	// Verify optional-field fallback when exchangeInfo and premiumIndex fail.
	resetBinanceTestCaches()
	failOptional.Store(true)
	tickers, err = b.FetchTickers(context.Background())
	if err != nil {
		t.Fatalf("FetchTickers should degrade gracefully on optional failures: %v", err)
	}
	if tickers["BTC/USDT:USDT"] == nil {
		t.Fatalf("expected BTC/USDT:USDT ticker on fallback")
	}
	if tickers["BTC/USDT:USDT"].FundingRate != nil {
		t.Fatalf("expected nil funding rate when premiumIndex fails, got %v", *tickers["BTC/USDT:USDT"].FundingRate)
	}
}

func TestOKXFetchTickers_ParallelAndFallback(t *testing.T) {
	var arrived atomic.Int32
	allArrived := make(chan struct{})
	signalAndWait := func() {
		if arrived.Add(1) == 3 {
			close(allArrived)
		}
		select {
		case <-allArrived:
		case <-time.After(2 * time.Second):
		}
	}

	var failOptional atomic.Bool

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if !failOptional.Load() {
			signalAndWait()
		}
		switch {
		case strings.Contains(r.URL.Path, "/api/v5/market/tickers"):
			_ = json.NewEncoder(w).Encode(map[string]any{
				"code": "0",
				"data": []map[string]string{
					{"instId": "BTC-USDT-SWAP", "last": "65000", "volCcy24h": "1000", "open24h": "64000"},
					{"instId": "AAPL-USDT-SWAP", "last": "200", "volCcy24h": "1000", "open24h": "195"},
				},
			})
		case strings.Contains(r.URL.Path, "/api/v5/public/instruments"):
			if failOptional.Load() {
				http.Error(w, "instruments down", http.StatusInternalServerError)
				return
			}
			_ = json.NewEncoder(w).Encode(map[string]any{
				"code": "0",
				"data": []map[string]string{
					{"instId": "BTC-USDT-SWAP", "instCategory": "1", "state": "live", "settleCcy": "USDT"},
					{"instId": "AAPL-USDT-SWAP", "instCategory": "3", "state": "live", "settleCcy": "USDT"},
				},
			})
		case strings.Contains(r.URL.Path, "/api/v5/public/open-interest"):
			if failOptional.Load() {
				http.Error(w, "oi down", http.StatusInternalServerError)
				return
			}
			_ = json.NewEncoder(w).Encode(map[string]any{
				"code": "0",
				"data": []map[string]string{{"instId": "BTC-USDT-SWAP", "oi": "54321"}},
			})
		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()

	o := newOKX()
	o.httpCli = testHTTPClient(srv)

	tickers, err := o.FetchTickers(context.Background())
	if err != nil {
		t.Fatalf("okx FetchTickers failed: %v", err)
	}
	if arrived.Load() != 3 {
		t.Fatalf("expected 3 concurrent requests, got %d", arrived.Load())
	}
	if len(tickers) != 1 || tickers["BTC/USDT:USDT"] == nil {
		t.Fatalf("expected filtered crypto swap only, got %+v", tickers)
	}
	if tickers["BTC/USDT:USDT"].OpenInterest == nil || *tickers["BTC/USDT:USDT"].OpenInterest != 54321 {
		t.Fatalf("expected OI 54321, got %+v", tickers["BTC/USDT:USDT"].OpenInterest)
	}

	// Verify optional-field degradation on a fresh instance when instruments and OI fail.
	failOptional.Store(true)
	o2 := newOKX()
	o2.httpCli = testHTTPClient(srv)
	tickers, err = o2.FetchTickers(context.Background())
	if err != nil {
		t.Fatalf("okx FetchTickers should degrade gracefully: %v", err)
	}
	if tickers["BTC/USDT:USDT"] == nil {
		t.Fatalf("expected BTC/USDT:USDT ticker on fallback")
	}
	if tickers["BTC/USDT:USDT"].OpenInterest != nil {
		t.Fatalf("expected nil OpenInterest when OI endpoint fails")
	}
}

func TestFetchBinanceMetricsHistory_ParallelAndFallback(t *testing.T) {
	var arrived atomic.Int32
	allArrived := make(chan struct{})
	var failFunding atomic.Bool

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if !failFunding.Load() {
			if arrived.Add(1) == 2 {
				close(allArrived)
			}
			select {
			case <-allArrived:
			case <-time.After(2 * time.Second):
			}
		}
		switch {
		case strings.Contains(r.URL.Path, "/futures/data/openInterestHist"):
			_ = json.NewEncoder(w).Encode([]map[string]any{
				{"sumOpenInterest": "100", "sumOpenInterestValue": "10000", "timestamp": int64(1700000000000)},
				{"sumOpenInterest": "110", "sumOpenInterestValue": "11000", "timestamp": int64(1700000300000)},
			})
		case strings.Contains(r.URL.Path, "/fapi/v1/fundingRate"):
			if failFunding.Load() {
				http.Error(w, "funding down", http.StatusInternalServerError)
				return
			}
			_ = json.NewEncoder(w).Encode([]map[string]any{
				{"fundingTime": int64(1700000300000), "fundingRate": "0.0001"},
			})
		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()

	pts, err := fetchBinanceMetricsHistory(context.Background(), srv.Client(), srv.URL, "BTC/USDT:USDT", "5m", 50, 0)
	if err != nil {
		t.Fatalf("fetchBinanceMetricsHistory failed: %v", err)
	}
	if arrived.Load() != 2 {
		t.Fatalf("expected 2 concurrent requests, got %d", arrived.Load())
	}
	if len(pts) != 2 {
		t.Fatalf("expected 2 merged points, got %d", len(pts))
	}
	if pts[1].OpenInterest == nil || *pts[1].OpenInterest != 11000 || pts[1].OIChangePct == nil || *pts[1].OIChangePct != 10.0 {
		t.Fatalf("unexpected OI point: %+v", pts[1])
	}
	if pts[1].FundingRate == nil || *pts[1].FundingRate != 0.0001 {
		t.Fatalf("expected funding rate 0.0001, got %+v", pts[1].FundingRate)
	}

	// Verify fallback when funding endpoint fails.
	failFunding.Store(true)
	pts, err = fetchBinanceMetricsHistory(context.Background(), srv.Client(), srv.URL, "BTC/USDT:USDT", "5m", 50, 0)
	if err != nil || len(pts) != 2 || pts[1].FundingRate != nil {
		t.Fatalf("expected OI points without funding on fallback, got pts=%+v err=%v", pts, err)
	}
}

func TestFetchBinanceCryptoPerpSymbols_ParallelSingleflightAndCopy(t *testing.T) {
	var arrived atomic.Int32
	allArrived := make(chan struct{})
	var infoCalls, tickerCalls atomic.Int32
	var failTickers atomic.Bool

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case strings.Contains(r.URL.Path, "/fapi/v1/exchangeInfo"):
			infoCalls.Add(1)
			if !failTickers.Load() {
				if arrived.Add(1) == 2 {
					close(allArrived)
				}
				select {
				case <-allArrived:
				case <-time.After(2 * time.Second):
				}
				time.Sleep(40 * time.Millisecond)
			}
			_ = json.NewEncoder(w).Encode(map[string]any{
				"symbols": []map[string]string{
					{"symbol": "ETHUSDT", "status": "TRADING", "contractType": "PERPETUAL", "quoteAsset": "USDT", "underlyingType": "COIN"},
					{"symbol": "BTCUSDT", "status": "TRADING", "contractType": "PERPETUAL", "quoteAsset": "USDT", "underlyingType": "COIN"},
				},
			})
		case strings.Contains(r.URL.Path, "/fapi/v1/ticker/24hr"):
			tickerCalls.Add(1)
			if failTickers.Load() {
				http.Error(w, "tickers down", http.StatusInternalServerError)
				return
			}
			if arrived.Add(1) == 2 {
				close(allArrived)
			}
			select {
			case <-allArrived:
			case <-time.After(2 * time.Second):
			}
			time.Sleep(40 * time.Millisecond)
			_ = json.NewEncoder(w).Encode([]map[string]string{
				{"symbol": "BTCUSDT", "quoteVolume": "9000000"},
				{"symbol": "ETHUSDT", "quoteVolume": "3000000"},
			})
		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()

	cleanup := SetBinanceTestHooks(testHTTPClient(srv).Transport, "")
	defer cleanup()

	const callers = 8
	var wg sync.WaitGroup
	results := make([][]string, callers)
	allows := make([]map[string]bool, callers)
	errs := make([]error, callers)

	// One caller cancels early; shared singleflight must still succeed for others.
	cancelCtx, cancel := context.WithCancel(context.Background())
	wg.Add(1)
	go func() {
		defer wg.Done()
		time.Sleep(10 * time.Millisecond)
		cancel()
	}()
	wg.Add(1)
	go func() {
		defer wg.Done()
		_, _, _ = FetchBinanceCryptoPerpSymbols(cancelCtx)
	}()

	for i := 0; i < callers; i++ {
		i := i
		wg.Add(1)
		go func() {
			defer wg.Done()
			results[i], allows[i], errs[i] = FetchBinanceCryptoPerpSymbols(context.Background())
		}()
	}
	wg.Wait()

	if infoCalls.Load() != 1 || tickerCalls.Load() != 1 {
		t.Fatalf("expected 1 upstream fetch each, got exchangeInfo=%d ticker24hr=%d", infoCalls.Load(), tickerCalls.Load())
	}
	if arrived.Load() != 2 {
		t.Fatalf("expected exchangeInfo and ticker24hr to run concurrently, got %d arrivals", arrived.Load())
	}
	for i := 0; i < callers; i++ {
		if errs[i] != nil {
			t.Fatalf("caller %d failed: %v", i, errs[i])
		}
		if len(results[i]) != 2 || results[i][0] != "BTC/USDT:USDT" {
			t.Fatalf("caller %d unexpected sorted=%v", i, results[i])
		}
	}

	// Mutate caller 0's copies and ensure caller 1 is unaffected.
	results[0][0] = "MUTATED"
	allows[0]["BTC/USDT:USDT"] = false
	if results[1][0] != "BTC/USDT:USDT" || !allows[1]["BTC/USDT:USDT"] {
		t.Fatalf("singleflight returned shared mutable slice/map")
	}

	// Fallback when 24hr tickers fail.
	resetBinanceTestCaches()
	failTickers.Store(true)
	syms, allow, err := FetchBinanceCryptoPerpSymbols(context.Background())
	if err != nil || len(syms) != 2 || !allow["BTC/USDT:USDT"] {
		t.Fatalf("expected alphabetical fallback when ticker24hr fails, got syms=%v allow=%v err=%v", syms, allow, err)
	}
}

func TestFetchBybitCryptoPerpSymbols_ParallelSingleflightAndCopy(t *testing.T) {
	resetBybitCryptoCacheForTest(t)

	var arrived atomic.Int32
	allArrived := make(chan struct{})
	var infoCalls, tickerCalls atomic.Int32
	var failTickers atomic.Bool

	rt := roundTripFunc(func(req *http.Request) (*http.Response, error) {
		var body string
		status := http.StatusOK
		switch req.URL.Path {
		case "/v5/market/instruments-info":
			infoCalls.Add(1)
			if !failTickers.Load() {
				if arrived.Add(1) == 2 {
					close(allArrived)
				}
				select {
				case <-allArrived:
				case <-time.After(2 * time.Second):
				}
				time.Sleep(40 * time.Millisecond)
			}
			body = `{"retCode":0,"result":{"nextPageCursor":"","list":[
				{"symbol":"ETHUSDT","contractType":"LinearPerpetual","status":"Trading","quoteCoin":"USDT","settleCoin":"USDT","launchTime":"1600000000000","symbolType":""},
				{"symbol":"BTCUSDT","contractType":"LinearPerpetual","status":"Trading","quoteCoin":"USDT","settleCoin":"USDT","launchTime":"1600000000000","symbolType":""}
			]}}`
		case "/v5/market/tickers":
			tickerCalls.Add(1)
			if failTickers.Load() {
				status = http.StatusInternalServerError
				body = `{"retCode":1}`
			} else {
				if arrived.Add(1) == 2 {
					close(allArrived)
				}
				select {
				case <-allArrived:
				case <-time.After(2 * time.Second):
				}
				time.Sleep(40 * time.Millisecond)
				body = `{"retCode":0,"result":{"list":[
					{"symbol":"BTCUSDT","turnover24h":"8000000"},
					{"symbol":"ETHUSDT","turnover24h":"2000000"}
				]}}`
			}
		default:
			status = http.StatusNotFound
		}
		return &http.Response{
			StatusCode: status,
			Header:     http.Header{"Content-Type": []string{"application/json"}},
			Body:       io.NopCloser(strings.NewReader(body)),
		}, nil
	})
	cleanup := SetBybitTestHooks(rt, "")
	defer cleanup()

	const callers = 8
	var wg sync.WaitGroup
	results := make([][]string, callers)
	allows := make([]map[string]bool, callers)
	errs := make([]error, callers)

	cancelCtx, cancel := context.WithCancel(context.Background())
	wg.Add(1)
	go func() {
		defer wg.Done()
		time.Sleep(10 * time.Millisecond)
		cancel()
	}()
	wg.Add(1)
	go func() {
		defer wg.Done()
		_, _, _ = FetchBybitCryptoPerpSymbols(cancelCtx)
	}()

	for i := 0; i < callers; i++ {
		i := i
		wg.Add(1)
		go func() {
			defer wg.Done()
			results[i], allows[i], errs[i] = FetchBybitCryptoPerpSymbols(context.Background())
		}()
	}
	wg.Wait()

	if infoCalls.Load() != 1 || tickerCalls.Load() != 1 {
		t.Fatalf("expected 1 upstream fetch each, got instruments=%d tickers=%d", infoCalls.Load(), tickerCalls.Load())
	}
	if arrived.Load() != 2 {
		t.Fatalf("expected instruments and tickers to run concurrently, got %d arrivals", arrived.Load())
	}
	for i := 0; i < callers; i++ {
		if errs[i] != nil {
			t.Fatalf("caller %d failed: %v", i, errs[i])
		}
		if len(results[i]) != 2 || results[i][0] != "BTC/USDT:USDT" {
			t.Fatalf("caller %d unexpected sorted=%v", i, results[i])
		}
	}

	results[0][0] = "MUTATED"
	allows[0]["BTC/USDT:USDT"] = false
	if results[1][0] != "BTC/USDT:USDT" || !allows[1]["BTC/USDT:USDT"] {
		t.Fatalf("singleflight returned shared mutable slice/map")
	}

	// Fallback when tickers fail.
	resetBybitCryptoCacheForTest(t)
	failTickers.Store(true)
	syms, allow, err := FetchBybitCryptoPerpSymbols(context.Background())
	if err != nil || len(syms) != 2 || !allow["BTC/USDT:USDT"] {
		t.Fatalf("expected fallback when bybit tickers fail, got syms=%v allow=%v err=%v", syms, allow, err)
	}
}

func TestTradersSingleflight_PublicAndHyperliquid(t *testing.T) {
	var hlCalls, okxCalls atomic.Int32

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case strings.Contains(r.URL.Path, "/Mainnet/leaderboard"):
			hlCalls.Add(1)
			time.Sleep(50 * time.Millisecond)
			_, _ = w.Write([]byte(`{"leaderboardRows":[
				{"ethAddress":"0x1111111111111111111111111111111111111111","displayName":"AlphaHL","accountValue":"50000","windowPerformances":[["month",{"pnl":"12000","roi":"0.24","vlm":"500000"}]]}
			]}`))
		case strings.Contains(r.URL.Path, "/api/v5/copytrading/public-lead-traders"):
			okxCalls.Add(1)
			time.Sleep(50 * time.Millisecond)
			_, _ = w.Write([]byte(`{"code":"0","data":[{"ranks":[
				{"uniqueCode":"OKX1","nickName":"AlphaOKX","pnlRatio":"0.35","pnl":"25000","winRatio":"0.65","aum":"100000","leadDays":"90","copyTraderNum":"120"}
			]}]}`))
		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()

	setTraderTestHTTPClient(t, testHTTPClient(srv))

	// 1) Concurrent cold callers to fetchHyperliquidTraders must stream once.
	const callers = 8
	var wg sync.WaitGroup
	hlResults := make([][]TraderProfile, callers)
	hlErrs := make([]error, callers)

	cancelCtx, cancel := context.WithCancel(context.Background())
	wg.Add(1)
	go func() {
		defer wg.Done()
		time.Sleep(10 * time.Millisecond)
		cancel()
	}()
	wg.Add(1)
	go func() {
		defer wg.Done()
		_, _ = fetchHyperliquidTraders(cancelCtx)
	}()

	for i := 0; i < callers; i++ {
		i := i
		wg.Add(1)
		go func() {
			defer wg.Done()
			hlResults[i], hlErrs[i] = fetchHyperliquidTraders(context.Background())
		}()
	}
	wg.Wait()

	if hlCalls.Load() != 1 {
		t.Fatalf("expected 1 Hyperliquid leaderboard stream, got %d", hlCalls.Load())
	}
	for i := 0; i < callers; i++ {
		if hlErrs[i] != nil || len(hlResults[i]) != 1 || hlResults[i][0].Nickname != "AlphaHL" {
			t.Fatalf("caller %d unexpected result=%+v err=%v", i, hlResults[i], hlErrs[i])
		}
	}
	hlResults[0][0].Nickname = "MUTATED"
	if hlResults[1][0].Nickname != "AlphaHL" {
		t.Fatalf("fetchHyperliquidTraders returned shared slice")
	}

	// 2) Concurrent cold callers to fetchPublicTraders must coalesce into 1 upstream fetch.
	// Use page=2 so a single fetchOKXTraders execution issues exactly 1 HTTP request.
	pubResults := make([]TraderListResult, callers)
	pubErrs := make([]error, callers)
	for i := 0; i < callers; i++ {
		i := i
		wg.Add(1)
		go func() {
			defer wg.Done()
			pubResults[i], pubErrs[i] = fetchPublicTraders(context.Background(), "okx", "roi", "", 2, 20, false)
		}()
	}
	wg.Wait()

	if okxCalls.Load() != 1 {
		t.Fatalf("expected 1 OKX trader fetch via fetchPublicTraders singleflight, got %d", okxCalls.Load())
	}
	for i := 0; i < callers; i++ {
		if pubErrs[i] != nil || len(pubResults[i].Traders) != 1 || pubResults[i].Traders[0].Nickname != "AlphaOKX" {
			t.Fatalf("caller %d unexpected public result=%+v err=%v", i, pubResults[i], pubErrs[i])
		}
	}
	pubResults[0].Traders[0].Nickname = "MUTATED"
	if pubResults[1].Traders[0].Nickname != "AlphaOKX" {
		t.Fatalf("fetchPublicTraders returned shared slice")
	}
}
