package exchange

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"strings"
	"testing"
	"time"
)

type traderRoundTripFunc func(*http.Request) (*http.Response, error)

func (f traderRoundTripFunc) RoundTrip(req *http.Request) (*http.Response, error) {
	return f(req)
}

func traderJSONResp(status int, body string) *http.Response {
	return &http.Response{
		StatusCode: status,
		Header:     make(http.Header),
		Body:       io.NopCloser(strings.NewReader(body)),
	}
}

func TestTraderHelpersAndSorting(t *testing.T) {
	t.Parallel()

	for _, tc := range []struct{ in, want string }{
		{"bn", "binance"},
		{"binance", "binance"},
		{"okex", "okx"},
		{"okx", "okx"},
		{"hl", "hyperliquid"},
		{"hyperliquid", "hyperliquid"},
		{"all", "all"},
		{"unknown", ""},
	} {
		if got := normalizeTraderSource(tc.in); got != tc.want {
			t.Errorf("normalizeTraderSource(%q) = %q, want %q", tc.in, got, tc.want)
		}
	}

	for _, tc := range []struct{ in, want string }{
		{"BTCUSDT", "BTC/USDT:USDT"},
		{"ETH-USDT-SWAP", "ETH/USDT:USDT"},
		{"SOL/USDT:USDT", "SOL/USDT:USDT"},
		{"", ""},
	} {
		if got := NormalizeSwapSymbol(tc.in); got != tc.want {
			t.Errorf("NormalizeSwapSymbol(%q) = %q, want %q", tc.in, got, tc.want)
		}
	}

	if got := normalizeHyperliquidCoin("BTC"); got != "BTC/USDT:USDT" {
		t.Fatalf("normalizeHyperliquidCoin(BTC) = %q", got)
	}
	if got := normalizeHyperliquidCoin("kPEPE"); got != "1000PEPE/USDT:USDT" {
		t.Fatalf("normalizeHyperliquidCoin(kPEPE) = %q", got)
	}
	if got := normalizeHyperliquidCoin(""); got != "" {
		t.Fatalf("normalizeHyperliquidCoin('') = %q", got)
	}
	if got := shortTraderName("0x1234567890abcdef"); !strings.Contains(got, "...") {
		t.Fatalf("shortTraderName long = %q", got)
	}
	if got := shortTraderName("short"); got != "short" {
		t.Fatalf("shortTraderName short = %q", got)
	}
	if parseFlexFloat(12.5) != 12.5 || parseFlexFloat("1234.5") != 1234.5 || parseFlexFloat(json.Number("7.5")) != 7.5 || parseFlexFloat(nil) != 0 {
		t.Fatal("parseFlexFloat mismatch")
	}
	if normalizeEpochSec(1700000000000) != 1700000000 || normalizeEpochSec(1700000000) != 1700000000 {
		t.Fatal("normalizeEpochSec mismatch")
	}

	profiles := []TraderProfile{
		{ID: "a", ROI30d: 10, PnL30d: 500, AUM: 1000, WinRate: 50, Followers: 10},
		{ID: "b", ROI30d: 50, PnL30d: 100, AUM: 5000, WinRate: 80, Followers: 5},
		{ID: "c", ROI30d: 20, PnL30d: 900, AUM: 2000, WinRate: 60, Followers: 50},
	}
	SortTraderProfiles(profiles, "roi")
	if profiles[0].ID != "b" {
		t.Fatalf("sort roi: got %s", profiles[0].ID)
	}
	SortTraderProfiles(profiles, "pnl")
	if profiles[0].ID != "c" {
		t.Fatalf("sort pnl: got %s", profiles[0].ID)
	}
	SortTraderProfiles(profiles, "aum")
	if profiles[0].ID != "b" {
		t.Fatalf("sort aum: got %s", profiles[0].ID)
	}
	SortTraderProfiles(profiles, "winrate")
	if profiles[0].ID != "b" {
		t.Fatalf("sort winrate: got %s", profiles[0].ID)
	}
	SortTraderProfiles(profiles, "unknown")
	if profiles[0].ID != "b" {
		t.Fatalf("sort default(roi): got %s", profiles[0].ID)
	}
}

func TestFetchPublicTradersAndRecords_MockedHTTP(t *testing.T) {
	// Mutates package-level traderHTTPClient and caches, so do not call t.Parallel().
	origClient := traderHTTPClient
	t.Cleanup(func() {
		traderHTTPClient = origClient
		traderListCacheMu.Lock()
		traderListCache = make(map[string]cachedTraderList)
		traderListCacheMu.Unlock()
		hlLeaderMu.Lock()
		hlLeaderRows = nil
		hlLeaderFetchedAt = time.Time{}
		hlLeaderMu.Unlock()
		traderRecordsMu.Lock()
		traderRecordsCache = make(map[string]cachedTraderRecords)
		traderRecordsMu.Unlock()
	})

	nowMs := time.Now().UnixMilli()
	traderHTTPClient = func() *http.Client {
		return &http.Client{
			Transport: traderRoundTripFunc(func(r *http.Request) (*http.Response, error) {
				switch {
				case strings.HasPrefix(r.URL.String(), binanceCopyQueryURL):
					return traderJSONResp(http.StatusOK, `{
						"code":"000000",
						"data":{"list":[{
							"leadPortfolioId":"bn-1",
							"nickname":"BinanceAce",
							"roi":120.5,
							"pnl":45000,
							"aum":250000,
							"mdd":8.2,
							"winRate":72.0,
							"currentCopyCount":120,
							"startTime":1700000000000
						}]}
					}`), nil
				case strings.HasPrefix(r.URL.String(), binanceCopyPosHistURL):
					return traderJSONResp(http.StatusOK, `{
						"code":"000000",
						"data":{"list":[{
							"id":"p1",
							"symbol":"BTCUSDT",
							"side":"LONG",
							"opened":1700000000000,
							"closed":1700003600000,
							"avgCost":60000,
							"avgClosePrice":63000,
							"closingPnl":300,
							"closedVolume":0.1,
							"leverage":5,
							"status":"Closed"
						}]}
					}`), nil
				case strings.HasPrefix(r.URL.String(), binanceCopyLivePosURL):
					return traderJSONResp(http.StatusOK, `{
						"code":"000000",
						"data":[{
							"symbol":"ETHUSDT",
							"positionSide":"SHORT",
							"positionAmount":"-2.0",
							"entryPrice":"3000",
							"markPrice":"2900",
							"leverage":4,
							"unrealizedProfit":"200"
						}]
					}`), nil
				case strings.HasPrefix(r.URL.String(), okxCopyLeadTradersURL):
					return traderJSONResp(http.StatusOK, `{
						"code":"0",
						"data":[{"ranks":[{
							"uniqueCode":"okx-u1",
							"nickName":"OKXPro",
							"pnlRatio":"0.85",
							"pnl":"32000",
							"winRatio":"0.68",
							"aum":"180000",
							"leadDays":"90",
							"copyTraderNum":"75"
						}]}]
					}`), nil
				case strings.HasPrefix(r.URL.String(), okxCopyPosHistURL):
					return traderJSONResp(http.StatusOK, `{
						"code":"0",
						"data":[{
							"subPosId":"sp-1",
							"instId":"SOL-USDT-SWAP",
							"posSide":"long",
							"openTime":"1700000000000",
							"closeTime":"1700007200000",
							"openAvgPx":"100",
							"closeAvgPx":"115",
							"lever":"5",
							"subPos":"10",
							"margin":"200",
							"pnl":"150",
							"pnlRatio":"0.75"
						}]
					}`), nil
				case strings.HasPrefix(r.URL.String(), okxCopyLivePosURL):
					return traderJSONResp(http.StatusOK, `{
						"code":"0",
						"data":[{
							"instId":"BTC-USDT-SWAP",
							"posSide":"long",
							"openAvgPx":"62000",
							"markPx":"64000",
							"lever":"5",
							"subPos":"0.5",
							"upl":"1000",
							"uplRatio":"0.16",
							"openTime":"1700000000000"
						}]
					}`), nil
				case strings.HasPrefix(r.URL.String(), hyperliquidLeaderURL):
					return traderJSONResp(http.StatusOK, `{
						"leaderboardRows":[{
							"ethAddress":"0xabcdef1234567890",
							"displayName":"HLWhale",
							"accountValue":"500000",
							"windowPerformances":[["month",{"pnl":"80000","roi":"0.45","vlm":"5000000"}]]
						}]
					}`), nil
				case strings.HasPrefix(r.URL.String(), hyperliquidInfoURL):
					bodyBytes, _ := io.ReadAll(r.Body)
					if strings.Contains(string(bodyBytes), "userFills") {
						return traderJSONResp(http.StatusOK, `[
							{"coin":"BTC","px":"60000","sz":"0.5","side":"B","time":`+jsonInt64(nowMs-7200000)+`,"startPosition":"0","dir":"Open Long","closedPnl":"0"},
							{"coin":"BTC","px":"62000","sz":"0.5","side":"A","time":`+jsonInt64(nowMs-3600000)+`,"startPosition":"0.5","dir":"Close Long","closedPnl":"1000"}
						]`), nil
					}
					return traderJSONResp(http.StatusOK, `{
						"time":`+jsonInt64(nowMs)+`,
						"assetPositions":[{
							"position":{
								"coin":"ETH",
								"szi":"-2.0",
								"entryPx":"3000",
								"positionValue":"5800",
								"unrealizedPnl":"200",
								"returnOnEquity":"0.10",
								"leverage":{"value":5}
							}
						}]
					}`), nil
				default:
					return traderJSONResp(http.StatusNotFound, "not found"), nil
				}
			}),
		}
	}

	ctx := context.Background()

	// 1. fetchPublicTraders across all sources.
	res, err := fetchPublicTraders(ctx, "all", "roi", "", 1, 60, false)
	if err != nil {
		t.Fatalf("fetchPublicTraders(all): %v", err)
	}
	if len(res.Traders) < 3 {
		t.Fatalf("expected >= 3 traders from binance+okx+hl, got %d: %+v", len(res.Traders), res.Traders)
	}

	// Second call hits in-memory cache.
	cached, err := fetchPublicTraders(ctx, "all", "roi", "", 1, 60, false)
	if err != nil || len(cached.Traders) != len(res.Traders) {
		t.Fatalf("cached fetchPublicTraders mismatch: %+v err=%v", cached, err)
	}

	// Fresh call with query filter.
	filtered, err := FetchPublicTradersFresh(ctx, "all", "pnl", "HLWhale", 1, 60)
	if err != nil || len(filtered.Traders) != 1 || filtered.Traders[0].Nickname != "HLWhale" {
		t.Fatalf("filtered FetchPublicTradersFresh = %+v err=%v", filtered, err)
	}

	// 2. FetchPublicTraderRecords for Binance, OKX, and Hyperliquid.
	bnRec, err := FetchPublicTraderRecords(ctx, "binance", "bn-1", "BinanceAce", "", 100, false)
	if err != nil || len(bnRec.Deliveries) != 1 || len(bnRec.Positions) != 1 {
		t.Fatalf("binance records = %+v err=%v", bnRec, err)
	}
	okxRec, err := FetchPublicTraderRecords(ctx, "okx", "okx-u1", "OKXPro", "", 100, false)
	if err != nil || len(okxRec.Deliveries) != 1 || len(okxRec.Positions) != 1 {
		t.Fatalf("okx records = %+v err=%v", okxRec, err)
	}
	hlRec, err := FetchPublicTraderRecords(ctx, "hyperliquid", "0xabcdef1234567890", "HLWhale", "", 100, false)
	if err != nil || len(hlRec.Deliveries) != 1 || len(hlRec.Positions) != 1 {
		t.Fatalf("hyperliquid records = %+v err=%v", hlRec, err)
	}
	// Cache hit on records.
	hlCached, err := FetchPublicTraderRecords(ctx, "hyperliquid", "0xabcdef1234567890", "HLWhale", "", 100, false)
	if err != nil || len(hlCached.Deliveries) != 1 {
		t.Fatalf("cached hl records = %+v err=%v", hlCached, err)
	}

	// Validation errors.
	if _, err := FetchPublicTraderRecords(ctx, "unknown", "id", "", "", 100, false); err == nil {
		t.Fatal("expected error for unsupported source")
	}
	if _, err := FetchPublicTraderRecords(ctx, "okx", "", "", "", 100, false); err == nil {
		t.Fatal("expected error for empty external ID")
	}
}

func jsonInt64(v int64) string {
	b, _ := json.Marshal(v)
	return string(b)
}
