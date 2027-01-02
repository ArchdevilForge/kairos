package cache

import (
	"context"
	"database/sql"
	"fmt"
	"path/filepath"
	"strings"
	"testing"

	"github.com/ArchdevilForge/kairos/internal/types"
	_ "modernc.org/sqlite"
)

func TestChartDrawingsAdditiveMigrationAndCRUD(t *testing.T) {
	ctx := context.Background()
	dbPath := filepath.Join(t.TempDir(), "legacy.db")

	// 1. Create a legacy chart_drawings table WITHOUT style_json, hidden, locked
	rawDB, err := sql.Open("sqlite", dbPath)
	if err != nil {
		t.Fatalf("open legacy sqlite: %v", err)
	}
	_, err = rawDB.ExecContext(ctx, `
		CREATE TABLE chart_drawings (
			id INTEGER PRIMARY KEY AUTOINCREMENT,
			symbol TEXT NOT NULL,
			kind TEXT NOT NULL,
			points_json TEXT NOT NULL,
			label TEXT NOT NULL DEFAULT '',
			created_at INTEGER NOT NULL,
			updated_at INTEGER NOT NULL
		);
		INSERT INTO chart_drawings (symbol, kind, points_json, label, created_at, updated_at)
		VALUES ('BTC/USDT:USDT', 'hline', '[{"time":1700000000,"price":60000}]', 'legacy-level', 1700000000, 1700000000);
	`)
	if err != nil {
		t.Fatalf("seed legacy table: %v", err)
	}
	_ = rawDB.Close()

	// 2. Open with Store — additive migration must preserve legacy row and add new columns
	st, err := Open(dbPath)
	if err != nil {
		t.Fatalf("Store.Open on legacy db: %v", err)
	}
	defer func() { _ = st.Close() }()

	list, err := st.ListDrawings(ctx, "BTC/USDT:USDT", 0)
	if err != nil {
		t.Fatalf("ListDrawings after migration: %v", err)
	}
	if len(list) != 1 || list[0].Label != "legacy-level" || list[0].Hidden || list[0].Locked {
		t.Fatalf("unexpected migrated legacy drawing: %+v", list)
	}

	// 3. Create long_rr drawing with style, hidden=false, locked=true
	created, err := st.CreateDrawing(ctx, ChartDrawing{
		Symbol: "BTC/USDT:USDT",
		Kind:   "long_rr",
		Points: []ChartDrawingPoint{
			{Time: 1700001000, Price: 65000},
			{Time: 1700004600, Price: 64000},
			{Time: 1700004600, Price: 67000},
		},
		Label: "Breakout Long",
		Style: &ChartDrawingStyle{
			Color:     "brand",
			LineWidth: 2,
			LineStyle: "dashed",
			FillAlpha: 0.2,
		},
		Locked: true,
	})
	if err != nil {
		t.Fatalf("CreateDrawing long_rr: %v", err)
	}
	if created.ID <= 0 || !created.Locked || created.Style == nil || created.Style.Color != "brand" {
		t.Fatalf("unexpected created drawing: %+v", created)
	}

	// 4. Partial update (hide without altering points or label)
	hideTrue := true
	updated, err := st.UpdateDrawing(ctx, created.ID, ChartDrawingUpdate{
		Hidden: &hideTrue,
	})
	if err != nil {
		t.Fatalf("UpdateDrawing partial hidden: %v", err)
	}
	if !updated.Hidden || !updated.Locked || updated.Label != "Breakout Long" || len(updated.Points) != 3 {
		t.Fatalf("partial update clobbered fields: %+v", updated)
	}
}

func TestPriceAlertsCRUD(t *testing.T) {
	ctx := context.Background()
	st, err := Open(filepath.Join(t.TempDir(), "alerts.db"))
	if err != nil {
		t.Fatalf("Store.Open: %v", err)
	}
	defer func() { _ = st.Close() }()

	created, err := st.CreatePriceAlert(ctx, PriceAlert{
		Symbol:      "ETH/USDT:USDT",
		Condition:   "cross_above",
		TargetPrice: 3500,
		Mode:        "cooldown",
		CooldownSec: 120,
		Active:      true,
		Note:        "Resistance break",
	})
	if err != nil {
		t.Fatalf("CreatePriceAlert: %v", err)
	}
	if created.ID <= 0 || !created.Active || created.Mode != "cooldown" || created.CooldownSec != 120 {
		t.Fatalf("unexpected created alert: %+v", created)
	}

	// Pause via UpdatePriceAlert
	activeFalse := false
	paused, err := st.UpdatePriceAlert(ctx, created.ID, PriceAlertUpdate{Active: &activeFalse})
	if err != nil {
		t.Fatalf("UpdatePriceAlert pause: %v", err)
	}
	if paused.Active {
		t.Fatalf("expected paused alert, got active=true")
	}

	// Record triggered
	if err := st.RecordPriceAlertTriggered(ctx, created.ID, 1700005000, false); err != nil {
		t.Fatalf("RecordPriceAlertTriggered: %v", err)
	}
	list, err := st.ListPriceAlerts(ctx, "ETH/USDT:USDT")
	if err != nil || len(list) != 1 {
		t.Fatalf("ListPriceAlerts: err=%v len=%d", err, len(list))
	}
	if list[0].TriggerCount != 1 || list[0].LastTriggeredAt != 1700005000 {
		t.Fatalf("unexpected trigger stats: %+v", list[0])
	}

	// Delete
	if err := st.DeletePriceAlert(ctx, created.ID); err != nil {
		t.Fatalf("DeletePriceAlert: %v", err)
	}
	list, err = st.ListPriceAlerts(ctx, "")
	if err != nil || len(list) != 0 {
		t.Fatalf("expected empty alerts after delete, got err=%v len=%d", err, len(list))
	}
}

func TestInitSchemaCreatesCompositeIndexesIdempotently(t *testing.T) {
	ctx := context.Background()
	dbPath := filepath.Join(t.TempDir(), "cache-indexes.db")

	wantIndexes := []string{
		"idx_klines_source_symbol",
		"idx_klines_sym_tf_time",
		"idx_trade_fills_ex_time_id",
		"idx_synced_trades_ex_entry_id",
		"idx_account_income_ex_time_tran",
		"idx_account_income_type_time_tran",
		"idx_trainer_attempts_started_scenario",
		"idx_trainer_sessions_updated_at",
	}

	// 1. Fresh database.
	store, err := Open(dbPath)
	if err != nil {
		t.Fatalf("Open fresh db: %v", err)
	}
	assertIndexesExist(t, store.readDB, wantIndexes)
	if err := store.Close(); err != nil {
		t.Fatalf("Close fresh db: %v", err)
	}

	// 2. Re-open existing database (idempotent).
	store2, err := Open(dbPath)
	if err != nil {
		t.Fatalf("Re-open existing db: %v", err)
	}
	assertIndexesExist(t, store2.readDB, wantIndexes)
	if err := store2.Close(); err != nil {
		t.Fatalf("Close existing db: %v", err)
	}

	// 3. Upgrade pre-existing database that is missing the new indexes.
	rawDB, err := sql.Open("sqlite", dbPath)
	if err != nil {
		t.Fatalf("open raw sqlite: %v", err)
	}
	for _, idx := range wantIndexes {
		if _, err := rawDB.ExecContext(ctx, "DROP INDEX IF EXISTS "+idx); err != nil {
			_ = rawDB.Close()
			t.Fatalf("drop %s: %v", idx, err)
		}
	}
	if err := rawDB.Close(); err != nil {
		t.Fatalf("close raw sqlite: %v", err)
	}

	store3, err := Open(dbPath)
	if err != nil {
		t.Fatalf("Open upgraded db: %v", err)
	}
	defer func() { _ = store3.Close() }()
	assertIndexesExist(t, store3.readDB, wantIndexes)
}

func assertIndexesExist(t *testing.T, db *sql.DB, want []string) {
	t.Helper()
	rows, err := db.Query(`SELECT name FROM sqlite_master WHERE type = 'index'`)
	if err != nil {
		t.Fatalf("query sqlite_master: %v", err)
	}
	defer func() { _ = rows.Close() }()

	got := make(map[string]bool)
	for rows.Next() {
		var name string
		if err := rows.Scan(&name); err != nil {
			t.Fatalf("scan index name: %v", err)
		}
		got[name] = true
	}
	if err := rows.Err(); err != nil {
		t.Fatalf("rows err: %v", err)
	}
	for _, idx := range want {
		if !got[idx] {
			t.Errorf("expected index %q to exist in sqlite_master", idx)
		}
	}
}

func TestExplainQueryPlansEliminateScansAndTempBTrees(t *testing.T) {
	ctx := context.Background()
	store, err := Open(filepath.Join(t.TempDir(), "explain.db"))
	if err != nil {
		t.Fatalf("Open: %v", err)
	}
	defer func() { _ = store.Close() }()

	queries := []struct {
		name      string
		sql       string
		args      []any
		allowScan bool // true only for unfiltered ORDER BY on indexed column (uses index scan without temp B-tree)
	}{
		{
			name: "klines_list_symbols_by_source",
			sql:  `SELECT DISTINCT symbol FROM klines WHERE source = ? ORDER BY symbol ASC`,
			args: []any{"bybit"},
		},
		{
			name: "klines_get_without_source",
			sql:  `SELECT time_sec, open, high, low, close, volume, quote_vol FROM klines WHERE symbol = ? AND tf = ? AND time_sec < ? GROUP BY time_sec ORDER BY time_sec DESC LIMIT ?`,
			args: []any{"BTC/USDT:USDT", "15m", int64(1700000000), 300},
		},
		{
			name: "klines_get_upto_without_source",
			sql:  `SELECT time_sec, open, high, low, close, volume, quote_vol FROM klines WHERE symbol = ? AND tf = ? AND time_sec <= ? GROUP BY time_sec ORDER BY time_sec DESC LIMIT ?`,
			args: []any{"BTC/USDT:USDT", "15m", int64(1700000000), 300},
		},
		{
			name: "klines_get_range_without_source",
			sql:  `SELECT time_sec, open, high, low, close, volume, quote_vol FROM klines WHERE symbol = ? AND tf = ? AND time_sec >= ? AND time_sec <= ? GROUP BY time_sec ORDER BY time_sec ASC`,
			args: []any{"BTC/USDT:USDT", "15m", int64(1699900000), int64(1700000000)},
		},
		{
			name: "klines_latest_time_without_source",
			sql:  `SELECT MAX(time_sec) FROM klines WHERE symbol = ? AND tf = ?`,
			args: []any{"BTC/USDT:USDT", "15m"},
		},
		{
			name: "trade_fills_list_by_exchange",
			sql:  `SELECT exchange, fill_id, order_id, symbol, side, position_side, price, qty, quote_qty, commission, commission_asset, realized_pnl, time_ms, trade_id FROM trade_fills WHERE exchange = ? ORDER BY time_ms ASC, fill_id ASC LIMIT ?`,
			args: []any{"bybit", 100},
		},
		{
			name: "trade_fills_latest_time_by_exchange",
			sql:  `SELECT MAX(time_ms) FROM trade_fills WHERE exchange = ?`,
			args: []any{"bybit"},
		},
		{
			name: "synced_trades_list_by_exchange",
			sql:  `SELECT exchange, id, symbol, direction, position_side, margin_mode, leverage, entry_price, exit_price, qty, entry_time_ms, exit_time_ms, realized_pnl, fee_usd, funding_usd, net_pnl, margin, liq_price, status, linked_ticket_id, gate_code FROM synced_trades WHERE exchange = ? ORDER BY entry_time_ms DESC, id DESC LIMIT ?`,
			args: []any{"bybit", 100},
		},
		{
			name: "account_income_list_by_exchange",
			sql:  `SELECT exchange, tran_id, symbol, income_type, income, asset, time_ms FROM account_income WHERE exchange = ? ORDER BY time_ms ASC, tran_id ASC`,
			args: []any{"bybit"},
		},
		{
			name: "account_income_list_by_type",
			sql:  `SELECT exchange, tran_id, symbol, income_type, income, asset, time_ms FROM account_income WHERE income_type = ? ORDER BY time_ms ASC, tran_id ASC`,
			args: []any{"FUNDING_FEE"},
		},
		{
			name: "trainer_attempts_recent_scenarios",
			sql:  `SELECT scenario_id FROM trainer_attempts WHERE started_at_ms >= ?`,
			args: []any{int64(1700000000000)},
		},
		{
			name:      "trainer_sessions_order_by_updated_at",
			sql:       `SELECT id, pack_id, mode, focus_bucket, batch_size, bankroll_usd, default_risk_usd, consecutive_a_miss, created_at, updated_at FROM trainer_sessions ORDER BY updated_at DESC LIMIT ?`,
			args:      []any{50},
			allowScan: true,
		},
	}

	for _, tc := range queries {
		t.Run(tc.name, func(t *testing.T) {
			rows, err := store.readDB.QueryContext(ctx, "EXPLAIN QUERY PLAN "+tc.sql, tc.args...)
			if err != nil {
				t.Fatalf("EXPLAIN QUERY PLAN failed: %v", err)
			}
			defer func() { _ = rows.Close() }()

			var details []string
			for rows.Next() {
				var id, parent, notused int
				var detail string
				if err := rows.Scan(&id, &parent, &notused, &detail); err != nil {
					t.Fatalf("scan plan: %v", err)
				}
				details = append(details, detail)
			}
			if err := rows.Err(); err != nil {
				t.Fatalf("plan rows err: %v", err)
			}
			plan := strings.Join(details, " | ")
			t.Logf("%s => %s", tc.name, plan)

			if strings.Contains(plan, "USE TEMP B-TREE") {
				t.Errorf("%s uses temporary B-tree: %s", tc.name, plan)
			}
			if tc.allowScan {
				if !strings.Contains(plan, "USING INDEX idx_trainer_sessions_updated_at") {
					t.Errorf("%s expected idx_trainer_sessions_updated_at, got: %s", tc.name, plan)
				}
			} else {
				if strings.Contains(plan, "SCAN ") {
					t.Errorf("%s performs SCAN instead of SEARCH: %s", tc.name, plan)
				}
				if !strings.Contains(plan, "SEARCH ") {
					t.Errorf("%s expected SEARCH in plan, got: %s", tc.name, plan)
				}
			}
		})
	}
}

func TestChunkedMultiRowInsertsSyncedTradesAndFills(t *testing.T) {
	ctx := context.Background()
	store, err := Open(filepath.Join(t.TempDir(), "chunked.db"))
	if err != nil {
		t.Fatalf("Open: %v", err)
	}
	defer func() { _ = store.Close() }()

	// 120 trades spans 3 chunks (45 + 45 + 30) while staying under 999 params/stmt.
	trades := make([]SyncedTrade, 120)
	for i := range trades {
		trades[i] = SyncedTrade{
			ID:           fmt.Sprintf("tr-%03d", i),
			Exchange:     "bybit",
			Symbol:       "BTC/USDT:USDT",
			Direction:    "long",
			PositionSide: "LONG",
			MarginMode:   "isolated",
			Leverage:     5,
			EntryPrice:   50000 + float64(i),
			ExitPrice:    50100 + float64(i),
			Qty:          0.01,
			EntryTimeMs:  1700000000000 + int64(i)*60_000,
			ExitTimeMs:   1700000030000 + int64(i)*60_000,
			RealizedPnL:  1.0,
			FeeUSD:       0.1,
			NetPnL:       0.9,
			Margin:       100,
			Status:       "closed",
		}
	}
	if err := store.ReplaceSyncedTradesForExchange(ctx, "bybit", trades); err != nil {
		t.Fatalf("ReplaceSyncedTradesForExchange: %v", err)
	}
	gotTrades, err := store.ListSyncedTradesForExchange(ctx, "bybit", "")
	if err != nil {
		t.Fatalf("ListSyncedTradesForExchange: %v", err)
	}
	if len(gotTrades) != len(trades) {
		t.Fatalf("got %d trades, want %d", len(gotTrades), len(trades))
	}

	// 150 fills spans 3 chunks (64 + 64 + 22) while staying under 999 params/stmt.
	fills := make([]TradeFill, 150)
	for i := range fills {
		fills[i] = TradeFill{
			FillID:          fmt.Sprintf("fill-%03d", i),
			Exchange:        "bybit",
			OrderID:         fmt.Sprintf("ord-%03d", i),
			Symbol:          "BTC/USDT:USDT",
			Side:            "BUY",
			PositionSide:    "LONG",
			Price:           50000 + float64(i),
			Qty:             0.01,
			QuoteQty:        500,
			Commission:      0.05,
			CommissionAsset: "USDT",
			RealizedPnL:     0.5,
			TimeMs:          1700000000000 + int64(i)*10_000,
			TradeID:         fmt.Sprintf("tr-%03d", i%120),
		}
	}
	if err := store.UpsertTradeFillsForExchange(ctx, "bybit", fills); err != nil {
		t.Fatalf("UpsertTradeFillsForExchange: %v", err)
	}
	// Upsert again with updated price to verify ON CONFLICT DO UPDATE across chunks.
	fills[0].Price = 99999
	fills[149].Price = 88888
	if err := store.UpsertTradeFillsForExchange(ctx, "bybit", fills); err != nil {
		t.Fatalf("UpsertTradeFillsForExchange update: %v", err)
	}
	gotFills, err := store.ListTradeFillsForExchange(ctx, "bybit", "", 0)
	if err != nil {
		t.Fatalf("ListTradeFillsForExchange: %v", err)
	}
	if len(gotFills) != len(fills) {
		t.Fatalf("got %d fills, want %d", len(gotFills), len(fills))
	}
	if gotFills[0].Price != 99999 || gotFills[149].Price != 88888 {
		t.Fatalf("upsert update mismatch: first=%v last=%v", gotFills[0].Price, gotFills[149].Price)
	}
}

func TestPersistAccountSyncAtomicCommitAndRollback(t *testing.T) {
	ctx := context.Background()
	store, err := Open(filepath.Join(t.TempDir(), "atomic-sync.db"))
	if err != nil {
		t.Fatalf("Open: %v", err)
	}
	defer func() { _ = store.Close() }()

	// Seed initial state including a ":flip" fill.
	seed := AccountSyncBatch{
		Exchange: "bybit",
		Trades: []SyncedTrade{
			{ID: "t-old", Symbol: "BTC/USDT:USDT", Direction: "long", PositionSide: "LONG", MarginMode: "isolated", EntryTimeMs: 1000, Status: "closed"},
		},
		LinkedFills: []TradeFill{
			{FillID: "f-old", OrderID: "o1", Symbol: "BTC/USDT:USDT", Side: "BUY", PositionSide: "LONG", TimeMs: 1000, TradeID: "t-old"},
			{FillID: "f-old:flip", OrderID: "o1", Symbol: "BTC/USDT:USDT", Side: "SELL", PositionSide: "SHORT", TimeMs: 1001, TradeID: "t-old"},
		},
		OpenPositions: []OpenPosition{
			{Symbol: "BTC/USDT:USDT", PositionSide: "LONG", MarginMode: "isolated", Qty: 1, UpdatedAt: 100},
		},
		Meta: map[string]string{
			"bybit:wallet_balance_usd": "100.000000",
			"bybit:last_sync_at":       "100",
		},
	}
	if err := store.PersistAccountSync(ctx, seed); err != nil {
		t.Fatalf("seed PersistAccountSync: %v", err)
	}

	// Verify atomic commit replaces trades, deletes ":flip", upserts fills, replaces positions, updates meta.
	next := AccountSyncBatch{
		Exchange: "bybit",
		Trades: []SyncedTrade{
			{ID: "t-new", Symbol: "ETH/USDT:USDT", Direction: "short", PositionSide: "SHORT", MarginMode: "isolated", EntryTimeMs: 2000, Status: "open"},
		},
		LinkedFills: []TradeFill{
			{FillID: "f-new", OrderID: "o2", Symbol: "ETH/USDT:USDT", Side: "SELL", PositionSide: "SHORT", TimeMs: 2000, TradeID: "t-new"},
		},
		OpenPositions: []OpenPosition{
			{Symbol: "ETH/USDT:USDT", PositionSide: "SHORT", MarginMode: "isolated", Qty: 2, UpdatedAt: 200},
		},
		Meta: map[string]string{
			"bybit:wallet_balance_usd": "250.000000",
			"bybit:last_sync_at":       "200",
		},
	}
	if err := store.PersistAccountSync(ctx, next); err != nil {
		t.Fatalf("next PersistAccountSync: %v", err)
	}

	trades, _ := store.ListSyncedTradesForExchange(ctx, "bybit", "")
	if len(trades) != 1 || trades[0].ID != "t-new" {
		t.Fatalf("unexpected trades after commit: %+v", trades)
	}
	fills, _ := store.ListTradeFillsForExchange(ctx, "bybit", "", 0)
	for _, f := range fills {
		if strings.HasSuffix(f.FillID, ":flip") {
			t.Fatalf("expected :flip fill to be deleted, found %q", f.FillID)
		}
	}
	if len(fills) != 2 { // f-old + f-new
		t.Fatalf("expected 2 fills (f-old + f-new), got %d: %+v", len(fills), fills)
	}
	positions, _ := store.ListOpenPositionsForExchange(ctx, "bybit")
	if len(positions) != 1 || positions[0].Symbol != "ETH/USDT:USDT" {
		t.Fatalf("unexpected positions after commit: %+v", positions)
	}
	meta, _ := store.GetAllExchangeMeta(ctx, "bybit")
	if meta["wallet_balance_usd"] != "250.000000" || meta["last_sync_at"] != "200" {
		t.Fatalf("unexpected meta after commit: %+v", meta)
	}

	// Now trigger a failure late in the transaction (duplicate PK in OpenPositions)
	// and verify that trades, fills, positions, and metadata all roll back!
	failing := AccountSyncBatch{
		Exchange: "bybit",
		Trades: []SyncedTrade{
			{ID: "t-should-rollback", Symbol: "SOL/USDT:USDT", Direction: "long", PositionSide: "LONG", MarginMode: "isolated", EntryTimeMs: 3000, Status: "closed"},
		},
		LinkedFills: []TradeFill{
			{FillID: "f-should-rollback", OrderID: "o3", Symbol: "SOL/USDT:USDT", Side: "BUY", PositionSide: "LONG", TimeMs: 3000, TradeID: "t-should-rollback"},
		},
		OpenPositions: []OpenPosition{
			{Symbol: "SOL/USDT:USDT", PositionSide: "LONG", MarginMode: "isolated", Qty: 1, UpdatedAt: 300},
			{Symbol: "SOL/USDT:USDT", PositionSide: "LONG", MarginMode: "isolated", Qty: 2, UpdatedAt: 300}, // duplicate PK!
		},
		Meta: map[string]string{
			"bybit:wallet_balance_usd": "999.000000",
			"bybit:last_sync_at":       "300",
		},
	}
	if err := store.PersistAccountSync(ctx, failing); err == nil {
		t.Fatal("expected duplicate OpenPositions PK to fail PersistAccountSync")
	}

	// Verify nothing from the failed transaction leaked into the database.
	tradesAfter, _ := store.ListSyncedTradesForExchange(ctx, "bybit", "")
	if len(tradesAfter) != 1 || tradesAfter[0].ID != "t-new" {
		t.Fatalf("trades were not rolled back: %+v", tradesAfter)
	}
	fillsAfter, _ := store.ListTradeFillsForExchange(ctx, "bybit", "", 0)
	if len(fillsAfter) != 2 {
		t.Fatalf("fills were not rolled back: %+v", fillsAfter)
	}
	positionsAfter, _ := store.ListOpenPositionsForExchange(ctx, "bybit")
	if len(positionsAfter) != 1 || positionsAfter[0].Symbol != "ETH/USDT:USDT" {
		t.Fatalf("positions were not rolled back: %+v", positionsAfter)
	}
	metaAfter, _ := store.GetAllExchangeMeta(ctx, "bybit")
	if metaAfter["wallet_balance_usd"] != "250.000000" || metaAfter["last_sync_at"] != "200" {
		t.Fatalf("meta was not rolled back: %+v", metaAfter)
	}
}

func TestBoundedAndPaginatedTradeAndFillQueries(t *testing.T) {
	ctx := context.Background()
	store, err := Open(filepath.Join(t.TempDir(), "bounded.db"))
	if err != nil {
		t.Fatalf("Open: %v", err)
	}
	defer func() { _ = store.Close() }()

	trades := make([]SyncedTrade, 10)
	fills := make([]TradeFill, 10)
	for i := 0; i < 10; i++ {
		ts := int64(1000 + i*100)
		trades[i] = SyncedTrade{
			ID:           fmt.Sprintf("tr-%02d", i),
			Exchange:     "bybit",
			Symbol:       "BTC/USDT:USDT",
			Direction:    "long",
			PositionSide: "LONG",
			MarginMode:   "isolated",
			EntryTimeMs:  ts,
			Status:       "closed",
		}
		fills[i] = TradeFill{
			FillID:       fmt.Sprintf("fl-%02d", i),
			Exchange:     "bybit",
			OrderID:      fmt.Sprintf("ord-%02d", i),
			Symbol:       "BTC/USDT:USDT",
			Side:         "BUY",
			PositionSide: "LONG",
			TimeMs:       ts,
			TradeID:      trades[i].ID,
		}
	}
	if err := store.ReplaceSyncedTradesForExchange(ctx, "bybit", trades); err != nil {
		t.Fatal(err)
	}
	if err := store.UpsertTradeFillsForExchange(ctx, "bybit", fills); err != nil {
		t.Fatal(err)
	}

	// Paginate synced trades newest-first, 3 per page.
	page1, err := store.ListSyncedTradesForExchange(ctx, "bybit", "", SyncedTradeQuery{Limit: 3})
	if err != nil || len(page1) != 3 {
		t.Fatalf("page1 len=%d err=%v", len(page1), err)
	}
	if page1[0].ID != "tr-09" || page1[2].ID != "tr-07" {
		t.Fatalf("unexpected page1 order: %+v", page1)
	}
	page2, err := store.ListSyncedTradesForExchange(ctx, "bybit", "", SyncedTradeQuery{
		BeforeTimeMs: page1[2].EntryTimeMs,
		BeforeID:     page1[2].ID,
		Limit:        3,
	})
	if err != nil || len(page2) != 3 {
		t.Fatalf("page2 len=%d err=%v", len(page2), err)
	}
	if page2[0].ID != "tr-06" || page2[2].ID != "tr-04" {
		t.Fatalf("unexpected page2 order: %+v", page2)
	}

	// Time-windowed trades.
	winTrades, err := store.ListSyncedTradesForExchange(ctx, "bybit", "", SyncedTradeQuery{
		MinEntryTimeMs: 1200,
		MaxEntryTimeMs: 1500,
	})
	if err != nil || len(winTrades) != 4 {
		t.Fatalf("windowed trades len=%d err=%v", len(winTrades), err)
	}

	// Paginate fills newest-first (returned ascending), 3 per page.
	fPage1, err := store.ListTradeFillsForExchange(ctx, "bybit", "", 0, TradeFillQuery{Limit: 3, NewestFirst: true})
	if err != nil || len(fPage1) != 3 {
		t.Fatalf("fPage1 len=%d err=%v", len(fPage1), err)
	}
	if fPage1[0].FillID != "fl-07" || fPage1[2].FillID != "fl-09" {
		t.Fatalf("unexpected fPage1 order: %+v", fPage1)
	}
	fPage2, err := store.ListTradeFillsForExchange(ctx, "bybit", "", 0, TradeFillQuery{
		BeforeTimeMs: fPage1[0].TimeMs,
		BeforeFillID: fPage1[0].FillID,
		Limit:        3,
		NewestFirst:  true,
	})
	if err != nil || len(fPage2) != 3 {
		t.Fatalf("fPage2 len=%d err=%v", len(fPage2), err)
	}
	if fPage2[0].FillID != "fl-04" || fPage2[2].FillID != "fl-06" {
		t.Fatalf("unexpected fPage2 order: %+v", fPage2)
	}

	// Ensure unused types import isn't needed; also quick smoke test UpsertKlines + ListCachedSymbolsForSource.
	if err := store.UpsertKlines(ctx, "BTC/USDT:USDT", "1m", "bybit", []types.Candle{{Timestamp: 1700000000, Open: 1, High: 2, Low: 1, Close: 2, Volume: 10}}); err != nil {
		t.Fatal(err)
	}
	syms, err := store.ListCachedSymbolsForSource(ctx, "bybit")
	if err != nil || len(syms) != 1 || syms[0] != "BTC/USDT:USDT" {
		t.Fatalf("ListCachedSymbolsForSource: %v err=%v", syms, err)
	}
}
