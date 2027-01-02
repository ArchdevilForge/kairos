package deskapi

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/ArchdevilForge/kairos/internal/cache"
	"github.com/ArchdevilForge/kairos/internal/engine"
	"github.com/ArchdevilForge/kairos/internal/exchange"
	"github.com/ArchdevilForge/kairos/internal/storage"
	"github.com/ArchdevilForge/kairos/internal/types"
	"github.com/coder/websocket"
)

type contractFakeAccountClient struct {
	hasKeys bool
}

func (f *contractFakeAccountClient) Exchange() string     { return "bybit" }
func (f *contractFakeAccountClient) HasKeys() bool        { return f.hasKeys }
func (f *contractFakeAccountClient) APIKeyMasked() string { return "test***key" }
func (f *contractFakeAccountClient) SetKeys(_, _ string)  { f.hasKeys = true }
func (f *contractFakeAccountClient) ReloadKeys()          {}

func (f *contractFakeAccountClient) SyncToCache(
	ctx context.Context,
	store *cache.Store,
	_ *storage.Journal,
	_ []string,
) (*exchange.AccountSyncOutcome, error) {
	_ = store.SetExchangeMeta(ctx, "bybit", "account_type", "UNIFIED")
	_ = store.SetExchangeMeta(ctx, "bybit", "margin_mode", "cross")
	_ = store.SetExchangeMeta(ctx, "bybit", "wallet_balance_usd", "1000.00")
	_ = store.SetExchangeMeta(ctx, "bybit", "total_equity_usd", "1025.50")
	_ = store.SetExchangeMeta(ctx, "bybit", "available_balance_usd", "850.00")
	_ = store.SetExchangeMeta(ctx, "bybit", "initial_margin_usd", "150.00")
	_ = store.SetExchangeMeta(ctx, "bybit", "unrealized_pnl_usd", "25.50")
	_ = store.SetExchangeMeta(ctx, "bybit", "last_sync_at", "1700003600")
	return &exchange.AccountSyncOutcome{
		SyncedTrades:  1,
		SyncedFills:   1,
		OpenPositions: 1,
	}, nil
}

func normalizeContractDynamicFields(v any) any {
	switch x := v.(type) {
	case map[string]any:
		out := make(map[string]any, len(x))
		for k, val := range x {
			switch k {
			case "ts":
				if _, isNum := val.(float64); isNum {
					out[k] = float64(1700003600)
					continue
				}
			case "created_at", "updated_at", "added_at", "fetched_at", "last_sync_at":
				if n, isNum := val.(float64); isNum && n > 1700003600 {
					out[k] = float64(1700003600)
					continue
				}
			case "synced_at_ms":
				if _, isNum := val.(float64); isNum {
					out[k] = float64(1700003600000)
					continue
				}
			case "id", "trader_id", "external_id":
				if s, isStr := val.(string); isStr && strings.HasPrefix(s, "imp-") {
					if idx := strings.LastIndex(s, "-"); idx > 4 && len(s) > 20 {
						out[k] = "imp-fixture01" + s[idx:]
					} else {
						out[k] = "imp-fixture01"
					}
					continue
				}
			case "in_live_window":
				out[k] = true
				continue
			case "api_key_masked":
				out[k] = "test***key"
				continue
			}
			out[k] = normalizeContractDynamicFields(val)
		}
		return out
	case []any:
		out := make([]any, len(x))
		for i, item := range x {
			out[i] = normalizeContractDynamicFields(item)
		}
		return out
	default:
		return v
	}
}

func decodeNormalizedJSON(t *testing.T, raw []byte) any {
	t.Helper()
	var v any
	if err := json.Unmarshal(raw, &v); err != nil {
		t.Fatalf("unmarshal contract json: %v\nraw=%s", err, string(raw))
	}
	return normalizeContractDynamicFields(v)
}

func writeOrCompareGolden(t *testing.T, path string, payload any) {
	t.Helper()
	got, err := json.MarshalIndent(payload, "", "  ")
	if err != nil {
		t.Fatalf("marshal golden %s: %v", path, err)
	}
	got = append(got, '\n')

	if os.Getenv("KAIROS_UPDATE_CONTRACTS") == "1" {
		if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
			t.Fatalf("mkdir %s: %v", filepath.Dir(path), err)
		}
		if err := os.WriteFile(path, got, 0o644); err != nil {
			t.Fatalf("write golden %s: %v", path, err)
		}
		return
	}

	want, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("read golden %s (run with KAIROS_UPDATE_CONTRACTS=1 to generate): %v", path, err)
	}
	if !bytes.Equal(got, want) {
		t.Fatalf("golden contract fixture mismatch in %s.\nRun `KAIROS_UPDATE_CONTRACTS=1 go test -run TestExportAndVerifyContractFixtures ./internal/deskapi` if intentional, then run `pnpm --dir desktop run verify:contracts`.\n--- got ---\n%s\n--- want ---\n%s", path, string(got), string(want))
	}
}

func TestExportAndVerifyContractFixtures(t *testing.T) {
	t.Setenv("HOME", t.TempDir())
	t.Setenv("XDG_CONFIG_HOME", t.TempDir())

	deribitSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case strings.Contains(r.URL.Path, "get_volatility_index_data"):
			baseMs := float64(1700003600000)
			_ = json.NewEncoder(w).Encode(map[string]any{
				"result": map[string]any{
					"data": [][]float64{
						{baseMs - 86400000, 50, 52, 48, 49},
						{baseMs, 49, 51, 47, 48},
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
				{"symbol":"BTCUSDT","lastPrice":"65000","price24hPcnt":"0.02","turnover24h":"5000000000","openInterestValue":"2000000000","fundingRate":"0.0001"},
				{"symbol":"ETHUSDT","lastPrice":"3500","price24hPcnt":"0.04","turnover24h":"2500000000","openInterestValue":"1000000000","fundingRate":"0.0001"}
			]}}`
		case "/v5/market/kline":
			rows := make([][]string, 0, 30)
			for i := 0; i < 30; i++ {
				ts := int64(1700003600000) - int64(i)*900*1000
				px := 64000.0 + float64(30-i)*25.0
				rows = append(rows, []string{
					strconv.FormatInt(ts, 10),
					strconv.FormatFloat(px, 'f', 2, 64),
					strconv.FormatFloat(px+120, 'f', 2, 64),
					strconv.FormatFloat(px-80, 'f', 2, 64),
					strconv.FormatFloat(px+50, 'f', 2, 64),
					"120", "7800000",
				})
			}
			b, _ := json.Marshal(map[string]any{
				"retCode": 0,
				"result":  map[string]any{"list": rows},
			})
			body = string(b)
		case "/v5/market/open-interest":
			body = `{"retCode":0,"result":{"list":[
				{"openInterest":"300000","timestamp":"1700003600000"},
				{"openInterest":"280000","timestamp":"1700000000000"},
				{"openInterest":"260000","timestamp":"1699989200000"}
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
	ctx := context.Background()

	// Seed deterministic trades, fills, open positions, and account meta.
	_ = store.ReplaceSyncedTradesForExchange(ctx, "bybit", []cache.SyncedTrade{
		{
			Exchange:     "bybit",
			ID:           "trd-contract-1",
			Symbol:       "BTC/USDT:USDT",
			Direction:    "long",
			PositionSide: "BOTH",
			MarginMode:   "cross",
			Leverage:     5,
			EntryPrice:   64000,
			ExitPrice:    65000,
			Qty:          0.1,
			EntryTimeMs:  1700000000000,
			ExitTimeMs:   1700003600000,
			RealizedPnL:  100,
			FeeUSD:       3.2,
			FundingUSD:   -0.5,
			NetPnL:       96.3,
			Margin:       1280,
			LiqPrice:     52000,
			Status:       "closed",
		},
	})
	_ = store.UpsertTradeFillsForExchange(ctx, "bybit", []cache.TradeFill{
		{
			Exchange:        "bybit",
			FillID:          "fill-contract-1",
			OrderID:         "ord-contract-1",
			Symbol:          "BTC/USDT:USDT",
			Side:            "BUY",
			PositionSide:    "BOTH",
			Price:           64000,
			Qty:             0.1,
			QuoteQty:        6400,
			Commission:      1.6,
			CommissionAsset: "USDT",
			RealizedPnL:     0,
			TimeMs:          1700000000000,
			TradeID:         "trd-contract-1",
		},
	})
	_ = store.ReplaceOpenPositionsForExchange(ctx, "bybit", []cache.OpenPosition{
		{
			Exchange:       "bybit",
			Symbol:         "ETH/USDT:USDT",
			PositionSide:   "BOTH",
			MarginMode:     "cross",
			Leverage:       5,
			Qty:            1.0,
			EntryPrice:     3450,
			MarkPrice:      3500,
			UnrealizedPnL:  50,
			LiqPrice:       2800,
			IsolatedWallet: 690,
			StopLoss:       3380,
			TakeProfit:     3650,
			PositionValue:  3500,
			BreakEvenPrice: 3452,
			CurRealisedPnL: 0,
			UpdatedAt:      1700003600,
		},
	})
	_ = store.SetExchangeMeta(ctx, "bybit", "account_type", "UNIFIED")
	_ = store.SetExchangeMeta(ctx, "bybit", "margin_mode", "cross")
	_ = store.SetExchangeMeta(ctx, "bybit", "wallet_balance_usd", "1000.00")
	_ = store.SetExchangeMeta(ctx, "bybit", "total_equity_usd", "1025.50")
	_ = store.SetExchangeMeta(ctx, "bybit", "available_balance_usd", "850.00")
	_ = store.SetExchangeMeta(ctx, "bybit", "initial_margin_usd", "150.00")
	_ = store.SetExchangeMeta(ctx, "bybit", "unrealized_pnl_usd", "25.50")
	_ = store.SetExchangeMeta(ctx, "bybit", "last_sync_at", "1700003600")

	srv := NewServer(nil, store, "contract-tok")
	defer srv.Close()
	srv.SetAccountClient("bybit", &contractFakeAccountClient{hasKeys: true})
	h := srv.Handler()

	httpFixtures := make(map[string]any)

	// 1. GET /api/v1/health
	healthRec := doReq(t, h, http.MethodGet, "/api/v1/health", "contract-tok", nil)
	if healthRec.Code != http.StatusOK {
		t.Fatalf("health status=%d", healthRec.Code)
	}
	httpFixtures["GET /api/v1/health"] = decodeNormalizedJSON(t, healthRec.Body.Bytes())

	// 2. GET /api/v1/bootstrap
	bootRec := doReq(t, h, http.MethodGet, "/api/v1/bootstrap", "contract-tok", nil)
	if bootRec.Code != http.StatusOK {
		t.Fatalf("bootstrap status=%d", bootRec.Code)
	}
	httpFixtures["GET /api/v1/bootstrap"] = decodeNormalizedJSON(t, bootRec.Body.Bytes())

	// 3. GET /api/v1/market/bars
	barsRec := doReq(t, h, http.MethodGet, "/api/v1/market/bars?symbol=BTC/USDT:USDT&tf=15m&limit=10&include_cycle=0", "contract-tok", nil)
	if barsRec.Code != http.StatusOK {
		t.Fatalf("market/bars status=%d body=%s", barsRec.Code, barsRec.Body.String())
	}
	httpFixtures["GET /api/v1/market/bars"] = decodeNormalizedJSON(t, barsRec.Body.Bytes())

	// 4. POST /api/v1/traders/import
	impRec := doReq(t, h, http.MethodPost, "/api/v1/traders/import", "contract-tok", map[string]any{
		"nickname":    "ContractTrader",
		"external_id": "imp-contract-ext",
		"deliveries": []map[string]any{
			{
				"symbol":       "BTCUSDT",
				"side":         "long",
				"open_time":    1700000000,
				"close_time":   1700003600,
				"entry_price":  64000,
				"exit_price":   65000,
				"leverage":     5,
				"size":         0.1,
				"realized_pnl": 100,
			},
		},
	})
	if impRec.Code != http.StatusCreated {
		t.Fatalf("traders/import status=%d body=%s", impRec.Code, impRec.Body.String())
	}
	var impDecoded struct {
		Trader struct {
			ID string `json:"id"`
		} `json:"trader"`
	}
	_ = json.Unmarshal(impRec.Body.Bytes(), &impDecoded)
	httpFixtures["POST /api/v1/traders/import"] = decodeNormalizedJSON(t, impRec.Body.Bytes())

	// 5. GET /api/v1/traders
	tradersRec := doReq(t, h, http.MethodGet, "/api/v1/traders?source=imported", "contract-tok", nil)
	if tradersRec.Code != http.StatusOK {
		t.Fatalf("traders status=%d", tradersRec.Code)
	}
	httpFixtures["GET /api/v1/traders"] = decodeNormalizedJSON(t, tradersRec.Body.Bytes())

	// 6. GET /api/v1/traders/records
	traderRecs := doReq(t, h, http.MethodGet, "/api/v1/traders/records?source=imported&id="+impDecoded.Trader.ID, "contract-tok", nil)
	if traderRecs.Code != http.StatusOK {
		t.Fatalf("traders/records status=%d", traderRecs.Code)
	}
	httpFixtures["GET /api/v1/traders/records"] = decodeNormalizedJSON(t, traderRecs.Body.Bytes())

	// 7. DELETE /api/v1/traders/import/{id}
	delTraderRec := doReq(t, h, http.MethodDelete, "/api/v1/traders/import/"+impDecoded.Trader.ID, "contract-tok", nil)
	if delTraderRec.Code != http.StatusOK {
		t.Fatalf("delete trader status=%d", delTraderRec.Code)
	}
	httpFixtures["DELETE /api/v1/traders/import/{id}"] = decodeNormalizedJSON(t, delTraderRec.Body.Bytes())

	// 8. POST /api/v1/drawings
	createDrawRec := doReq(t, h, http.MethodPost, "/api/v1/drawings", "contract-tok", CreateDrawingRequest{
		Symbol: "BTC/USDT:USDT",
		Kind:   "hline",
		Points: []cache.ChartDrawingPoint{{Time: 1700000000, Price: 65000}},
		Label:  "Key Level",
	})
	if createDrawRec.Code != http.StatusCreated {
		t.Fatalf("create drawing status=%d", createDrawRec.Code)
	}
	var createdDraw cache.ChartDrawing
	_ = json.Unmarshal(createDrawRec.Body.Bytes(), &createdDraw)
	httpFixtures["POST /api/v1/drawings"] = decodeNormalizedJSON(t, createDrawRec.Body.Bytes())

	// 9. GET /api/v1/drawings
	listDrawRec := doReq(t, h, http.MethodGet, "/api/v1/drawings?symbol=BTC/USDT:USDT", "contract-tok", nil)
	if listDrawRec.Code != http.StatusOK {
		t.Fatalf("list drawings status=%d", listDrawRec.Code)
	}
	httpFixtures["GET /api/v1/drawings"] = decodeNormalizedJSON(t, listDrawRec.Body.Bytes())

	// 10. PUT /api/v1/drawings/{id}
	updLabel := "Updated Level"
	updDrawRec := doReq(t, h, http.MethodPut, "/api/v1/drawings/"+strconv.FormatInt(createdDraw.ID, 10), "contract-tok", UpdateDrawingRequest{
		Points: []cache.ChartDrawingPoint{{Time: 1700000000, Price: 65200}},
		Label:  &updLabel,
	})
	if updDrawRec.Code != http.StatusOK {
		t.Fatalf("update drawing status=%d", updDrawRec.Code)
	}
	httpFixtures["PUT /api/v1/drawings/{id}"] = decodeNormalizedJSON(t, updDrawRec.Body.Bytes())

	// 11. GET /api/v1/replay/state
	replayRec := doReq(t, h, http.MethodGet, "/api/v1/replay/state?symbol=BTC/USDT:USDT&cursor_ts=1700003600&tfs=15m&limit=10", "contract-tok", nil)
	if replayRec.Code != http.StatusOK {
		t.Fatalf("replay/state status=%d body=%s", replayRec.Code, replayRec.Body.String())
	}
	httpFixtures["GET /api/v1/replay/state"] = decodeNormalizedJSON(t, replayRec.Body.Bytes())

	// 12. DELETE /api/v1/drawings/{id} (204 No Content)
	delDrawRec := doReq(t, h, http.MethodDelete, "/api/v1/drawings/"+strconv.FormatInt(createdDraw.ID, 10), "contract-tok", nil)
	if delDrawRec.Code != http.StatusNoContent {
		t.Fatalf("delete drawing status=%d", delDrawRec.Code)
	}
	httpFixtures["DELETE /api/v1/drawings/{id}"] = map[string]any{"status": delDrawRec.Code}

	// 13. DELETE /api/v1/drawings (204 No Content)
	delAllDrawRec := doReq(t, h, http.MethodDelete, "/api/v1/drawings?symbol=BTC/USDT:USDT", "contract-tok", nil)
	if delAllDrawRec.Code != http.StatusNoContent {
		t.Fatalf("delete drawings for symbol status=%d", delAllDrawRec.Code)
	}
	httpFixtures["DELETE /api/v1/drawings"] = map[string]any{"status": delAllDrawRec.Code}

	// 14. PUT /api/v1/watchlist
	putWLRec := doReq(t, h, http.MethodPut, "/api/v1/watchlist", "contract-tok", UpsertWatchlistRequest{
		Symbol: "ETH/USDT:USDT",
		Tier:   1,
		Note:   "Leader watch",
	})
	if putWLRec.Code != http.StatusOK {
		t.Fatalf("put watchlist status=%d", putWLRec.Code)
	}
	httpFixtures["PUT /api/v1/watchlist"] = decodeNormalizedJSON(t, putWLRec.Body.Bytes())

	// 15. GET /api/v1/watchlist
	listWLRec := doReq(t, h, http.MethodGet, "/api/v1/watchlist", "contract-tok", nil)
	if listWLRec.Code != http.StatusOK {
		t.Fatalf("list watchlist status=%d", listWLRec.Code)
	}
	httpFixtures["GET /api/v1/watchlist"] = decodeNormalizedJSON(t, listWLRec.Body.Bytes())

	// 16. GET /api/v1/screener
	screenerRec := doReq(t, h, http.MethodGet, "/api/v1/screener?refresh=1", "contract-tok", nil)
	if screenerRec.Code != http.StatusOK {
		t.Fatalf("screener status=%d body=%s", screenerRec.Code, screenerRec.Body.String())
	}
	httpFixtures["GET /api/v1/screener"] = decodeNormalizedJSON(t, screenerRec.Body.Bytes())

	// 17. DELETE /api/v1/watchlist
	delWLRec := doReq(t, h, http.MethodDelete, "/api/v1/watchlist?symbol=ETH/USDT:USDT", "contract-tok", nil)
	if delWLRec.Code != http.StatusOK {
		t.Fatalf("delete watchlist status=%d", delWLRec.Code)
	}
	httpFixtures["DELETE /api/v1/watchlist"] = decodeNormalizedJSON(t, delWLRec.Body.Bytes())

	// 18. POST /api/v1/account/sync
	syncRec := doReq(t, h, http.MethodPost, "/api/v1/account/sync", "contract-tok", nil)
	if syncRec.Code != http.StatusOK {
		t.Fatalf("account/sync status=%d body=%s", syncRec.Code, syncRec.Body.String())
	}
	httpFixtures["POST /api/v1/account/sync"] = decodeNormalizedJSON(t, syncRec.Body.Bytes())

	// 19. GET /api/v1/stats
	statsRec := doReq(t, h, http.MethodGet, "/api/v1/stats", "contract-tok", nil)
	if statsRec.Code != http.StatusOK {
		t.Fatalf("stats status=%d", statsRec.Code)
	}
	httpFixtures["GET /api/v1/stats"] = decodeNormalizedJSON(t, statsRec.Body.Bytes())

	// 20. PUT /api/v1/settings
	tz := "Asia/Shanghai"
	settingsRec := doReq(t, h, http.MethodPut, "/api/v1/settings", "contract-tok", UpdateSettingsRequest{
		Timezone: &tz,
	})
	if settingsRec.Code != http.StatusOK {
		t.Fatalf("settings status=%d", settingsRec.Code)
	}
	httpFixtures["PUT /api/v1/settings"] = decodeNormalizedJSON(t, settingsRec.Body.Bytes())

	// 21. POST /api/v1/system/wake
	wakeRec := doReq(t, h, http.MethodPost, "/api/v1/system/wake", "contract-tok", nil)
	if wakeRec.Code != http.StatusOK {
		t.Fatalf("system/wake status=%d", wakeRec.Code)
	}
	httpFixtures["POST /api/v1/system/wake"] = decodeNormalizedJSON(t, wakeRec.Body.Bytes())

	// 22. GET /api/v1/ws — capture canonical frames for every emitted WS event type.
	ts := httptest.NewServer(h)
	defer ts.Close()
	wsCtx, wsCancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer wsCancel()
	wsURL := "ws" + strings.TrimPrefix(ts.URL, "http") + "/api/v1/ws"
	conn, _, err := websocket.Dial(wsCtx, wsURL, &websocket.DialOptions{
		HTTPHeader: http.Header{"Authorization": []string{"Bearer contract-tok"}},
	})
	if err != nil {
		t.Fatalf("ws dial: %v", err)
	}
	defer func() { _ = conn.Close(websocket.StatusNormalClosure, "") }()

	wsFixtures := make(map[string]any)
	_ = conn.Write(wsCtx, websocket.MessageText, []byte("{bad-json"))
	wsFixtures["error"] = normalizeContractDynamicFields(readWSFrame(t, wsCtx, conn))

	_ = conn.Write(wsCtx, websocket.MessageText, []byte(`{"type":"subscribe","subs":[{"symbol":"BTCUSDT","tfs":[]}]}`))
	wsFixtures["subscribed"] = normalizeContractDynamicFields(readWSFrame(t, wsCtx, conn))

	srv.wsHub.mu.Lock()
	for c := range srv.wsHub.clients {
		c.subMu.Lock()
		c.subKlines[klineSubKey{symbol: "BTC/USDT:USDT", tf: "15m"}] = true
		c.subMu.Unlock()
	}
	srv.wsHub.mu.Unlock()

	obs := srv.Observer()
	px := 65000.0
	chg := 2.0
	vol := 5e9
	oi := 2e9
	fr := 0.0001
	obs.OnTicker("bybit", types.Ticker{
		Symbol:       "BTC/USDT:USDT",
		LastPrice:    &px,
		ChangePct:    &chg,
		QuoteVolume:  &vol,
		OpenInterest: &oi,
		FundingRate:  &fr,
	})
	obs.OnPulse(engine.MarketPulseView{
		State:        types.MarketStateImpulseUp,
		UpdatedAt:    1700003600,
		SeasonRegime: types.SeasonRegimeSummer,
		Snapshot: types.MarketSnapshot{
			Timestamp:        1700003600,
			UniverseSize:     50,
			EligibleSymbols:  48,
			ValidSymbols:     48,
			ValidSymbols300s: 48,
			ValidZSymbols:    48,
			ZUsable:          true,
			FreshRatio:       1.0,
			MedianReturn60s:  0.45,
			MedianReturn180s: 0.72,
			MedianReturn300s: 0.95,
			MedianZ60s:       2.1,
			UpBreadth60s:     0.75,
			DownBreadth60s:   0.15,
			Advancers:        36,
			Decliners:        7,
			Neutral:          5,
			Leaders:          []types.SymbolMove{{Symbol: "ETH/USDT:USDT", ReturnPct: 1.5, RelativePct: 1.05, ZScore: 2.8}},
			Laggards:         []types.SymbolMove{{Symbol: "SOL/USDT:USDT", ReturnPct: -0.4, RelativePct: -0.85, ZScore: -1.2}},
			DataOK:           true,
		},
	})
	obs.OnAnomaly(types.AnomalyEvent{
		Symbol:    "BTC/USDT:USDT",
		EventType: "volume_surge",
		Severity:  types.SeverityHigh,
		Data:      map[string]any{"volume_ratio": 3.5},
		Timestamp: 1700003600,
		Exchange:  "bybit",
		EventID:   "evt-contract-1",
	})
	obs.OnNotice(types.Notice{
		SchemaVersion:  "kairos.notice.v1",
		NoticeID:       "not-contract-1",
		CreatedAt:      time.Unix(1700003600, 0).UTC(),
		Symbol:         "BTC/USDT:USDT",
		Exchange:       "bybit",
		DeliveryStatus: types.NoticeStatusSent,
		TriggerFacts:   types.NoticeTriggerFacts{EventType: "volume_surge", FactSummary: "3.5x volume"},
		Env:            types.NoticeEnvTags{BoxState: types.NoticeBoxOutside},
		Disclaimer:     "read-only alert",
	})
	srv.wsHub.broadcastBarsUpdated("BTC/USDT:USDT", "15m", []Bar{
		{Time: 1700003600, Open: 64800, High: 65100, Low: 64750, Close: 65000, Volume: 120, QuoteVol: 7800000},
	})
	srv.wsHub.onUpstreamKline("bybit", "BTC/USDT:USDT", "15m", types.Candle{
		Timestamp: 1700003600, Open: 64800, High: 65100, Low: 64750, Close: 65000, Volume: 120, QuoteVol: 7800000,
	}, true)
	srv.wsHub.broadcastAccountUpdated(
		AccountStatusView{Exchange: "bybit", Configured: true, APIKeyMasked: "test***key", WalletBalanceUSD: 1000, LastSyncAt: 1700003600},
		[]cache.OpenPosition{{Exchange: "bybit", Symbol: "ETH/USDT:USDT", PositionSide: "BOTH", MarginMode: "cross", Leverage: 5, Qty: 1.0, EntryPrice: 3450, MarkPrice: 3500, UnrealizedPnL: 50, UpdatedAt: 1700003600}},
		1, 1,
	)
	srv.wsHub.broadcastCatalogUpdated(
		[]string{"BTC/USDT:USDT", "ETH/USDT:USDT"},
		[]exchange.TradableInstrument{{Symbol: "BTC/USDT:USDT"}, {Symbol: "ETH/USDT:USDT"}},
	)

	wantWSTypes := []string{"ticker", "pulse", "anomaly", "notice", "bars_updated", "kline", "account_updated", "catalog_updated"}
	deadline := time.Now().Add(4 * time.Second)
	for len(wsFixtures) < len(wantWSTypes)+2 && time.Now().Before(deadline) {
		frame := readWSFrame(t, wsCtx, conn)
		if tp, ok := frame["type"].(string); ok {
			wsFixtures[tp] = normalizeContractDynamicFields(frame)
		}
	}
	for _, wt := range wantWSTypes {
		if _, ok := wsFixtures[wt]; !ok {
			t.Fatalf("missing ws contract fixture for %q", wt)
		}
	}

	// KAIROSD_DESK_READY handshake payload contract (matches cmd/kairosd/main.go:178-182).
	deskReady := map[string]string{
		"url":    "http://127.0.0.1:41234",
		"ws_url": "ws://127.0.0.1:41234/api/v1/ws",
		"token":  "0123456789abcdef0123456789abcdef",
	}

	contractsDir := filepath.Join("testdata", "contracts")
	writeOrCompareGolden(t, filepath.Join(contractsDir, "http_contracts.json"), httpFixtures)
	writeOrCompareGolden(t, filepath.Join(contractsDir, "ws_contracts.json"), wsFixtures)
	writeOrCompareGolden(t, filepath.Join(contractsDir, "desk_ready.json"), deskReady)
}
