package exchange

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/ArchdevilForge/kairos/internal/cache"
)

func trackConcurrency(inFlight, peak *atomic.Int32) func() {
	cur := inFlight.Add(1)
	for {
		prev := peak.Load()
		if cur <= prev || peak.CompareAndSwap(prev, cur) {
			break
		}
	}
	return func() {
		inFlight.Add(-1)
	}
}

func TestBybitConcurrentChunks_BoundedAndDeterministic(t *testing.T) {
	nowMs := time.Now().UnixMilli()
	startMs := nowMs - int64(bybitLookbackDays)*24*3600*1000
	chunks := splitTimeChunks(startMs, nowMs, bybitMaxWindowMs)
	if len(chunks) < 13 {
		t.Fatalf("expected >=13 chunks for 90d window, got %d", len(chunks))
	}

	chunkIndexByStart := make(map[string]int, len(chunks))
	for i, ch := range chunks {
		chunkIndexByStart[strconv.FormatInt(ch.start, 10)] = i
	}

	var execInFlight, execPeak atomic.Int32
	var closedInFlight, closedPeak atomic.Int32
	var txInFlight, txPeak atomic.Int32

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		q := r.URL.Query()
		idx, ok := chunkIndexByStart[q.Get("startTime")]
		if !ok {
			http.Error(w, "unknown chunk startTime", http.StatusBadRequest)
			return
		}
		cursor := q.Get("cursor")

		switch r.URL.Path {
		case "/v5/execution/list":
			done := trackConcurrency(&execInFlight, &execPeak)
			defer done()
			time.Sleep(15 * time.Millisecond)

			if cursor == "" {
				// Page 1 returns a chunk-specific fill and a cross-chunk duplicate ID.
				nextCursor := ""
				if idx%3 == 0 {
					nextCursor = fmt.Sprintf("cur-%d-p2", idx)
				}
				_ = json.NewEncoder(w).Encode(map[string]any{
					"retCode": 0,
					"result": map[string]any{
						"nextPageCursor": nextCursor,
						"list": []map[string]any{
							{
								"execId":      fmt.Sprintf("exec-%02d-p1", idx),
								"orderId":     fmt.Sprintf("ord-%02d", idx),
								"symbol":      "BTCUSDT",
								"side":        "Buy",
								"execPrice":   "60000",
								"execQty":     "0.01",
								"execFee":     "0.01",
								"feeCurrency": "USDT",
								"execType":    "Trade",
								"execTime":    strconv.FormatInt(chunks[idx].start+1000, 10),
							},
							{
								"execId":      "exec-shared-dup",
								"orderId":     fmt.Sprintf("ord-dup-%02d", idx),
								"symbol":      "BTCUSDT",
								"side":        "Buy",
								"execPrice":   strconv.Itoa(50000 + idx),
								"execQty":     "0.01",
								"execFee":     "0.01",
								"feeCurrency": "USDT",
								"execType":    "Trade",
								"execTime":    strconv.FormatInt(chunks[idx].start+2000, 10),
							},
						},
					},
				})
				return
			}
			_ = json.NewEncoder(w).Encode(map[string]any{
				"retCode": 0,
				"result": map[string]any{
					"nextPageCursor": "",
					"list": []map[string]any{
						{
							"execId":      fmt.Sprintf("exec-%02d-p2", idx),
							"orderId":     fmt.Sprintf("ord-%02d-p2", idx),
							"symbol":      "BTCUSDT",
							"side":        "Sell",
							"execPrice":   "60100",
							"execQty":     "0.01",
							"execFee":     "0.01",
							"feeCurrency": "USDT",
							"execType":    "Trade",
							"execTime":    strconv.FormatInt(chunks[idx].start+3000, 10),
						},
					},
				},
			})

		case "/v5/position/closed-pnl":
			done := trackConcurrency(&closedInFlight, &closedPeak)
			defer done()
			time.Sleep(15 * time.Millisecond)

			_ = json.NewEncoder(w).Encode(map[string]any{
				"retCode": 0,
				"result": map[string]any{
					"nextPageCursor": "",
					"list": []map[string]any{
						{
							"symbol":      "BTCUSDT",
							"orderId":     fmt.Sprintf("closed-%02d", idx),
							"leverage":    "5",
							"closedPnl":   "12.5",
							"updatedTime": strconv.FormatInt(chunks[idx].start+1000, 10),
						},
					},
				},
			})

		case "/v5/account/transaction-log":
			done := trackConcurrency(&txInFlight, &txPeak)
			defer done()
			time.Sleep(15 * time.Millisecond)

			_ = json.NewEncoder(w).Encode(map[string]any{
				"retCode": 0,
				"result": map[string]any{
					"nextPageCursor": "",
					"list": []map[string]any{
						{
							"id":              fmt.Sprintf("tx-%02d", idx),
							"symbol":          "BTCUSDT",
							"type":            "SETTLEMENT",
							"funding":         "-0.25",
							"currency":        "USDT",
							"transactionTime": strconv.FormatInt(chunks[idx].start+1000, 10),
						},
						{
							"id":              "tx-shared-dup",
							"symbol":          "BTCUSDT",
							"type":            "SETTLEMENT",
							"funding":         fmt.Sprintf("-0.%02d", idx+1),
							"currency":        "USDT",
							"transactionTime": strconv.FormatInt(chunks[idx].start+2000, 10),
						},
					},
				},
			})

		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()

	cli := &BybitAccountClient{
		apiKey:    "k",
		apiSecret: "s",
		baseURL:   srv.URL,
		httpCli:   srv.Client(),
	}
	ctx := context.Background()

	execs, err := cli.getRawExecutions(ctx, startMs, nowMs, "")
	if err != nil {
		t.Fatalf("getRawExecutions: %v", err)
	}
	if p := execPeak.Load(); p <= 1 || p > bybitChunkWorkers {
		t.Fatalf("exec peak concurrency = %d, want in [2, %d]", p, bybitChunkWorkers)
	}
	// Expect 1 per chunk + 1 extra page for idx%3==0 + 1 deduplicated shared row.
	wantExecs := len(chunks) + (len(chunks)+2)/3 + 1
	if len(execs) != wantExecs {
		t.Fatalf("len(execs) = %d, want %d", len(execs), wantExecs)
	}
	// First chunk's shared duplicate must win deterministically (execPrice="50000").
	if execs[0].ExecID != "exec-00-p1" || execs[1].ExecID != "exec-shared-dup" || execs[1].ExecPrice != "50000" {
		t.Fatalf("non-deterministic execution ordering/dedup: first two = %+v, %+v", execs[0], execs[1])
	}

	closed, err := cli.GetClosedPnL(ctx, startMs, nowMs)
	if err != nil {
		t.Fatalf("GetClosedPnL: %v", err)
	}
	if p := closedPeak.Load(); p <= 1 || p > bybitChunkWorkers {
		t.Fatalf("closed-pnl peak concurrency = %d, want in [2, %d]", p, bybitChunkWorkers)
	}
	if len(closed) != len(chunks) {
		t.Fatalf("len(closed) = %d, want %d", len(closed), len(chunks))
	}
	for i, row := range closed {
		wantOrder := fmt.Sprintf("closed-%02d", i)
		if row.OrderID != wantOrder {
			t.Fatalf("closed[%d].OrderID = %q, want %q", i, row.OrderID, wantOrder)
		}
	}

	incomes, err := cli.getFundingFromTransactionLog(ctx, startMs, nowMs)
	if err != nil {
		t.Fatalf("getFundingFromTransactionLog: %v", err)
	}
	if p := txPeak.Load(); p <= 1 || p > bybitChunkWorkers {
		t.Fatalf("txlog peak concurrency = %d, want in [2, %d]", p, bybitChunkWorkers)
	}
	if len(incomes) != len(chunks)+1 {
		t.Fatalf("len(incomes) = %d, want %d", len(incomes), len(chunks)+1)
	}
	if incomes[0].TranID != "bybit:tx-00" || incomes[1].TranID != "bybit:tx-shared-dup" || incomes[1].Income != -0.01 {
		t.Fatalf("non-deterministic funding ordering/dedup: first two = %+v, %+v", incomes[0], incomes[1])
	}
}

func TestBybitConcurrentChunks_CancelsSiblingsOnFatalError(t *testing.T) {
	nowMs := time.Now().UnixMilli()
	startMs := nowMs - int64(bybitLookbackDays)*24*3600*1000
	chunks := splitTimeChunks(startMs, nowMs, bybitMaxWindowMs)

	var canceledSiblings atomic.Int32
	var calls atomic.Int32

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		n := calls.Add(1)
		if n == 1 {
			_ = json.NewEncoder(w).Encode(map[string]any{
				"retCode": 10003,
				"retMsg":  "invalid api key",
			})
			return
		}
		select {
		case <-r.Context().Done():
			canceledSiblings.Add(1)
		case <-time.After(3 * time.Second):
		}
	}))
	defer srv.Close()

	cli := &BybitAccountClient{
		apiKey:    "k",
		apiSecret: "s",
		baseURL:   srv.URL,
		httpCli:   srv.Client(),
	}

	start := time.Now()
	_, err := cli.GetClosedPnL(context.Background(), startMs, nowMs)
	elapsed := time.Since(start)

	if !isBybitErrCode(err, 10003) {
		t.Fatalf("expected retCode=10003 error, got %v", err)
	}
	if elapsed > time.Second {
		t.Fatalf("expected prompt sibling cancellation (<1s), took %v", elapsed)
	}
	if calls.Load() >= int32(len(chunks)) {
		t.Fatalf("expected remaining chunks to be skipped after fatal error, got %d calls for %d chunks", calls.Load(), len(chunks))
	}
}

func TestBybitSyncToCache_AccountModeRoutingAndClassicFallback(t *testing.T) {
	// Part 1: UTA account runs the 5 fetch streams concurrently and cleanly falls back
	// to Classic execution/list?execType=Funding when /v5/account/transaction-log returns 10001.
	var walletEntered, posEntered atomic.Bool
	bothEntered := make(chan struct{})
	var closeOnce sync.Once
	signalIfBoth := func() {
		if walletEntered.Load() && posEntered.Load() {
			closeOnce.Do(func() { close(bothEntered) })
		}
	}
	var sawTxLog10001, sawFundingFallback atomic.Bool

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch r.URL.Path {
		case "/v5/account/info":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"retCode": 0,
				"result":  map[string]any{"unifiedMarginStatus": 4, "marginMode": "REGULAR_MARGIN"},
			})
		case "/v5/account/wallet-balance":
			walletEntered.Store(true)
			signalIfBoth()
			select {
			case <-bothEntered:
			case <-time.After(2 * time.Second):
			}
			_ = json.NewEncoder(w).Encode(map[string]any{
				"retCode": 0,
				"result": map[string]any{
					"list": []map[string]any{{"accountType": "UNIFIED", "totalWalletBalance": "100"}},
				},
			})
		case "/v5/position/list":
			posEntered.Store(true)
			signalIfBoth()
			_ = json.NewEncoder(w).Encode(map[string]any{
				"retCode": 0,
				"result":  map[string]any{"nextPageCursor": "", "list": []any{}},
			})
		case "/v5/account/transaction-log":
			sawTxLog10001.Store(true)
			_ = json.NewEncoder(w).Encode(map[string]any{
				"retCode": 10001,
				"retMsg":  "accountType UNIFIED not supported",
			})
		case "/v5/execution/list":
			if r.URL.Query().Get("execType") == "Funding" {
				sawFundingFallback.Store(true)
			}
			_ = json.NewEncoder(w).Encode(map[string]any{
				"retCode": 0,
				"result":  map[string]any{"nextPageCursor": "", "list": []any{}},
			})
		case "/v5/position/closed-pnl":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"retCode": 0,
				"result":  map[string]any{"nextPageCursor": "", "list": []any{}},
			})
		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()

	store, err := cache.Open(filepath.Join(t.TempDir(), "uta_concurrent.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = store.Close() }()

	cli := &BybitAccountClient{
		apiKey:    "k",
		apiSecret: "s",
		baseURL:   srv.URL,
		httpCli:   srv.Client(),
	}
	if _, err := cli.SyncToCache(context.Background(), store, nil, nil); err != nil {
		t.Fatalf("SyncToCache failed: %v", err)
	}
	select {
	case <-bothEntered:
	default:
		t.Fatal("expected wallet-balance and position/list to run concurrently inside sync.WaitGroup")
	}
	if !sawTxLog10001.Load() || !sawFundingFallback.Load() {
		t.Fatalf("expected UTA transaction-log 10001 fallback to execution/list?execType=Funding, got txLog=%v fallback=%v", sawTxLog10001.Load(), sawFundingFallback.Load())
	}

	// Part 2: Classic account (even with empty uncached store) routes directly to CONTRACT
	// wallet and execution/list?execType=Funding without probing UNIFIED endpoints.
	var sawUnifiedWallet, sawTxLog, sawContractWallet, sawFundingExec atomic.Bool
	classicSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch r.URL.Path {
		case "/v5/account/info":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"retCode": 0,
				"result":  map[string]any{"unifiedMarginStatus": 1, "marginMode": ""},
			})
		case "/v5/account/wallet-balance":
			if r.URL.Query().Get("accountType") == "UNIFIED" {
				sawUnifiedWallet.Store(true)
			}
			if r.URL.Query().Get("accountType") == "CONTRACT" {
				sawContractWallet.Store(true)
			}
			_ = json.NewEncoder(w).Encode(map[string]any{
				"retCode": 0,
				"result": map[string]any{
					"list": []map[string]any{{"accountType": "CONTRACT", "coin": []map[string]any{{"coin": "USDT", "walletBalance": "250"}}}},
				},
			})
		case "/v5/account/transaction-log":
			sawTxLog.Store(true)
			http.NotFound(w, r)
		case "/v5/execution/list":
			if r.URL.Query().Get("execType") == "Funding" {
				sawFundingExec.Store(true)
			}
			_ = json.NewEncoder(w).Encode(map[string]any{
				"retCode": 0,
				"result":  map[string]any{"nextPageCursor": "", "list": []any{}},
			})
		case "/v5/position/list", "/v5/position/closed-pnl":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"retCode": 0,
				"result":  map[string]any{"nextPageCursor": "", "list": []any{}},
			})
		default:
			http.NotFound(w, r)
		}
	}))
	defer classicSrv.Close()

	classicStore, err := cache.Open(filepath.Join(t.TempDir(), "classic_uncached.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = classicStore.Close() }()

	classicCli := &BybitAccountClient{
		apiKey:    "k",
		apiSecret: "s",
		baseURL:   classicSrv.URL,
		httpCli:   classicSrv.Client(),
	}
	if _, err := classicCli.SyncToCache(context.Background(), classicStore, nil, nil); err != nil {
		t.Fatalf("Classic SyncToCache failed: %v", err)
	}
	if sawUnifiedWallet.Load() || sawTxLog.Load() {
		t.Fatalf("expected Classic account to skip UNIFIED probes directly, got unifiedWallet=%v txLog=%v", sawUnifiedWallet.Load(), sawTxLog.Load())
	}
	if !sawContractWallet.Load() || !sawFundingExec.Load() {
		t.Fatalf("expected CONTRACT wallet and Funding execution-list calls, got contractWallet=%v fundingExec=%v", sawContractWallet.Load(), sawFundingExec.Load())
	}
}

func TestBybitSyncToCache_MissingSymsBoundedWorkerPool(t *testing.T) {
	nowMs := time.Now().UnixMilli()
	symbols := []string{
		"BTCUSDT", "ETHUSDT", "SOLUSDT", "XRPUSDT", "DOGEUSDT",
		"AVAXUSDT", "LINKUSDT", "ADAUSDT", "DOTUSDT", "SUIUSDT",
	}

	var posInFlight, posPeak, symCalls atomic.Int32

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch r.URL.Path {
		case "/v5/account/info":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"retCode": 0,
				"result":  map[string]any{"unifiedMarginStatus": 4, "marginMode": "REGULAR_MARGIN"},
			})
		case "/v5/account/wallet-balance":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"retCode": 0,
				"result":  map[string]any{"list": []map[string]any{{"accountType": "UNIFIED", "totalWalletBalance": "1000"}}},
			})
		case "/v5/position/list":
			sym := r.URL.Query().Get("symbol")
			if sym == "" {
				// No open positions in initial settleCoin=USDT query -> all 10 symbols are missingSyms.
				_ = json.NewEncoder(w).Encode(map[string]any{
					"retCode": 0,
					"result":  map[string]any{"nextPageCursor": "", "list": []any{}},
				})
				return
			}
			done := trackConcurrency(&posInFlight, &posPeak)
			defer done()
			symCalls.Add(1)
			time.Sleep(20 * time.Millisecond)

			posIdx := 0
			if strings.HasPrefix(sym, "B") || strings.HasPrefix(sym, "E") {
				posIdx = 1 // Hedge mode for BTCUSDT & ETHUSDT
			}
			_ = json.NewEncoder(w).Encode(map[string]any{
				"retCode": 0,
				"result": map[string]any{
					"nextPageCursor": "",
					"list": []map[string]any{
						{"symbol": sym, "size": "0", "positionIdx": posIdx, "leverage": "5"},
					},
				},
			})
		case "/v5/execution/list":
			endMs, _ := strconv.ParseInt(r.URL.Query().Get("endTime"), 10, 64)
			if endMs < nowMs-1000 {
				_ = json.NewEncoder(w).Encode(map[string]any{
					"retCode": 0,
					"result":  map[string]any{"nextPageCursor": "", "list": []any{}},
				})
				return
			}
			list := make([]map[string]any, 0, len(symbols))
			for i, sym := range symbols {
				list = append(list, map[string]any{
					"execId":      fmt.Sprintf("e-%s", sym),
					"orderId":     fmt.Sprintf("o-%s", sym),
					"symbol":      sym,
					"side":        "Buy",
					"execPrice":   "100",
					"execQty":     "1",
					"execFee":     "0.05",
					"feeCurrency": "USDT",
					"execType":    "Trade",
					"execTime":    strconv.FormatInt(nowMs-int64(i+1)*1000, 10),
				})
			}
			_ = json.NewEncoder(w).Encode(map[string]any{
				"retCode": 0,
				"result":  map[string]any{"nextPageCursor": "", "list": list},
			})
		case "/v5/position/closed-pnl", "/v5/account/transaction-log":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"retCode": 0,
				"result":  map[string]any{"nextPageCursor": "", "list": []any{}},
			})
		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()

	store, err := cache.Open(filepath.Join(t.TempDir(), "missing_syms.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = store.Close() }()

	cli := &BybitAccountClient{
		apiKey:    "k",
		apiSecret: "s",
		baseURL:   srv.URL,
		httpCli:   srv.Client(),
	}
	ctx := context.Background()
	if _, err := cli.SyncToCache(ctx, store, nil, nil); err != nil {
		t.Fatalf("SyncToCache failed: %v", err)
	}

	if symCalls.Load() != int32(len(symbols)) {
		t.Fatalf("expected %d missingSym position calls, got %d", len(symbols), symCalls.Load())
	}
	if p := posPeak.Load(); p <= 1 || p > bybitMissingSymWorkers {
		t.Fatalf("missingSyms peak concurrency = %d, want in [2, %d]", p, bybitMissingSymWorkers)
	}

	fills, err := store.ListTradeFillsForExchange(ctx, "bybit", "", 0)
	if err != nil || len(fills) != len(symbols) {
		t.Fatalf("expected %d fills, got %d err=%v", len(symbols), len(fills), err)
	}
	posSideBySym := make(map[string]string, len(fills))
	for _, f := range fills {
		posSideBySym[f.Symbol] = f.PositionSide
	}
	if posSideBySym["BTC/USDT:USDT"] != "LONG" || posSideBySym["ETH/USDT:USDT"] != "LONG" {
		t.Fatalf("expected hedge-mode LONG for BTC/ETH, got BTC=%q ETH=%q", posSideBySym["BTC/USDT:USDT"], posSideBySym["ETH/USDT:USDT"])
	}
	if posSideBySym["SOL/USDT:USDT"] != "BOTH" {
		t.Fatalf("expected one-way BOTH for SOL, got %q", posSideBySym["SOL/USDT:USDT"])
	}
}

func TestBybitSyncToCache_TargetedLeverageHealWatermark(t *testing.T) {
	nowMs := time.Now().UnixMilli()
	// Place a legitimate 1x closed trade 40 days ago (so a 90d scan would require 13 chunks,
	// whereas a targeted heal covers ~40d (~6 chunks), and subsequent incremental syncs cover 1 chunk).
	tradeEntryMs := nowMs - 40*24*3600*1000 - 3600*1000
	tradeExitMs := nowMs - 40*24*3600*1000
	recentFillMs := nowMs - 10*60*1000

	var closedPnLCalls atomic.Int32

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch r.URL.Path {
		case "/v5/account/info":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"retCode": 0,
				"result":  map[string]any{"unifiedMarginStatus": 4, "marginMode": "REGULAR_MARGIN"},
			})
		case "/v5/account/wallet-balance":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"retCode": 0,
				"result":  map[string]any{"list": []map[string]any{{"accountType": "UNIFIED", "totalWalletBalance": "500"}}},
			})
		case "/v5/position/list", "/v5/execution/list", "/v5/account/transaction-log":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"retCode": 0,
				"result":  map[string]any{"nextPageCursor": "", "list": []any{}},
			})
		case "/v5/position/closed-pnl":
			closedPnLCalls.Add(1)
			// Return Leverage="1" for the legitimate 1x trade.
			_ = json.NewEncoder(w).Encode(map[string]any{
				"retCode": 0,
				"result": map[string]any{
					"nextPageCursor": "",
					"list": []map[string]any{
						{
							"symbol":      "BTCUSDT",
							"orderId":     "ord-1x-exit",
							"leverage":    "1",
							"closedPnl":   "10",
							"updatedTime": strconv.FormatInt(tradeExitMs, 10),
						},
					},
				},
			})
		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()

	store, err := cache.Open(filepath.Join(t.TempDir(), "leverage_heal.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = store.Close() }()

	ctx := context.Background()
	// Seed cache with a closed 1x trade from 40 days ago and a recent fill (no heal watermark yet).
	if err := store.UpsertTradeFillsForExchange(ctx, "bybit", []cache.TradeFill{
		{
			Exchange: "bybit", FillID: "bybit:BTC/USDT:USDT:f1", OrderID: "ord-1x-entry",
			Symbol: "BTC/USDT:USDT", Side: "BUY", PositionSide: "BOTH",
			Price: 60000, Qty: 0.1, QuoteQty: 6000, TimeMs: tradeEntryMs,
		},
		{
			Exchange: "bybit", FillID: "bybit:BTC/USDT:USDT:f2", OrderID: "ord-1x-exit",
			Symbol: "BTC/USDT:USDT", Side: "SELL", PositionSide: "BOTH",
			Price: 60100, Qty: 0.1, QuoteQty: 6010, RealizedPnL: 10, TimeMs: tradeExitMs,
		},
		{
			Exchange: "bybit", FillID: "bybit:ETH/USDT:USDT:f3", OrderID: "ord-recent",
			Symbol: "ETH/USDT:USDT", Side: "BUY", PositionSide: "BOTH",
			Price: 3000, Qty: 1, QuoteQty: 3000, TimeMs: recentFillMs,
		},
	}); err != nil {
		t.Fatal(err)
	}
	if err := store.ReplaceSyncedTradesForExchange(ctx, "bybit", []cache.SyncedTrade{
		{
			ID: "bybit:BTC/USDT:USDT:1", Exchange: "bybit", Symbol: "BTC/USDT:USDT",
			Direction: "long", PositionSide: "BOTH", Status: "closed",
			Leverage: 1, EntryTimeMs: tradeEntryMs, ExitTimeMs: tradeExitMs,
		},
	}); err != nil {
		t.Fatal(err)
	}

	cli := &BybitAccountClient{
		apiKey:    "k",
		apiSecret: "s",
		baseURL:   srv.URL,
		httpCli:   srv.Client(),
	}

	// Sync 1: No watermark yet -> targeted leverage heal runs covering ~40d (fewer than 13 chunks, > 1 chunk).
	if _, err := cli.SyncToCache(ctx, store, nil, nil); err != nil {
		t.Fatalf("sync 1 failed: %v", err)
	}
	sync1Calls := closedPnLCalls.Load()
	if sync1Calls <= 1 || sync1Calls >= 13 {
		t.Fatalf("expected targeted leverage heal (~6 chunks for 40d trade), got %d closed-pnl calls", sync1Calls)
	}

	meta, err := store.GetAllExchangeMeta(ctx, "bybit")
	if err != nil {
		t.Fatal(err)
	}
	if want := strconv.FormatInt(tradeExitMs, 10); meta[bybitLeverageHealMetaKey] != want {
		t.Fatalf("expected %q watermark = confirmed tradeExitMs (%s), got %q", bybitLeverageHealMetaKey, want, meta[bybitLeverageHealMetaKey])
	}

	// Sync 2: Trade still has Leverage == 1, but watermark covers tradeExitMs -> incremental sync only (1 chunk)!
	closedPnLCalls.Store(0)
	if _, err := cli.SyncToCache(ctx, store, nil, nil); err != nil {
		t.Fatalf("sync 2 failed: %v", err)
	}
	if got := closedPnLCalls.Load(); got != 1 {
		t.Fatalf("expected 1 incremental closed-pnl chunk after heal watermark, got %d", got)
	}
}

func TestBybitSyncToCache_LeverageHealWatermarkDoesNotBypassMissedTrade(t *testing.T) {
	nowMs := time.Now().UnixMilli()
	tradeEntryMs := nowMs - 20*24*3600*1000 - 3600*1000
	tradeExitMs := nowMs - 20*24*3600*1000
	recentFillMs := nowMs - 5*60*1000

	var returnClosedPnL atomic.Bool
	var closedPnLCalls atomic.Int32

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch r.URL.Path {
		case "/v5/account/info":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"retCode": 0,
				"result":  map[string]any{"unifiedMarginStatus": 4, "marginMode": "REGULAR_MARGIN"},
			})
		case "/v5/account/wallet-balance":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"retCode": 0,
				"result":  map[string]any{"list": []map[string]any{{"accountType": "UNIFIED", "totalWalletBalance": "500"}}},
			})
		case "/v5/position/list", "/v5/execution/list", "/v5/account/transaction-log":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"retCode": 0,
				"result":  map[string]any{"nextPageCursor": "", "list": []any{}},
			})
		case "/v5/position/closed-pnl":
			closedPnLCalls.Add(1)
			var list []map[string]any
			if returnClosedPnL.Load() {
				list = []map[string]any{
					{
						"symbol":      "BTCUSDT",
						"orderId":     "ord-lag-exit",
						"leverage":    "5",
						"closedPnl":   "25",
						"updatedTime": strconv.FormatInt(tradeExitMs, 10),
					},
				}
			}
			_ = json.NewEncoder(w).Encode(map[string]any{
				"retCode": 0,
				"result":  map[string]any{"nextPageCursor": "", "list": list},
			})
		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()

	store, err := cache.Open(filepath.Join(t.TempDir(), "leverage_heal_lag.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = store.Close() }()

	ctx := context.Background()
	if err := store.UpsertTradeFillsForExchange(ctx, "bybit", []cache.TradeFill{
		{
			Exchange: "bybit", FillID: "bybit:BTC/USDT:USDT:f1", OrderID: "ord-lag-entry",
			Symbol: "BTC/USDT:USDT", Side: "BUY", PositionSide: "BOTH",
			Price: 60000, Qty: 0.1, QuoteQty: 6000, TimeMs: tradeEntryMs,
		},
		{
			Exchange: "bybit", FillID: "bybit:BTC/USDT:USDT:f2", OrderID: "ord-lag-exit",
			Symbol: "BTC/USDT:USDT", Side: "SELL", PositionSide: "BOTH",
			Price: 60250, Qty: 0.1, QuoteQty: 6025, RealizedPnL: 25, TimeMs: tradeExitMs,
		},
		{
			Exchange: "bybit", FillID: "bybit:ETH/USDT:USDT:f3", OrderID: "ord-recent",
			Symbol: "ETH/USDT:USDT", Side: "BUY", PositionSide: "BOTH",
			Price: 3000, Qty: 1, QuoteQty: 3000, TimeMs: recentFillMs,
		},
	}); err != nil {
		t.Fatal(err)
	}
	if err := store.ReplaceSyncedTradesForExchange(ctx, "bybit", []cache.SyncedTrade{
		{
			ID: "bybit:BTC/USDT:USDT:1", Exchange: "bybit", Symbol: "BTC/USDT:USDT",
			Direction: "long", PositionSide: "BOTH", Status: "closed",
			Leverage: 1, EntryTimeMs: tradeEntryMs, ExitTimeMs: tradeExitMs,
		},
	}); err != nil {
		t.Fatal(err)
	}

	cli := &BybitAccountClient{
		apiKey:    "k",
		apiSecret: "s",
		baseURL:   srv.URL,
		httpCli:   srv.Client(),
	}

	// Sync 1: closed-pnl temporarily misses the trade (empty list). Watermark MUST NOT advance past tradeExitMs.
	if _, err := cli.SyncToCache(ctx, store, nil, nil); err != nil {
		t.Fatalf("sync 1 failed: %v", err)
	}
	meta, err := store.GetAllExchangeMeta(ctx, "bybit")
	if err != nil {
		t.Fatal(err)
	}
	if meta[bybitLeverageHealMetaKey] != "" {
		t.Fatalf("expected watermark to remain unset when <=1x trade was not confirmed, got %q", meta[bybitLeverageHealMetaKey])
	}

	// Sync 2: closed-pnl now returns leverage=5. Sync MUST retry healing and update the trade to 5x.
	returnClosedPnL.Store(true)
	closedPnLCalls.Store(0)
	if _, err := cli.SyncToCache(ctx, store, nil, nil); err != nil {
		t.Fatalf("sync 2 failed: %v", err)
	}
	if got := closedPnLCalls.Load(); got <= 1 {
		t.Fatalf("expected sync 2 to widen closed-pnl lookback for unhealed 20d trade, got %d calls", got)
	}
	trades, err := store.ListSyncedTradesForExchange(ctx, "bybit", "BTC/USDT:USDT")
	if err != nil || len(trades) != 1 {
		t.Fatalf("expected 1 BTC closed trade, got %d err=%v", len(trades), err)
	}
	if trades[0].Leverage != 5 {
		t.Fatalf("expected missed trade to be healed to 5x on sync 2, got %v", trades[0].Leverage)
	}
}

func TestComputeBybitLeverageHealWatermark(t *testing.T) {
	defaultStart := int64(1_000)

	// Older trade A (unhealed <=1x at t=5000) + newer trade B (confirmed 1x at t=9000):
	// watermark must stay strictly below A (4999), never skipping over A.
	trades := []cache.SyncedTrade{
		{ID: "tA", Symbol: "BTC/USDT:USDT", Status: "closed", Leverage: 1, EntryTimeMs: 4000, ExitTimeMs: 5000},
		{ID: "tB", Symbol: "ETH/USDT:USDT", Status: "closed", Leverage: 1, EntryTimeMs: 8000, ExitTimeMs: 9000},
	}
	fills := []cache.TradeFill{
		{FillID: "fA", TradeID: "tA", OrderID: "ordA", Symbol: "BTC/USDT:USDT"},
		{FillID: "fB", TradeID: "tB", OrderID: "ordB", Symbol: "ETH/USDT:USDT"},
	}
	freshHints := []ClosedTradeHint{
		{Symbol: "ETH/USDT:USDT", OrderID: "ordB", Leverage: 1, UpdatedAtMs: 9000},
	}

	got := computeBybitLeverageHealWatermark(0, defaultStart, trades, fills, freshHints)
	if got != 4999 {
		t.Fatalf("watermark with older unhealed trade = %d, want 4999", got)
	}

	// Once trade A is healed to 10x, only confirmed 1x trade B remains -> watermark advances to 9000.
	trades[0].Leverage = 10
	got = computeBybitLeverageHealWatermark(4999, defaultStart, trades, fills, freshHints)
	if got != 9000 {
		t.Fatalf("watermark after older trade healed = %d, want 9000", got)
	}

	// If no <=1x trades are newly confirmed, watermark does not advance (never jumps to nowMs).
	got = computeBybitLeverageHealWatermark(9000, defaultStart, trades, fills, nil)
	if got != 9000 {
		t.Fatalf("watermark with no newly confirmed trades = %d, want 9000", got)
	}
}

func TestBybitSignedGet_RateLimit10006RetryAndContextCancel(t *testing.T) {
	t.Run("retries 10006 honoring reset header and succeeds", func(t *testing.T) {
		var attempts atomic.Int32
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			w.Header().Set("Content-Type", "application/json")
			n := attempts.Add(1)
			if n <= 2 {
				resetMs := time.Now().Add(40 * time.Millisecond).UnixMilli()
				w.Header().Set("X-Bapi-Limit-Reset-Timestamp", strconv.FormatInt(resetMs, 10))
				_ = json.NewEncoder(w).Encode(map[string]any{
					"retCode": 10006,
					"retMsg":  "Too many visits!",
				})
				return
			}
			_ = json.NewEncoder(w).Encode(map[string]any{
				"retCode": 0,
				"result":  map[string]any{"unifiedMarginStatus": 4, "marginMode": "REGULAR_MARGIN"},
			})
		}))
		defer srv.Close()

		cli := &BybitAccountClient{
			apiKey:    "k",
			apiSecret: "s",
			baseURL:   srv.URL,
			httpCli:   srv.Client(),
		}
		start := time.Now()
		info, err := cli.GetAccountInfo(context.Background())
		elapsed := time.Since(start)
		if err != nil {
			t.Fatalf("expected retry to succeed, got %v", err)
		}
		if info == nil || info.UnifiedMarginStatus != 4 {
			t.Fatalf("unexpected account info: %+v", info)
		}
		if attempts.Load() != 3 {
			t.Fatalf("expected 3 attempts, got %d", attempts.Load())
		}
		if elapsed < 50*time.Millisecond {
			t.Fatalf("expected backoff honoring X-Bapi-Limit-Reset-Timestamp, elapsed=%v", elapsed)
		}
	})

	t.Run("respects ctx.Done during 10006 backoff", func(t *testing.T) {
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			w.Header().Set("Content-Type", "application/json")
			resetMs := time.Now().Add(4 * time.Second).UnixMilli()
			w.Header().Set("X-Bapi-Limit-Reset-Timestamp", strconv.FormatInt(resetMs, 10))
			_ = json.NewEncoder(w).Encode(map[string]any{
				"retCode": 10006,
				"retMsg":  "Too many visits!",
			})
		}))
		defer srv.Close()

		cli := &BybitAccountClient{
			apiKey:    "k",
			apiSecret: "s",
			baseURL:   srv.URL,
			httpCli:   srv.Client(),
		}
		ctx, cancel := context.WithTimeout(context.Background(), 50*time.Millisecond)
		defer cancel()

		start := time.Now()
		_, err := cli.GetAccountInfo(ctx)
		elapsed := time.Since(start)
		if !errors.Is(err, context.DeadlineExceeded) {
			t.Fatalf("expected context.DeadlineExceeded, got %v", err)
		}
		if elapsed > 500*time.Millisecond {
			t.Fatalf("expected prompt cancellation during backoff, took %v", elapsed)
		}
	})

	t.Run("bybitRateLimitDelay calculations", func(t *testing.T) {
		now := time.UnixMilli(1700000000000)
		// Future ms timestamp.
		if got := bybitRateLimitDelay("1700000000250", now, 0); got != 250*time.Millisecond {
			t.Fatalf("future ms header = %v, want 250ms", got)
		}
		// Future seconds timestamp.
		if got := bybitRateLimitDelay("1700000002", now, 0); got != 2*time.Second {
			t.Fatalf("future sec header = %v, want 2s", got)
		}
		// Far-future timestamp capped at bybitRateLimitMaxWait.
		if got := bybitRateLimitDelay("1700000060000", now, 0); got != bybitRateLimitMaxWait {
			t.Fatalf("far-future header = %v, want %v", got, bybitRateLimitMaxWait)
		}
		// Missing/past header falls back to exponential backoff.
		if got := bybitRateLimitDelay("", now, 0); got != bybitRateLimitBaseBackoff {
			t.Fatalf("empty header retry 0 = %v, want %v", got, bybitRateLimitBaseBackoff)
		}
		if got := bybitRateLimitDelay("1699999999000", now, 2); got != bybitRateLimitBaseBackoff<<2 {
			t.Fatalf("past header retry 2 = %v, want %v", got, bybitRateLimitBaseBackoff<<2)
		}
	})
}
