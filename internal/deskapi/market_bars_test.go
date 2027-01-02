package deskapi_test

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"testing"

	"github.com/ArchdevilForge/kairos/internal/cache"
	"github.com/ArchdevilForge/kairos/internal/deskapi"
	"github.com/ArchdevilForge/kairos/internal/exchange"
	"github.com/ArchdevilForge/kairos/internal/types"
)

// TestMarketBarsCursorTS verifies cursor_ts zero-lookahead enforcement on /api/v1/market/bars.
func TestMarketBarsCursorTS(t *testing.T) {
	ctx := context.Background()
	rt := fnRT(func(req *http.Request) (*http.Response, error) {
		var body string
		switch req.URL.Path {
		case "/v5/market/instruments-info":
			body = `{"retCode":0,"result":{"nextPageCursor":"","list":[
				{"symbol":"BTCUSDT","contractType":"LinearPerpetual","status":"Trading","quoteCoin":"USDT","settleCoin":"USDT","launchTime":"1600000000000"},
				{"symbol":"NVDAUSDT","contractType":"LinearPerpetual","status":"Trading","quoteCoin":"USDT","settleCoin":"USDT","launchTime":"1700000000000","symbolType":"stock","fullName":"NVIDIA","underlyingTicker":"NVDA","marketRegion":"US"}
			]}}`
		case "/v5/market/tickers":
			body = `{"retCode":0,"result":{"list":[
				{"symbol":"BTCUSDT","turnover24h":"5000000000"},
				{"symbol":"NVDAUSDT","turnover24h":"120000000"}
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

	store, err := cache.Open(filepath.Join(t.TempDir(), "bars-cursor.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = store.Close() }()

	const (
		baseOpen = int64(1700006400)
		cursorTS = baseOpen + 1800 // 2 closed 15m bars (baseOpen, baseOpen+900); baseOpen+1800 is NOT closed!
	)
	var bars15m []types.Candle
	for i := 0; i < 6; i++ {
		bars15m = append(bars15m, types.Candle{
			Timestamp: baseOpen + int64(i)*900,
			Open:      130 + float64(i),
			High:      131 + float64(i),
			Low:       129 + float64(i),
			Close:     130.5 + float64(i),
			Volume:    100,
		})
	}
	if err := store.UpsertKlines(ctx, "BTC/USDT:USDT", "15m", "bybit", bars15m); err != nil {
		t.Fatal(err)
	}

	srv := deskapi.NewServer(nil, store, "tok")
	defer srv.Close()
	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()

	// /api/v1/market/bars honors cursor_ts (open + 900 <= cursorTS).
	req, _ := http.NewRequest(http.MethodGet, fmt.Sprintf("%s/api/v1/market/bars?symbol=BTC/USDT:USDT&tf=15m&limit=20&cursor_ts=%d", ts.URL, cursorTS), nil)
	req.Header.Set("Authorization", "Bearer tok")
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = resp.Body.Close() }()
	var mb deskapi.MarketBarsResponse
	if err := json.NewDecoder(resp.Body).Decode(&mb); err != nil {
		t.Fatal(err)
	}
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("expected 200, got %d", resp.StatusCode)
	}
	if len(mb.Bars) != 2 || mb.Bars[len(mb.Bars)-1].Time > cursorTS-900 {
		t.Fatalf("market/bars leaked unclosed bar at cursor_ts=%d: bars=%+v", cursorTS, mb.Bars)
	}
}
