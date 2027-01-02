package deskapi

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/ArchdevilForge/kairos/internal/cache"
	"github.com/ArchdevilForge/kairos/internal/evaluation"
	"github.com/ArchdevilForge/kairos/internal/exchange"
	"github.com/ArchdevilForge/kairos/internal/storage"
	"github.com/ArchdevilForge/kairos/internal/types"
)

type roundTripFunc func(*http.Request) (*http.Response, error)

func (f roundTripFunc) RoundTrip(r *http.Request) (*http.Response, error) { return f(r) }

type fakeAnnotationLister struct {
	items []storage.GateAnnotation
}

func (f fakeAnnotationLister) ListAnnotations() ([]storage.GateAnnotation, error) {
	return f.items, nil
}

func newTestCacheStore(t *testing.T) *cache.Store {
	t.Helper()
	store, err := cache.Open(filepath.Join(t.TempDir(), "desk-test.db"))
	if err != nil {
		t.Fatalf("open cache store: %v", err)
	}
	t.Cleanup(func() { _ = store.Close() })
	return store
}

func doReq(t *testing.T, h http.Handler, method, target, token string, body any) *httptest.ResponseRecorder {
	t.Helper()
	var rdr io.Reader
	if body != nil {
		switch v := body.(type) {
		case string:
			rdr = strings.NewReader(v)
		default:
			b, err := json.Marshal(v)
			if err != nil {
				t.Fatalf("marshal request body: %v", err)
			}
			rdr = bytes.NewReader(b)
		}
	}
	if strings.HasPrefix(target, "/") {
		target = "http://127.0.0.1" + target
	}
	req := httptest.NewRequest(method, target, rdr)
	if token != "" {
		req.Header.Set("Authorization", "Bearer "+token)
	}
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	return rec
}

func TestHandleHealthAndAuthMiddleware(t *testing.T) {
	srv := NewServer(nil, nil, "secret-token")
	defer srv.Close()
	h := srv.Handler()

	// CORS preflight OPTIONS with allowed Origin returns 204 without auth.
	optReq := httptest.NewRequest(http.MethodOptions, "http://127.0.0.1/api/v1/bootstrap", nil)
	optReq.Header.Set("Origin", DefaultAppOrigin)
	opt := httptest.NewRecorder()
	h.ServeHTTP(opt, optReq)
	if opt.Code != http.StatusNoContent {
		t.Fatalf("OPTIONS expected 204, got %d", opt.Code)
	}
	if opt.Header().Get("Access-Control-Allow-Origin") != DefaultAppOrigin {
		t.Fatalf("unexpected CORS header: %v", opt.Header())
	}

	// GET /api/v1/health requires Bearer auth and returns ok+ts when authorized.
	unauthHealth := doReq(t, h, http.MethodGet, "/api/v1/health", "", nil)
	if unauthHealth.Code != http.StatusUnauthorized {
		t.Fatalf("GET /api/v1/health without token expected 401, got %d", unauthHealth.Code)
	}
	rec := doReq(t, h, http.MethodGet, "/api/v1/health", "secret-token", nil)
	if rec.Code != http.StatusOK {
		t.Fatalf("GET /api/v1/health expected 200, got %d: %s", rec.Code, rec.Body.String())
	}
	var health struct {
		OK bool  `json:"ok"`
		TS int64 `json:"ts"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &health); err != nil {
		t.Fatalf("unmarshal health: %v", err)
	}
	if !health.OK || health.TS <= 0 {
		t.Fatalf("unexpected health payload: %+v", health)
	}

	// Protected route rejects missing, wrong, or query-string tokens.
	unauth := doReq(t, h, http.MethodGet, "/api/v1/drawings?symbol=BTCUSDT", "", nil)
	if unauth.Code != http.StatusUnauthorized {
		t.Fatalf("expected 401 without token, got %d", unauth.Code)
	}
	wrong := doReq(t, h, http.MethodGet, "/api/v1/drawings?symbol=BTCUSDT", "wrong-token", nil)
	if wrong.Code != http.StatusUnauthorized {
		t.Fatalf("expected 401 with wrong token, got %d", wrong.Code)
	}
	qAuth := doReq(t, h, http.MethodGet, "/api/v1/drawings?symbol=BTCUSDT&token=secret-token", "", nil)
	if qAuth.Code != http.StatusUnauthorized {
		t.Fatalf("expected 401 with query token, got %d", qAuth.Code)
	}
}

func TestDrawingsCRUDHandlers(t *testing.T) {
	store := newTestCacheStore(t)
	srv := NewServer(nil, store, "tok")
	defer srv.Close()
	h := srv.Handler()

	// Empty list initially.
	rec := doReq(t, h, http.MethodGet, "/api/v1/drawings?symbol=BTCUSDT", "tok", nil)
	if rec.Code != http.StatusOK {
		t.Fatalf("list drawings status=%d body=%s", rec.Code, rec.Body.String())
	}
	var empty []cache.ChartDrawing
	if err := json.Unmarshal(rec.Body.Bytes(), &empty); err != nil {
		t.Fatalf("decode empty list: %v", err)
	}
	if len(empty) != 0 {
		t.Fatalf("expected 0 drawings, got %d", len(empty))
	}

	// Validation errors on create.
	if r := doReq(t, h, http.MethodPost, "/api/v1/drawings", "tok", "{bad-json"); r.Code != http.StatusBadRequest {
		t.Fatalf("expected 400 for invalid JSON, got %d", r.Code)
	}
	if r := doReq(t, h, http.MethodPost, "/api/v1/drawings", "tok", CreateDrawingRequest{
		Symbol: "", Kind: "hline",
	}); r.Code != http.StatusBadRequest {
		t.Fatalf("expected 400 for empty symbol, got %d", r.Code)
	}
	if r := doReq(t, h, http.MethodPost, "/api/v1/drawings", "tok", CreateDrawingRequest{
		Symbol: "BTCUSDT", Kind: "invalid_kind",
	}); r.Code != http.StatusBadRequest {
		t.Fatalf("expected 400 for invalid kind, got %d", r.Code)
	}

	// Create two drawings.
	createRec := doReq(t, h, http.MethodPost, "/api/v1/drawings", "tok", CreateDrawingRequest{
		Symbol: "BTCUSDT",
		Kind:   "hline",
		Points: []cache.ChartDrawingPoint{{Time: 1700000000, Price: 65000}},
		Label:  "Resistance",
	})
	if createRec.Code != http.StatusCreated {
		t.Fatalf("create drawing expected 201, got %d: %s", createRec.Code, createRec.Body.String())
	}
	var created cache.ChartDrawing
	if err := json.Unmarshal(createRec.Body.Bytes(), &created); err != nil {
		t.Fatalf("decode created drawing: %v", err)
	}
	if created.ID <= 0 || created.Symbol != "BTC/USDT:USDT" || created.Kind != "hline" || created.Label != "Resistance" {
		t.Fatalf("unexpected created drawing: %+v", created)
	}

	createRec2 := doReq(t, h, http.MethodPost, "/api/v1/drawings", "tok", CreateDrawingRequest{
		Symbol: "BTC/USDT:USDT",
		Kind:   "trend",
		Points: []cache.ChartDrawingPoint{{Time: 1700000000, Price: 64000}, {Time: 1700003600, Price: 65500}},
		Label:  "Trendline",
	})
	if createRec2.Code != http.StatusCreated {
		t.Fatalf("create second drawing expected 201, got %d", createRec2.Code)
	}

	// Update drawing.
	newLabel := "Updated Resistance"
	updRec := doReq(t, h, http.MethodPut, "/api/v1/drawings/"+strconv.FormatInt(created.ID, 10), "tok", UpdateDrawingRequest{
		Points: []cache.ChartDrawingPoint{{Time: 1700000000, Price: 65250}},
		Label:  &newLabel,
	})
	if updRec.Code != http.StatusOK {
		t.Fatalf("update drawing expected 200, got %d: %s", updRec.Code, updRec.Body.String())
	}
	var updated cache.ChartDrawing
	if err := json.Unmarshal(updRec.Body.Bytes(), &updated); err != nil {
		t.Fatalf("decode updated drawing: %v", err)
	}
	if updated.Label != newLabel || len(updated.Points) != 1 || updated.Points[0].Price != 65250 {
		t.Fatalf("unexpected updated drawing: %+v", updated)
	}

	// Update validation & 404.
	if r := doReq(t, h, http.MethodPut, "/api/v1/drawings/not-an-id", "tok", UpdateDrawingRequest{}); r.Code != http.StatusBadRequest {
		t.Fatalf("expected 400 for invalid id, got %d", r.Code)
	}
	if r := doReq(t, h, http.MethodPut, "/api/v1/drawings/999999", "tok", UpdateDrawingRequest{
		Points: []cache.ChartDrawingPoint{{Time: 1700000000, Price: 1}},
	}); r.Code != http.StatusNotFound {
		t.Fatalf("expected 404 for unknown drawing id, got %d", r.Code)
	}

	// Delete single drawing.
	if r := doReq(t, h, http.MethodDelete, "/api/v1/drawings/bad", "tok", nil); r.Code != http.StatusBadRequest {
		t.Fatalf("expected 400 for invalid delete id, got %d", r.Code)
	}
	delRec := doReq(t, h, http.MethodDelete, "/api/v1/drawings/"+strconv.FormatInt(created.ID, 10), "tok", nil)
	if delRec.Code != http.StatusNoContent {
		t.Fatalf("delete drawing expected 204, got %d", delRec.Code)
	}

	// Delete remaining drawings for symbol.
	if r := doReq(t, h, http.MethodDelete, "/api/v1/drawings", "tok", nil); r.Code != http.StatusBadRequest {
		t.Fatalf("expected 400 for missing symbol param, got %d", r.Code)
	}
	delAllRec := doReq(t, h, http.MethodDelete, "/api/v1/drawings?symbol=BTCUSDT", "tok", nil)
	if delAllRec.Code != http.StatusNoContent {
		t.Fatalf("delete drawings for symbol expected 204, got %d", delAllRec.Code)
	}

	// Verify list is empty again.
	after := doReq(t, h, http.MethodGet, "/api/v1/drawings?symbol=BTC/USDT:USDT", "tok", nil)
	var remaining []cache.ChartDrawing
	if err := json.Unmarshal(after.Body.Bytes(), &remaining); err != nil {
		t.Fatalf("decode remaining: %v", err)
	}
	if len(remaining) != 0 {
		t.Fatalf("expected 0 remaining drawings, got %d", len(remaining))
	}

	// Nil-cache fallback paths.
	nilSrv := NewServer(nil, nil, "tok")
	defer nilSrv.Close()
	nh := nilSrv.Handler()
	if r := doReq(t, nh, http.MethodGet, "/api/v1/drawings?symbol=BTCUSDT", "tok", nil); r.Code != http.StatusOK {
		t.Fatalf("nil-cache list expected 200, got %d", r.Code)
	}
	if r := doReq(t, nh, http.MethodPost, "/api/v1/drawings", "tok", CreateDrawingRequest{Symbol: "BTCUSDT", Kind: "hline"}); r.Code != http.StatusServiceUnavailable {
		t.Fatalf("nil-cache create expected 503, got %d", r.Code)
	}
	if r := doReq(t, nh, http.MethodPut, "/api/v1/drawings/1", "tok", UpdateDrawingRequest{}); r.Code != http.StatusServiceUnavailable {
		t.Fatalf("nil-cache update expected 503, got %d", r.Code)
	}
	if r := doReq(t, nh, http.MethodDelete, "/api/v1/drawings/1", "tok", nil); r.Code != http.StatusNoContent {
		t.Fatalf("nil-cache delete expected 204, got %d", r.Code)
	}
	if r := doReq(t, nh, http.MethodDelete, "/api/v1/drawings?symbol=BTCUSDT", "tok", nil); r.Code != http.StatusNoContent {
		t.Fatalf("nil-cache delete-for-symbol expected 204, got %d", r.Code)
	}
}

func TestImportAndDeleteTraderHandlers(t *testing.T) {
	store := newTestCacheStore(t)
	srv := NewServer(nil, store, "tok")
	defer srv.Close()
	h := srv.Handler()

	// Validation errors.
	if r := doReq(t, h, http.MethodPost, "/api/v1/traders/import", "tok", "{bad"); r.Code != http.StatusBadRequest {
		t.Fatalf("expected 400 for invalid JSON, got %d", r.Code)
	}
	if r := doReq(t, h, http.MethodPost, "/api/v1/traders/import", "tok", map[string]any{
		"nickname": "", "deliveries": []any{},
	}); r.Code != http.StatusBadRequest {
		t.Fatalf("expected 400 for empty nickname, got %d", r.Code)
	}
	if r := doReq(t, h, http.MethodPost, "/api/v1/traders/import", "tok", map[string]any{
		"nickname": "Alpha", "deliveries": []any{},
	}); r.Code != http.StatusBadRequest {
		t.Fatalf("expected 400 for empty deliveries, got %d", r.Code)
	}
	if r := doReq(t, h, http.MethodPost, "/api/v1/traders/import", "tok", map[string]any{
		"nickname": "Alpha",
		"deliveries": []map[string]any{
			{"symbol": "", "side": "long", "open_time": 1700000000, "entry_price": 100, "exit_price": 110},
		},
	}); r.Code != http.StatusBadRequest {
		t.Fatalf("expected 400 when all rows invalid, got %d", r.Code)
	}

	// Happy path with mixed valid rows (long/short, string/number fields, ms/s timestamps) and 1 skipped row.
	impRec := doReq(t, h, http.MethodPost, "/api/v1/traders/import", "tok", map[string]any{
		"nickname":    "MomentumDesk",
		"external_id": "desk-001",
		"deliveries": []map[string]any{
			{
				"symbol":       "BTCUSDT",
				"side":         "long",
				"open_time":    1700000000,
				"close_time":   1700086400,
				"entry_price":  60000,
				"exit_price":   63000,
				"leverage":     5,
				"size":         0.5,
				"realized_pnl": 1500,
			},
			{
				"symbol":       "ETH/USDT:USDT",
				"side":         "做空",
				"open_time":    "2024-01-02T00:00:00Z",
				"close_time":   1704240000000,
				"entry_price":  "3000",
				"exit_price":   "2900",
				"leverage":     "10",
				"margin":       "300",
				"realized_pnl": "100",
				"roi_pct":      "33.3%",
			},
			{
				"symbol":      "SOLUSDT",
				"side":        "sideways",
				"open_time":   1700000000,
				"entry_price": 100,
				"exit_price":  105,
			},
		},
	})
	if impRec.Code != http.StatusCreated {
		t.Fatalf("import trader expected 201, got %d: %s", impRec.Code, impRec.Body.String())
	}
	var impResp struct {
		Trader   exchange.TraderProfile `json:"trader"`
		Count    int                    `json:"count"`
		Skipped  int                    `json:"skipped"`
		Warnings []string               `json:"warnings"`
	}
	if err := json.Unmarshal(impRec.Body.Bytes(), &impResp); err != nil {
		t.Fatalf("decode import resp: %v", err)
	}
	if impResp.Count != 2 || impResp.Skipped != 1 || len(impResp.Warnings) != 1 {
		t.Fatalf("unexpected import counts: %+v", impResp)
	}
	if !strings.HasPrefix(impResp.Trader.ID, "imp-") || impResp.Trader.Source != "imported" {
		t.Fatalf("unexpected imported trader profile: %+v", impResp.Trader)
	}

	// List imported traders and fetch records.
	listRec := doReq(t, h, http.MethodGet, "/api/v1/traders?source=imported", "tok", nil)
	if listRec.Code != http.StatusOK {
		t.Fatalf("list imported traders expected 200, got %d", listRec.Code)
	}
	recResp := doReq(t, h, http.MethodGet, "/api/v1/traders/records?source=imported&id="+impResp.Trader.ID, "tok", nil)
	if recResp.Code != http.StatusOK {
		t.Fatalf("imported trader records expected 200, got %d: %s", recResp.Code, recResp.Body.String())
	}

	// Delete validation, 404, and happy path.
	if r := doReq(t, h, http.MethodDelete, "/api/v1/traders/import/bad-id", "tok", nil); r.Code != http.StatusBadRequest {
		t.Fatalf("expected 400 for unsafe id, got %d", r.Code)
	}
	if r := doReq(t, h, http.MethodDelete, "/api/v1/traders/import/imp-missing", "tok", nil); r.Code != http.StatusNotFound {
		t.Fatalf("expected 404 for missing imported trader, got %d", r.Code)
	}
	delRec := doReq(t, h, http.MethodDelete, "/api/v1/traders/import/"+impResp.Trader.ID, "tok", nil)
	if delRec.Code != http.StatusOK {
		t.Fatalf("delete imported trader expected 200, got %d: %s", delRec.Code, delRec.Body.String())
	}
}

func TestScreenerAndWatchlistHandlers(t *testing.T) {
	deribitSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case strings.Contains(r.URL.Path, "get_volatility_index_data"):
			nowMs := float64(time.Now().UnixMilli())
			_ = json.NewEncoder(w).Encode(map[string]any{
				"result": map[string]any{
					"data": [][]float64{
						{nowMs - 86400000, 50, 52, 48, 49},
						{nowMs, 49, 51, 47, 48},
					},
				},
			})
		case strings.Contains(r.URL.Path, "get_book_summary_by_currency"):
			_ = json.NewEncoder(w).Encode(map[string]any{
				"result": []map[string]any{
					{"instrument_name": "BTC-29JAN27-100000-C", "open_interest": 1000, "mark_iv": 52.0, "underlying_price": 95000},
					{"instrument_name": "BTC-29JAN27-90000-P", "open_interest": 800, "mark_iv": 53.0, "underlying_price": 95000},
				},
			})
		default:
			http.NotFound(w, r)
		}
	}))
	defer deribitSrv.Close()
	defer exchange.SetDeribitTestHooks(deribitSrv.URL)()

	bybitRT := roundTripFunc(func(req *http.Request) (*http.Response, error) {
		var body string
		switch req.URL.Path {
		case "/v5/market/instruments-info":
			body = `{"retCode":0,"result":{"nextPageCursor":"","list":[
				{"symbol":"BTCUSDT","contractType":"LinearPerpetual","status":"Trading","quoteCoin":"USDT","settleCoin":"USDT","launchTime":"1600000000000"},
				{"symbol":"ETHUSDT","contractType":"LinearPerpetual","status":"Trading","quoteCoin":"USDT","settleCoin":"USDT","launchTime":"1600000000000"}
			]}}`
		case "/v5/market/tickers":
			body = `{"retCode":0,"result":{"list":[
				{"symbol":"BTCUSDT","lastPrice":"95000","price24hPcnt":"0.02","turnover24h":"5000000000","openInterestValue":"2000000000","fundingRate":"0.0001"},
				{"symbol":"ETHUSDT","lastPrice":"3500","price24hPcnt":"0.04","turnover24h":"2500000000","openInterestValue":"1000000000","fundingRate":"0.0001"}
			]}}`
		case "/v5/market/kline":
			nowMs := time.Now().UnixMilli()
			rows := make([][]string, 0, 30)
			for i := 0; i < 30; i++ {
				ts := nowMs - int64(i)*4*3600*1000
				px := 3400.0 + float64(30-i)*3.0
				rows = append(rows, []string{
					strconv.FormatInt(ts, 10),
					strconv.FormatFloat(px, 'f', 2, 64),
					strconv.FormatFloat(px+15, 'f', 2, 64),
					strconv.FormatFloat(px-10, 'f', 2, 64),
					strconv.FormatFloat(px+5, 'f', 2, 64),
					"1000", "3500000",
				})
			}
			b, _ := json.Marshal(map[string]any{
				"retCode": 0,
				"result":  map[string]any{"list": rows},
			})
			body = string(b)
		case "/v5/market/open-interest":
			nowMs := time.Now().UnixMilli()
			body = `{"retCode":0,"result":{"list":[
				{"openInterest":"300000","timestamp":"` + strconv.FormatInt(nowMs, 10) + `"},
				{"openInterest":"280000","timestamp":"` + strconv.FormatInt(nowMs-3600*1000, 10) + `"},
				{"openInterest":"260000","timestamp":"` + strconv.FormatInt(nowMs-4*3600*1000, 10) + `"}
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
	defer exchange.SetBybitTestHooks(bybitRT, "")()

	store := newTestCacheStore(t)
	srv := NewServer(nil, store, "tok")
	defer srv.Close()
	h := srv.Handler()

	// Watchlist CRUD.
	listRec := doReq(t, h, http.MethodGet, "/api/v1/watchlist", "tok", nil)
	if listRec.Code != http.StatusOK {
		t.Fatalf("GET /api/v1/watchlist status=%d", listRec.Code)
	}
	if r := doReq(t, h, http.MethodPut, "/api/v1/watchlist", "tok", "{bad"); r.Code != http.StatusBadRequest {
		t.Fatalf("expected 400 for invalid watchlist JSON, got %d", r.Code)
	}
	if r := doReq(t, h, http.MethodPut, "/api/v1/watchlist", "tok", UpsertWatchlistRequest{Symbol: ""}); r.Code != http.StatusBadRequest {
		t.Fatalf("expected 400 for empty watchlist symbol, got %d", r.Code)
	}
	putRec := doReq(t, h, http.MethodPut, "/api/v1/watchlist", "tok", UpsertWatchlistRequest{
		Symbol: "ETHUSDT",
		Tier:   1,
		Note:   "Strong leader",
	})
	if putRec.Code != http.StatusOK {
		t.Fatalf("PUT /api/v1/watchlist expected 200, got %d: %s", putRec.Code, putRec.Body.String())
	}
	var putResp WatchlistItemResponse
	if err := json.Unmarshal(putRec.Body.Bytes(), &putResp); err != nil {
		t.Fatalf("decode watchlist upsert: %v", err)
	}
	if putResp.Item.Symbol != "ETH/USDT:USDT" || putResp.Item.Tier != 1 || putResp.Item.Note != "Strong leader" {
		t.Fatalf("unexpected watchlist item: %+v", putResp.Item)
	}
	if !srv.isWatchlisted("ETHUSDT") {
		t.Fatalf("expected ETHUSDT to be watchlisted")
	}

	// GET /api/v1/screener (refresh=1 and cached).
	scrRefresh := doReq(t, h, http.MethodGet, "/api/v1/screener?refresh=1", "tok", nil)
	if scrRefresh.Code != http.StatusOK {
		t.Fatalf("GET /api/v1/screener?refresh=1 status=%d body=%s", scrRefresh.Code, scrRefresh.Body.String())
	}
	var scrResp ScreenerResponse
	if err := json.Unmarshal(scrRefresh.Body.Bytes(), &scrResp); err != nil {
		t.Fatalf("decode screener: %v", err)
	}
	if scrResp.Exchange == "" || scrResp.Options == nil || scrResp.Items == nil {
		t.Fatalf("unexpected screener response: %+v", scrResp)
	}

	scrCached := doReq(t, h, http.MethodGet, "/api/v1/screener?refresh=0", "tok", nil)
	if scrCached.Code != http.StatusOK {
		t.Fatalf("GET /api/v1/screener?refresh=0 status=%d", scrCached.Code)
	}

	// Delete watchlist item.
	if r := doReq(t, h, http.MethodDelete, "/api/v1/watchlist", "tok", nil); r.Code != http.StatusBadRequest {
		t.Fatalf("expected 400 for missing watchlist delete symbol, got %d", r.Code)
	}
	delWL := doReq(t, h, http.MethodDelete, "/api/v1/watchlist?symbol=ETHUSDT", "tok", nil)
	if delWL.Code != http.StatusOK {
		t.Fatalf("DELETE /api/v1/watchlist status=%d body=%s", delWL.Code, delWL.Body.String())
	}
	if srv.isWatchlisted("ETHUSDT") {
		t.Fatalf("expected ETHUSDT to be removed from watchlist")
	}
}

func TestHandleUpdateSettingsAndSystemWake(t *testing.T) {
	// Isolate secrets file writes to a temp HOME directory.
	t.Setenv("HOME", t.TempDir())
	t.Setenv("XDG_CONFIG_HOME", t.TempDir())

	store := newTestCacheStore(t)
	srv := NewServer(nil, store, "tok")
	defer srv.Close()
	h := srv.Handler()

	// Invalid JSON and invalid exchange / proxy / incomplete keys.
	if r := doReq(t, h, http.MethodPut, "/api/v1/settings", "tok", "{bad"); r.Code != http.StatusBadRequest {
		t.Fatalf("expected 400 for invalid settings JSON, got %d", r.Code)
	}
	badEx := "kraken"
	if r := doReq(t, h, http.MethodPut, "/api/v1/settings", "tok", UpdateSettingsRequest{
		MarketExchange: &badEx,
	}); r.Code != http.StatusBadRequest {
		t.Fatalf("expected 400 for invalid market exchange, got %d", r.Code)
	}
	if r := doReq(t, h, http.MethodPut, "/api/v1/settings", "tok", UpdateSettingsRequest{
		AccountExchange: &badEx,
	}); r.Code != http.StatusBadRequest {
		t.Fatalf("expected 400 for invalid account exchange, got %d", r.Code)
	}
	badProxy := "ftp://not-valid"
	if r := doReq(t, h, http.MethodPut, "/api/v1/settings", "tok", UpdateSettingsRequest{
		ProxyURL: &badProxy,
	}); r.Code != http.StatusBadRequest {
		t.Fatalf("expected 400 for invalid proxy url, got %d", r.Code)
	}
	onlyKey := "partial-key"
	if r := doReq(t, h, http.MethodPut, "/api/v1/settings", "tok", UpdateSettingsRequest{
		BybitReadonlyAPIKey: &onlyKey,
	}); r.Code != http.StatusBadRequest {
		t.Fatalf("expected 400 for incomplete bybit keys, got %d", r.Code)
	}
	if r := doReq(t, h, http.MethodPut, "/api/v1/settings", "tok", UpdateSettingsRequest{
		OKXReadonlyAPIKey: &onlyKey,
	}); r.Code != http.StatusBadRequest {
		t.Fatalf("expected 400 for incomplete okx keys, got %d", r.Code)
	}

	// Valid settings update.
	bankroll := 1200.0
	maxLoss := 24.0
	tz := "Asia/Shanghai"
	marketEx := "binance"
	accountEx := "bybit"
	bybitKey := "test-bybit-key"
	bybitSec := "test-bybit-secret"
	rec := doReq(t, h, http.MethodPut, "/api/v1/settings", "tok", UpdateSettingsRequest{
		TradingBankrollUSD:     &bankroll,
		MaxLossUSD:             &maxLoss,
		Timezone:               &tz,
		MarketExchange:         &marketEx,
		AccountExchange:        &accountEx,
		BybitReadonlyAPIKey:    &bybitKey,
		BybitReadonlyAPISecret: &bybitSec,
	})
	if rec.Code != http.StatusOK {
		t.Fatalf("PUT /api/v1/settings expected 200, got %d: %s", rec.Code, rec.Body.String())
	}
	if srv.activeExchange() != "binance" || srv.activeAccountExchange() != "bybit" {
		t.Fatalf("expected market=binance account=bybit, got %s/%s", srv.activeExchange(), srv.activeAccountExchange())
	}
	meta, err := store.GetAllAccountMeta(context.Background())
	if err != nil {
		t.Fatalf("GetAllAccountMeta: %v", err)
	}
	if meta["setting_market_exchange"] != "binance" || meta["setting_timezone"] != "Asia/Shanghai" {
		t.Fatalf("expected persisted settings in cache meta, got %+v", meta)
	}

	// Seed caches, then invoke POST /api/v1/system/wake.
	srv.klineMem.put("binance", "BTC/USDT:USDT", "15m", []types.Candle{
		{Timestamp: 1700000000, Open: 1, High: 2, Low: 0.5, Close: 1.5, Volume: 10},
	})
	wakeRec := doReq(t, h, http.MethodPost, "/api/v1/system/wake", "tok", nil)
	if wakeRec.Code != http.StatusOK {
		t.Fatalf("POST /api/v1/system/wake expected 200, got %d: %s", wakeRec.Code, wakeRec.Body.String())
	}
	var wakeResp map[string]bool
	if err := json.Unmarshal(wakeRec.Body.Bytes(), &wakeResp); err != nil || !wakeResp["ok"] {
		t.Fatalf("unexpected wake response: %s", wakeRec.Body.String())
	}
	if _, ok := srv.klineMem.get("binance", "BTC/USDT:USDT", "15m", 10); ok {
		t.Fatalf("expected system/wake to clear klineMem cache")
	}
}

func TestDeskAPIHelpersAndEdgeCases(t *testing.T) {
	store := newTestCacheStore(t)
	srv := NewServer(nil, store, "tok")
	defer srv.Close()
	ctx := context.Background()

	// 1. Trader source normalization & memory/cache helpers.
	for _, tc := range []struct {
		raw, want string
	}{
		{"all", "all"},
		{"", "all"},
		{"binance", "binance"},
		{"bn", "binance"},
		{"okx", "okx"},
		{"okex", "okx"},
		{"hyperliquid", "hyperliquid"},
		{"hl", "hyperliquid"},
		{"imported", "imported"},
		{"snapshot", "snapshot"},
		{"unknown", "all"},
	} {
		if got := normalizeTraderListSource(tc.raw); got != tc.want {
			t.Errorf("normalizeTraderListSource(%q) = %q, want %q", tc.raw, got, tc.want)
		}
	}
	for _, tc := range []struct {
		raw, want string
	}{
		{"binance", "binance"},
		{"okx", "okx"},
		{"hyperliquid", "hyperliquid"},
		{"imported", ""},
	} {
		if got := normalizePublicSource(tc.raw); got != tc.want {
			t.Errorf("normalizePublicSource(%q) = %q, want %q", tc.raw, got, tc.want)
		}
	}

	nowSec := time.Now().Unix()
	sampleResp := exchange.TraderRecordsResult{
		TraderID:   "binance:ext-1",
		Source:     "binance",
		ExternalID: "ext-1",
		Deliveries: []exchange.TraderDelivery{
			{ID: "d1", TraderID: "binance:ext-1", Symbol: "BTC/USDT:USDT", Side: "long", OpenTime: 1700000000, CloseTime: 1700003600, EntryPrice: 60000, ExitPrice: 61000, Leverage: 5},
		},
		Positions: []exchange.TraderLivePosition{
			{TraderID: "binance:ext-1", Symbol: "BTC/USDT:USDT", Side: "long", EntryPrice: 61000, MarkPrice: 61500, Leverage: 5},
		},
		FetchedAt: nowSec,
	}
	srv.putTraderRecMem("binance:ext-1", sampleResp)
	if got, _, ok := srv.getTraderRecMem("binance:ext-1"); !ok || got.TraderID != "binance:ext-1" {
		t.Fatalf("expected trader rec mem hit, got ok=%v resp=%+v", ok, got)
	}
	srv.persistTraderList(ctx, traderListCacheKey("binance"), "binance", exchange.TraderListResult{
		Traders:   []exchange.TraderProfile{{ID: "binance:ext-1", Source: "binance", ExternalID: "ext-1", Nickname: "TopTrader"}},
		Total:     1,
		Source:    "binance",
		FetchedAt: nowSec,
	})
	srv.persistTraderRecords(ctx, "binance:ext-1", "binance", "ext-1", sampleResp)
	// Clear mem cache to exercise SQLite fallback in loadCachedPublicRecords.
	srv.tradersMu.Lock()
	clear(srv.traderRecMem)
	srv.tradersMu.Unlock()
	if cached, _, ok, _ := srv.loadCachedPublicRecords(ctx, "binance:ext-1"); !ok || len(cached.Deliveries) != 1 {
		t.Fatalf("expected cached public records hit, got ok=%v len=%d", ok, len(cached.Deliveries))
	}

	// Hit handleTraderRecords with cached public trader records.
	rec := doReq(t, srv.Handler(), http.MethodGet, "/api/v1/traders/records?source=binance&id=ext-1&symbol=BTCUSDT&limit=5", "tok", nil)
	if rec.Code != http.StatusOK {
		t.Fatalf("GET /api/v1/traders/records cached public expected 200, got %d: %s", rec.Code, rec.Body.String())
	}

	// Exercise klineMemCache and histMemCache helpers.
	srv.klineMem.put("bybit", "BTC/USDT:USDT", "15m", []types.Candle{
		{Timestamp: 1700000000, Open: 60000, High: 60500, Low: 59900, Close: 60200, Volume: 10},
		{Timestamp: 1700000900, Open: 60200, High: 60600, Low: 60100, Close: 60400, Volume: 12},
	})
	if !srv.klineMem.upsertOne("bybit", "BTC/USDT:USDT", "15m", types.Candle{Timestamp: 1700000900, Close: 60450}) {
		t.Fatalf("expected upsertOne same-ts true")
	}
	if !srv.klineMem.upsertOne("bybit", "BTC/USDT:USDT", "15m", types.Candle{Timestamp: 1700001800, Close: 60500}) {
		t.Fatalf("expected upsertOne next-bar true")
	}
	if srv.klineMem.upsertOne("bybit", "BTC/USDT:USDT", "15m", types.Candle{Timestamp: 1700009900, Close: 61000}) {
		t.Fatalf("expected upsertOne gap-bar false")
	}
	if srv.klineMem.upsertOne("bybit", "BTC/USDT:USDT", "15m", types.Candle{Timestamp: 1699999100, Close: 59800}) {
		t.Fatalf("expected upsertOne older-bar false")
	}
	srv.histMem.put("bybit", "BTC/USDT:USDT", "15m", 10, 1700001800, []types.Candle{
		{Timestamp: 1700000000, Close: 60200},
		{Timestamp: 1700000900, Close: 60400},
	})
	if got, ok := srv.histMem.get("bybit", "BTC/USDT:USDT", "15m", 10, 1700001800); !ok || len(got) != 2 {
		t.Fatalf("expected histMem hit, got ok=%v len=%d", ok, len(got))
	}
	srv.histMem.clear()
	if _, ok := srv.histMem.get("bybit", "BTC/USDT:USDT", "15m", 10, 1700001800); ok {
		t.Fatalf("expected histMem miss after clear")
	}

	// Exercise wsHub kline ref-counting & restartKlines with fake cancelled subscriptions.
	srv.wsHub.mu.Lock()
	_, c1 := context.WithCancel(context.Background())
	srv.wsHub.klineSubs[klineSubKey{symbol: "BTC/USDT:USDT", tf: "15m"}] = &upstreamKlineSub{refs: 2, cancel: c1}
	srv.wsHub.releaseKlineLocked(klineSubKey{symbol: "BTC/USDT:USDT", tf: "15m"})
	if sub := srv.wsHub.klineSubs[klineSubKey{symbol: "BTC/USDT:USDT", tf: "15m"}]; sub == nil || sub.refs != 1 {
		srv.wsHub.mu.Unlock()
		t.Fatalf("expected refs decremented to 1, got %+v", sub)
	}
	srv.wsHub.releaseKlineLocked(klineSubKey{symbol: "BTC/USDT:USDT", tf: "15m"})
	if _, exists := srv.wsHub.klineSubs[klineSubKey{symbol: "BTC/USDT:USDT", tf: "15m"}]; exists {
		srv.wsHub.mu.Unlock()
		t.Fatalf("expected klineSub deleted when refs reach 0")
	}
	srv.wsHub.mu.Unlock()

	// Exercise handleMarketBars with historical before_ts from cache.
	_ = store.UpsertKlines(ctx, "BTC/USDT:USDT", "15m", "bybit", []types.Candle{
		{Timestamp: 1700000000, Open: 60000, High: 60500, Low: 59900, Close: 60200, Volume: 10},
		{Timestamp: 1700000900, Open: 60200, High: 60600, Low: 60100, Close: 60400, Volume: 12},
	})
	bybitRT := roundTripFunc(func(req *http.Request) (*http.Response, error) {
		var body string
		switch req.URL.Path {
		case "/v5/market/instruments-info":
			body = `{"retCode":0,"result":{"nextPageCursor":"","list":[{"symbol":"BTCUSDT","contractType":"LinearPerpetual","status":"Trading","quoteCoin":"USDT","settleCoin":"USDT","launchTime":"1600000000000"}]}}`
		case "/v5/market/kline":
			body = `{"retCode":0,"result":{"list":[["1700000000000","60000","60500","59900","60200","10","602000"]]}}`
		default:
			body = `{"retCode":0,"result":{"list":[]}}`
		}
		return &http.Response{
			StatusCode: http.StatusOK,
			Header:     http.Header{"Content-Type": []string{"application/json"}},
			Body:       io.NopCloser(strings.NewReader(body)),
		}, nil
	})
	defer exchange.SetBybitTestHooks(bybitRT, "")()
	histRec := doReq(t, srv.Handler(), http.MethodGet, "/api/v1/market/bars?symbol=BTC/USDT:USDT&tf=15m&before_ts=1700000900&limit=5&include_cycle=0", "tok", nil)
	if histRec.Code != http.StatusOK {
		t.Fatalf("historical market/bars expected 200, got %d: %s", histRec.Code, histRec.Body.String())
	}

	// 2. Market & server helpers.
	if roleForTimeframe("4h") != "context" || roleForTimeframe("15m") != "setup" || roleForTimeframe("5m") != "trigger" || roleForTimeframe("1m") != "trigger" {
		t.Fatalf("unexpected roleForTimeframe mapping")
	}
	if fb := histFallbackExchanges("bybit", "BTC/USDT:USDT"); len(fb) == 0 {
		t.Fatalf("expected fallback exchanges for bybit")
	}
	if fb := histFallbackExchanges("binance", "BTC/USDT:USDT"); len(fb) == 0 {
		t.Fatalf("expected fallback exchanges for binance")
	}
	if fb := histFallbackExchanges("okx", "BTC/USDT:USDT"); len(fb) == 0 {
		t.Fatalf("expected fallback exchanges for okx")
	}
	if srv.ohlcvFetcherFor("bybit") == nil || srv.ohlcvFetcherFor("binance") == nil || srv.ohlcvFetcherFor("okx") == nil {
		t.Fatalf("expected non-nil ohlcvFetcherFor all supported exchanges")
	}

	// reverseNoticesLimit with suppressed & active notices.
	notices := []types.Notice{
		{NoticeID: "n1", DeliveryStatus: types.NoticeStatusSent},
		{NoticeID: "n2", DeliveryStatus: types.NoticeStatusSuppressed},
		{NoticeID: "n3", DeliveryStatus: types.NoticeStatusSent},
		{NoticeID: "n4", DeliveryStatus: types.NoticeStatusSent},
	}
	rev := reverseNoticesLimit(notices, 2, nil)
	if len(rev) != 2 || rev[0].NoticeID != "n4" || rev[1].NoticeID != "n3" {
		t.Fatalf("unexpected reverseNoticesLimit output: %+v", rev)
	}

	// redactLinkedTradeAtCursor before entry, open at cursor, and closed at cursor.
	fills := []cache.TradeFill{
		{FillID: "f1", Side: "BUY", Qty: 1.0, Price: 64000, TimeMs: 1700001000 * 1000},
		{FillID: "f2", Side: "SELL", Qty: 1.0, Price: 65000, TimeMs: 1700002000 * 1000},
	}
	trd := &cache.SyncedTrade{
		ID:          "t1",
		Symbol:      "BTC/USDT:USDT",
		Direction:   "long",
		EntryTimeMs: 1700001000 * 1000,
		ExitTimeMs:  1700002000 * 1000,
		ExitPrice:   65000,
		RealizedPnL: 100,
		NetPnL:      98,
		Status:      "closed",
		Fills:       fills,
	}
	if got := redactLinkedTradeAtCursor(trd, fills[:0], 1700000500*1000, false); got != nil {
		t.Fatalf("expected nil before entry, got %+v", got)
	}
	if got := redactLinkedTradeAtCursor(trd, fills[:1], 1700001500*1000, true); got == nil || got.Status != "open" || got.ExitPrice != 0 || len(got.Fills) != 1 {
		t.Fatalf("expected redacted open trade at mid cursor, got %+v", got)
	}
	if got := redactLinkedTradeAtCursor(trd, fills, 1700002500*1000, true); got == nil || got.Status != "closed" || len(got.Fills) != 2 {
		t.Fatalf("expected full closed trade after exit, got %+v", got)
	}

	// 3. computeGateCompliance with annotations, overrides, and unplanned trades.
	rows := []evaluation.TicketRow{
		{
			Ticket:   types.DecisionTicket{ID: "tk-1", ExitReason: types.ExitReasonProtectiveStop, CreatedAt: 1700000000},
			Decision: types.DecisionAccepted,
			Outcome:  storage.CounterfactualOutcome{TicketID: "tk-1", ExitReason: types.ExitReasonProtectiveStop, TouchedPresetStop: true},
		},
		{
			Ticket:   types.DecisionTicket{ID: "tk-2", ExitReason: types.ExitReasonImpulseEarly, CreatedAt: 1700000000},
			Decision: types.DecisionAccepted,
			Outcome:  storage.CounterfactualOutcome{TicketID: "tk-2", ExitReason: types.ExitReasonImpulseEarly},
		},
	}
	annSrc := fakeAnnotationLister{
		items: []storage.GateAnnotation{
			{TicketID: "tk-1", Codes: []string{"GATE_SCALP_LT_5M", "GATE_COOLDOWN"}, Override: true},
			{TicketID: "tk-1", Codes: []string{"GATE_NO_STOP"}, Override: false},
		},
	}
	comp := computeGateCompliance(annSrc, rows, 1)
	if comp.TotalAnnotations != 2 || comp.Overrides != 1 || comp.UnplannedTradeCount != 1 || comp.RejectionsByCode["GATE_COOLDOWN"] != 1 {
		t.Fatalf("unexpected gate compliance report: %+v", comp)
	}

	// 4. restoreNonSecretSettings round-trip.
	_ = store.SetAccountMeta(ctx, "setting_bankroll_usd", "500")
	_ = store.SetAccountMeta(ctx, "setting_max_loss_usd", "10")
	_ = store.SetAccountMeta(ctx, "setting_timezone", "UTC")
	_ = store.SetAccountMeta(ctx, "setting_market_exchange", "okx")
	_ = store.SetAccountMeta(ctx, "setting_account_exchange", "binance")
	mEx, aEx := restoreNonSecretSettings(ctx, store, nil)
	if mEx != "okx" || aEx != "binance" {
		t.Fatalf("expected restored exchanges okx/binance, got %s/%s", mEx, aEx)
	}
}
