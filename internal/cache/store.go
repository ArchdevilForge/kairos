// Package cache implements the derived SQLite cache (desktop-cache.db) in WAL mode.
// trading-journal.jsonl remains the authoritative source of truth for sessions,
// tickets, human decisions, gate annotations, and counterfactual outcomes.
package cache

import (
	"context"
	"database/sql"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"time"

	"github.com/ArchdevilForge/kairos/internal/storage"
	"github.com/ArchdevilForge/kairos/internal/types"
	_ "modernc.org/sqlite" // Pure Go SQLite driver (CGO_ENABLED=0 compatible).
)

// DBPath returns the canonical derived SQLite cache path next to trading-journal.jsonl.
func DBPath(cfg types.StorageConfig) string {
	return filepath.Join(storage.Dir(cfg), "desktop-cache.db")
}

// Store wraps WAL-mode SQLite handles for derived desktop cache tables:
// writeDB serializes writes on a single connection while readDB serves concurrent reads.
type Store struct {
	writeDB *sql.DB
	readDB  *sql.DB
	path    string
}

// OpenFromStorageConfig opens or creates desktop-cache.db under storage.Dir(cfg).
func OpenFromStorageConfig(cfg types.StorageConfig) (*Store, error) {
	return Open(DBPath(cfg))
}

func buildReadOnlyDSN(path string) string {
	sep := "?"
	if strings.Contains(path, "?") {
		sep = "&"
	}
	return path + sep + "_busy_timeout=5000&_query_only=1&_pragma=temp_store(MEMORY)&_pragma=cache_size(-16000)&_pragma=mmap_size(67108864)"
}

// Open opens or creates the SQLite cache database at path with WAL mode enabled.
func Open(path string) (*Store, error) {
	if path != ":memory:" && !strings.Contains(path, "mode=memory") {
		dir := filepath.Dir(path)
		if err := os.MkdirAll(dir, 0o700); err != nil {
			return nil, fmt.Errorf("cache mkdir %s: %w", dir, err)
		}
		if dir != "." && dir != string(filepath.Separator) {
			if err := os.Chmod(dir, 0o700); err != nil {
				return nil, fmt.Errorf("cache chmod %s: %w", dir, err)
			}
		}
	}
	writeDB, err := sql.Open("sqlite", path)
	if err != nil {
		return nil, fmt.Errorf("cache open %s: %w", path, err)
	}
	// Single writer/connection in-process avoids SQLITE_BUSY under concurrent goroutines.
	writeDB.SetMaxOpenConns(1)

	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()

	pragmas := []string{
		"PRAGMA journal_mode=WAL;",
		"PRAGMA synchronous=NORMAL;",
		"PRAGMA busy_timeout=5000;",
		"PRAGMA foreign_keys=ON;",
		"PRAGMA temp_store=MEMORY;",
		"PRAGMA cache_size=-16000;",
		"PRAGMA mmap_size=67108864;",
	}
	for _, p := range pragmas {
		if _, err := writeDB.ExecContext(ctx, p); err != nil {
			_ = writeDB.Close()
			return nil, fmt.Errorf("cache pragma %q: %w", p, err)
		}
	}

	s := &Store{writeDB: writeDB, readDB: writeDB, path: path}
	if err := s.initSchema(ctx); err != nil {
		_ = writeDB.Close()
		return nil, err
	}

	if path != ":memory:" && !strings.Contains(path, "mode=memory") {
		readDB, err := sql.Open("sqlite", buildReadOnlyDSN(path))
		if err != nil {
			_ = writeDB.Close()
			return nil, fmt.Errorf("cache open read pool %s: %w", path, err)
		}
		readDB.SetMaxOpenConns(4)
		readDB.SetMaxIdleConns(4)
		if _, err := readDB.ExecContext(ctx, "SELECT 1"); err != nil {
			_ = readDB.Close()
			_ = writeDB.Close()
			return nil, fmt.Errorf("cache read pool ping %s: %w", path, err)
		}
		s.readDB = readDB
	}
	return s, nil
}

// Path returns the filesystem path of desktop-cache.db.
func (s *Store) Path() string {
	if s == nil {
		return ""
	}
	return s.path
}

// Close closes the underlying SQLite database handles.
func (s *Store) Close() error {
	if s == nil {
		return nil
	}
	var err error
	if s.readDB != nil && s.readDB != s.writeDB {
		err = s.readDB.Close()
	}
	if s.writeDB != nil {
		if wErr := s.writeDB.Close(); err == nil {
			err = wErr
		}
	}
	return err
}

func (s *Store) initSchema(ctx context.Context) error {
	createStmts := []string{
		`CREATE TABLE IF NOT EXISTS klines (
			symbol TEXT NOT NULL,
			tf TEXT NOT NULL,
			time_sec INTEGER NOT NULL,
			open REAL NOT NULL,
			high REAL NOT NULL,
			low REAL NOT NULL,
			close REAL NOT NULL,
			volume REAL NOT NULL,
			quote_vol REAL NOT NULL DEFAULT 0,
			source TEXT NOT NULL DEFAULT '',
			PRIMARY KEY (symbol, tf, source, time_sec)
		);`,
		`CREATE TABLE IF NOT EXISTS trade_fills (
			fill_id TEXT PRIMARY KEY,
			exchange TEXT NOT NULL DEFAULT 'binance',
			order_id TEXT NOT NULL,
			symbol TEXT NOT NULL,
			side TEXT NOT NULL,
			position_side TEXT NOT NULL,
			price REAL NOT NULL,
			qty REAL NOT NULL,
			quote_qty REAL NOT NULL,
			commission REAL NOT NULL,
			commission_asset TEXT NOT NULL,
			realized_pnl REAL NOT NULL,
			time_ms INTEGER NOT NULL,
			trade_id TEXT NOT NULL DEFAULT ''
		);`,
		`CREATE TABLE IF NOT EXISTS synced_trades (
			id TEXT PRIMARY KEY,
			exchange TEXT NOT NULL DEFAULT 'binance',
			symbol TEXT NOT NULL,
			direction TEXT NOT NULL,
			position_side TEXT NOT NULL,
			margin_mode TEXT NOT NULL,
			leverage REAL NOT NULL DEFAULT 1,
			entry_price REAL NOT NULL,
			exit_price REAL NOT NULL,
			qty REAL NOT NULL,
			entry_time_ms INTEGER NOT NULL,
			exit_time_ms INTEGER NOT NULL,
			realized_pnl REAL NOT NULL,
			fee_usd REAL NOT NULL,
			funding_usd REAL NOT NULL,
			net_pnl REAL NOT NULL,
			margin REAL NOT NULL,
			liq_price REAL NOT NULL DEFAULT 0,
			status TEXT NOT NULL,
			linked_ticket_id TEXT NOT NULL DEFAULT '',
			gate_code TEXT NOT NULL DEFAULT ''
		);`,
		`CREATE TABLE IF NOT EXISTS open_positions (
			exchange TEXT NOT NULL DEFAULT 'binance',
			symbol TEXT NOT NULL,
			position_side TEXT NOT NULL,
			margin_mode TEXT NOT NULL,
			leverage REAL NOT NULL,
			qty REAL NOT NULL,
			entry_price REAL NOT NULL,
			mark_price REAL NOT NULL,
			unrealized_pnl REAL NOT NULL,
			liq_price REAL NOT NULL,
			isolated_wallet REAL NOT NULL,
			stop_loss REAL NOT NULL DEFAULT 0,
			take_profit REAL NOT NULL DEFAULT 0,
			position_value REAL NOT NULL DEFAULT 0,
			break_even_price REAL NOT NULL DEFAULT 0,
			cur_realised_pnl REAL NOT NULL DEFAULT 0,
			updated_at INTEGER NOT NULL,
			PRIMARY KEY (exchange, symbol, position_side)
		);`,
		`CREATE TABLE IF NOT EXISTS chart_drawings (
			id INTEGER PRIMARY KEY AUTOINCREMENT,
			symbol TEXT NOT NULL,
			kind TEXT NOT NULL,
			points_json TEXT NOT NULL,
			label TEXT NOT NULL DEFAULT '',
			created_at INTEGER NOT NULL,
			updated_at INTEGER NOT NULL
		);`,
		`CREATE TABLE IF NOT EXISTS account_meta (
			key TEXT PRIMARY KEY,
			value TEXT NOT NULL
		);`,
		`CREATE TABLE IF NOT EXISTS account_income (
			tran_id TEXT PRIMARY KEY,
			exchange TEXT NOT NULL DEFAULT 'binance',
			symbol TEXT NOT NULL,
			income_type TEXT NOT NULL,
			income REAL NOT NULL,
			asset TEXT NOT NULL,
			time_ms INTEGER NOT NULL
		);`,
		`CREATE TABLE IF NOT EXISTS trainer_sessions (
			id TEXT PRIMARY KEY,
			pack_id TEXT NOT NULL,
			mode TEXT NOT NULL,
			focus_bucket TEXT NOT NULL DEFAULT '',
			batch_size INTEGER NOT NULL DEFAULT 10,
			bankroll_usd REAL NOT NULL DEFAULT 100,
			default_risk_usd REAL NOT NULL DEFAULT 3,
			consecutive_a_miss INTEGER NOT NULL DEFAULT 0,
			created_at INTEGER NOT NULL,
			updated_at INTEGER NOT NULL
		);`,
		`CREATE TABLE IF NOT EXISTS trainer_attempts (
			id TEXT PRIMARY KEY,
			session_id TEXT NOT NULL,
			seq_no INTEGER NOT NULL,
			scenario_id TEXT NOT NULL,
			bucket TEXT NOT NULL,
			stage TEXT NOT NULL,
			blind_profile_json TEXT NOT NULL,
			stage1_json TEXT NOT NULL DEFAULT '',
			stage2_json TEXT NOT NULL DEFAULT '',
			commit_json TEXT NOT NULL DEFAULT '',
			process_json TEXT NOT NULL DEFAULT '',
			reveal_json TEXT NOT NULL DEFAULT '',
			contaminated INTEGER NOT NULL DEFAULT 0,
			started_at_ms INTEGER NOT NULL,
			committed_at_ms INTEGER NOT NULL DEFAULT 0,
			revealed_at_ms INTEGER NOT NULL DEFAULT 0
		);`,
		`CREATE TABLE IF NOT EXISTS trader_list_cache (
			cache_key TEXT PRIMARY KEY,
			source TEXT NOT NULL DEFAULT '',
			payload_json TEXT NOT NULL,
			fetched_at INTEGER NOT NULL
		);`,
		`CREATE TABLE IF NOT EXISTS trader_records_cache (
			trader_id TEXT PRIMARY KEY,
			source TEXT NOT NULL DEFAULT '',
			external_id TEXT NOT NULL DEFAULT '',
			payload_json TEXT NOT NULL,
			fetched_at INTEGER NOT NULL
		);`,
		`CREATE TABLE IF NOT EXISTS imported_traders (
			id TEXT PRIMARY KEY,
			nickname TEXT NOT NULL,
			profile_json TEXT NOT NULL,
			deliveries_json TEXT NOT NULL,
			created_at INTEGER NOT NULL,
			updated_at INTEGER NOT NULL
		);`,
		`CREATE TABLE IF NOT EXISTS watchlist (
			symbol TEXT PRIMARY KEY,
			tier INTEGER NOT NULL DEFAULT 1,
			note TEXT NOT NULL DEFAULT '',
			added_at INTEGER NOT NULL
		);`,
		`CREATE TABLE IF NOT EXISTS trade_journal_entries (
			subject_kind TEXT NOT NULL,
			subject_id TEXT NOT NULL,
			symbol TEXT NOT NULL DEFAULT '',
			notes TEXT NOT NULL DEFAULT '',
			checklist_json TEXT NOT NULL DEFAULT '{}',
			setup_tags_json TEXT NOT NULL DEFAULT '[]',
			mistake_tags_json TEXT NOT NULL DEFAULT '[]',
			created_at INTEGER NOT NULL,
			updated_at INTEGER NOT NULL,
			PRIMARY KEY (subject_kind, subject_id)
		);`,
	}
	for _, stmt := range createStmts {
		if _, err := s.writeDB.ExecContext(ctx, stmt); err != nil {
			return fmt.Errorf("cache init schema: %w", err)
		}
	}

	if err := s.migrateSchema(ctx); err != nil {
		return err
	}

	// Drop legacy index that duplicated PRIMARY KEY (symbol, tf, source, time_sec).
	if _, err := s.writeDB.ExecContext(ctx, `DROP INDEX IF EXISTS idx_klines_sym_tf_src_time;`); err != nil {
		return fmt.Errorf("cache drop redundant klines index: %w", err)
	}

	indexStmts := []string{
		`CREATE INDEX IF NOT EXISTS idx_klines_source_symbol ON klines(source, symbol);`,
		`CREATE INDEX IF NOT EXISTS idx_klines_sym_tf_time ON klines(symbol, tf, time_sec);`,
		`CREATE INDEX IF NOT EXISTS idx_trade_fills_sym_time ON trade_fills(symbol, time_ms);`,
		`CREATE INDEX IF NOT EXISTS idx_trade_fills_trade_id ON trade_fills(trade_id);`,
		`CREATE INDEX IF NOT EXISTS idx_trade_fills_ex_sym_time ON trade_fills(exchange, symbol, time_ms);`,
		`CREATE INDEX IF NOT EXISTS idx_trade_fills_ex_trade_id ON trade_fills(exchange, trade_id);`,
		`CREATE INDEX IF NOT EXISTS idx_trade_fills_ex_time_id ON trade_fills(exchange, time_ms, fill_id);`,
		`CREATE INDEX IF NOT EXISTS idx_synced_trades_sym_entry ON synced_trades(symbol, entry_time_ms);`,
		`CREATE INDEX IF NOT EXISTS idx_synced_trades_ex_sym_entry ON synced_trades(exchange, symbol, entry_time_ms);`,
		`CREATE INDEX IF NOT EXISTS idx_synced_trades_ex_entry_id ON synced_trades(exchange, entry_time_ms DESC, id DESC);`,
		`CREATE INDEX IF NOT EXISTS idx_chart_drawings_symbol ON chart_drawings(symbol);`,
		`CREATE INDEX IF NOT EXISTS idx_account_income_sym_time ON account_income(symbol, time_ms);`,
		`CREATE INDEX IF NOT EXISTS idx_account_income_ex_sym_time ON account_income(exchange, symbol, time_ms);`,
		`CREATE INDEX IF NOT EXISTS idx_account_income_ex_time_tran ON account_income(exchange, time_ms, tran_id);`,
		`CREATE INDEX IF NOT EXISTS idx_account_income_type_time_tran ON account_income(income_type, time_ms, tran_id);`,
		`CREATE INDEX IF NOT EXISTS idx_trainer_attempts_session_seq ON trainer_attempts(session_id, seq_no);`,
		`CREATE INDEX IF NOT EXISTS idx_trainer_attempts_scenario ON trainer_attempts(scenario_id, started_at_ms);`,
		`CREATE INDEX IF NOT EXISTS idx_trainer_attempts_started_scenario ON trainer_attempts(started_at_ms, scenario_id);`,
		`CREATE INDEX IF NOT EXISTS idx_trainer_sessions_updated_at ON trainer_sessions(updated_at DESC);`,
		`CREATE INDEX IF NOT EXISTS idx_trade_journal_updated ON trade_journal_entries(updated_at DESC);`,
	}
	for _, stmt := range indexStmts {
		if _, err := s.writeDB.ExecContext(ctx, stmt); err != nil {
			return fmt.Errorf("cache init indexes: %w", err)
		}
	}

	// Seed binance:* account meta from legacy unprefixed keys non-destructively.
	for _, legacyKey := range []string{"wallet_balance_usd", "unrealized_pnl_usd", "last_sync_at", "sync_error"} {
		if _, err := s.writeDB.ExecContext(ctx, `
			INSERT OR IGNORE INTO account_meta (key, value)
			SELECT ?, value FROM account_meta WHERE key = ?
		`, "binance:"+legacyKey, legacyKey); err != nil {
			return fmt.Errorf("cache seed account_meta %s: %w", legacyKey, err)
		}
	}
	return nil
}

type tableColInfo struct {
	name string
	pk   int
}

func (s *Store) tableColumns(ctx context.Context, table string) (map[string]tableColInfo, error) {
	rows, err := s.writeDB.QueryContext(ctx, fmt.Sprintf("PRAGMA table_info(%s);", table))
	if err != nil {
		return nil, fmt.Errorf("pragma table_info(%s): %w", table, err)
	}
	defer func() { _ = rows.Close() }()

	cols := make(map[string]tableColInfo)
	for rows.Next() {
		var (
			cid     int
			name    string
			colType string
			notNull int
			dflt    sql.NullString
			pk      int
		)
		if err := rows.Scan(&cid, &name, &colType, &notNull, &dflt, &pk); err != nil {
			return nil, fmt.Errorf("scan table_info(%s): %w", table, err)
		}
		cols[name] = tableColInfo{name: name, pk: pk}
	}
	return cols, rows.Err()
}

func (s *Store) migrateSchema(ctx context.Context) error {
	// a) klines: migrate PK to (symbol, tf, source, time_sec) if source is not part of PK.
	kCols, err := s.tableColumns(ctx, "klines")
	if err != nil {
		return err
	}
	if srcCol, ok := kCols["source"]; !ok || srcCol.pk == 0 {
		if err := s.migrateKlinesPK(ctx, ok); err != nil {
			return err
		}
	}

	// b) trade_fills, synced_trades, account_income: add exchange column if missing.
	for _, tbl := range []string{"trade_fills", "synced_trades", "account_income"} {
		cols, err := s.tableColumns(ctx, tbl)
		if err != nil {
			return err
		}
		if _, ok := cols["exchange"]; !ok {
			if _, err := s.writeDB.ExecContext(ctx, fmt.Sprintf(
				"ALTER TABLE %s ADD COLUMN exchange TEXT NOT NULL DEFAULT 'binance';", tbl,
			)); err != nil {
				return fmt.Errorf("cache migrate %s add exchange: %w", tbl, err)
			}
		}
	}

	// c) open_positions: migrate PK to (exchange, symbol, position_side).
	opCols, err := s.tableColumns(ctx, "open_positions")
	if err != nil {
		return err
	}
	if exCol, hasEx := opCols["exchange"]; !hasEx || exCol.pk == 0 {
		if err := s.migrateOpenPositionsPK(ctx, hasEx); err != nil {
			return err
		}
		opCols, err = s.tableColumns(ctx, "open_positions")
		if err != nil {
			return err
		}
	}
	// d) open_positions: add Bybit/enriched position fields non-destructively.
	for _, col := range []string{"stop_loss", "take_profit", "position_value", "break_even_price", "cur_realised_pnl"} {
		if _, ok := opCols[col]; !ok {
			if _, err := s.writeDB.ExecContext(ctx, fmt.Sprintf(
				"ALTER TABLE open_positions ADD COLUMN %s REAL NOT NULL DEFAULT 0;", col,
			)); err != nil {
				return fmt.Errorf("cache migrate open_positions add %s: %w", col, err)
			}
		}
	}
	return nil
}

func (s *Store) migrateKlinesPK(ctx context.Context, hasSource bool) error {
	tx, err := s.writeDB.BeginTx(ctx, nil)
	if err != nil {
		return fmt.Errorf("cache migrate klines begin: %w", err)
	}
	defer func() { _ = tx.Rollback() }()

	if _, err := tx.ExecContext(ctx, `
		CREATE TABLE klines_new (
			symbol TEXT NOT NULL,
			tf TEXT NOT NULL,
			time_sec INTEGER NOT NULL,
			open REAL NOT NULL,
			high REAL NOT NULL,
			low REAL NOT NULL,
			close REAL NOT NULL,
			volume REAL NOT NULL,
			quote_vol REAL NOT NULL DEFAULT 0,
			source TEXT NOT NULL DEFAULT 'binance',
			PRIMARY KEY (symbol, tf, source, time_sec)
		);
	`); err != nil {
		return fmt.Errorf("cache migrate klines create: %w", err)
	}

	copySQL := `
		INSERT INTO klines_new (symbol, tf, time_sec, open, high, low, close, volume, quote_vol, source)
		SELECT symbol, tf, time_sec, open, high, low, close, volume, quote_vol,
		       CASE WHEN source = '' THEN 'binance' ELSE source END
		FROM klines;
	`
	if !hasSource {
		copySQL = `
			INSERT INTO klines_new (symbol, tf, time_sec, open, high, low, close, volume, quote_vol, source)
			SELECT symbol, tf, time_sec, open, high, low, close, volume, quote_vol, 'binance'
			FROM klines;
		`
	}
	if _, err := tx.ExecContext(ctx, copySQL); err != nil {
		return fmt.Errorf("cache migrate klines copy: %w", err)
	}
	if _, err := tx.ExecContext(ctx, `DROP TABLE klines;`); err != nil {
		return fmt.Errorf("cache migrate klines drop: %w", err)
	}
	if _, err := tx.ExecContext(ctx, `ALTER TABLE klines_new RENAME TO klines;`); err != nil {
		return fmt.Errorf("cache migrate klines rename: %w", err)
	}
	return tx.Commit()
}

func (s *Store) migrateOpenPositionsPK(ctx context.Context, hasExchange bool) error {
	tx, err := s.writeDB.BeginTx(ctx, nil)
	if err != nil {
		return fmt.Errorf("cache migrate open_positions begin: %w", err)
	}
	defer func() { _ = tx.Rollback() }()

	if _, err := tx.ExecContext(ctx, `
		CREATE TABLE open_positions_new (
			exchange TEXT NOT NULL DEFAULT 'binance',
			symbol TEXT NOT NULL,
			position_side TEXT NOT NULL,
			margin_mode TEXT NOT NULL,
			leverage REAL NOT NULL,
			qty REAL NOT NULL,
			entry_price REAL NOT NULL,
			mark_price REAL NOT NULL,
			unrealized_pnl REAL NOT NULL,
			liq_price REAL NOT NULL,
			isolated_wallet REAL NOT NULL,
			updated_at INTEGER NOT NULL,
			PRIMARY KEY (exchange, symbol, position_side)
		);
	`); err != nil {
		return fmt.Errorf("cache migrate open_positions create: %w", err)
	}

	exExpr := "'binance'"
	if hasExchange {
		exExpr = "CASE WHEN exchange = '' THEN 'binance' ELSE exchange END"
	}
	copySQL := fmt.Sprintf(`
		INSERT OR REPLACE INTO open_positions_new (
			exchange, symbol, position_side, margin_mode, leverage, qty,
			entry_price, mark_price, unrealized_pnl, liq_price, isolated_wallet, updated_at
		)
		SELECT %s, symbol, position_side, margin_mode, leverage, qty,
			entry_price, mark_price, unrealized_pnl, liq_price, isolated_wallet, updated_at
		FROM open_positions;
	`, exExpr)
	if _, err := tx.ExecContext(ctx, copySQL); err != nil {
		return fmt.Errorf("cache migrate open_positions copy: %w", err)
	}
	if _, err := tx.ExecContext(ctx, `DROP TABLE open_positions;`); err != nil {
		return fmt.Errorf("cache migrate open_positions drop: %w", err)
	}
	if _, err := tx.ExecContext(ctx, `ALTER TABLE open_positions_new RENAME TO open_positions;`); err != nil {
		return fmt.Errorf("cache migrate open_positions rename: %w", err)
	}
	return tx.Commit()
}

// -----------------------------------------------------------------------------
// Klines
// -----------------------------------------------------------------------------

func buildKlinesUpsertSQL(rows int) string {
	var b strings.Builder
	b.WriteString(`INSERT INTO klines (symbol, tf, time_sec, open, high, low, close, volume, quote_vol, source) VALUES `)
	for i := 0; i < rows; i++ {
		if i > 0 {
			b.WriteByte(',')
		}
		b.WriteString(`(?,?,?,?,?,?,?,?,?,?)`)
	}
	b.WriteString(` ON CONFLICT(symbol, tf, source, time_sec) DO UPDATE SET
		open = excluded.open,
		high = excluded.high,
		low = excluded.low,
		close = excluded.close,
		volume = excluded.volume,
		quote_vol = excluded.quote_vol`)
	return b.String()
}

// UpsertKlines inserts or replaces candles in batched multi-row statements inside a single transaction.
func (s *Store) UpsertKlines(ctx context.Context, symbol, tf, source string, candles []types.Candle) error {
	if s == nil || len(candles) == 0 {
		return nil
	}
	valid := make([]types.Candle, 0, len(candles))
	for _, c := range candles {
		ts := normalizeSec(c.Timestamp)
		if ts <= 0 {
			continue
		}
		c.Timestamp = ts
		valid = append(valid, c)
	}
	if len(valid) == 0 {
		return nil
	}

	tx, err := s.writeDB.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer func() { _ = tx.Rollback() }()

	const maxBatchRows = 90
	var fullStmt *sql.Stmt
	if len(valid) >= maxBatchRows {
		fullStmt, err = tx.PrepareContext(ctx, buildKlinesUpsertSQL(maxBatchRows))
		if err != nil {
			return err
		}
		defer func() { _ = fullStmt.Close() }()
	}

	args := make([]any, 0, maxBatchRows*10)
	for i := 0; i < len(valid); i += maxBatchRows {
		end := i + maxBatchRows
		if end > len(valid) {
			end = len(valid)
		}
		chunk := valid[i:end]
		args = args[:0]
		for _, c := range chunk {
			args = append(args, symbol, tf, c.Timestamp, c.Open, c.High, c.Low, c.Close, c.Volume, c.QuoteVol, source)
		}
		if len(chunk) == maxBatchRows && fullStmt != nil {
			if _, err := fullStmt.ExecContext(ctx, args...); err != nil {
				return err
			}
		} else {
			if _, err := tx.ExecContext(ctx, buildKlinesUpsertSQL(len(chunk)), args...); err != nil {
				return err
			}
		}
	}
	return tx.Commit()
}

// UpsertKline inserts or updates a single candle.
func (s *Store) UpsertKline(ctx context.Context, symbol, tf, source string, c types.Candle) error {
	if s == nil {
		return nil
	}
	ts := normalizeSec(c.Timestamp)
	if ts <= 0 {
		return nil
	}
	_, err := s.writeDB.ExecContext(ctx, `
		INSERT INTO klines (symbol, tf, time_sec, open, high, low, close, volume, quote_vol, source)
		VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
		ON CONFLICT(symbol, tf, source, time_sec) DO UPDATE SET
			open = excluded.open,
			high = excluded.high,
			low = excluded.low,
			close = excluded.close,
			volume = excluded.volume,
			quote_vol = excluded.quote_vol
	`, symbol, tf, ts, c.Open, c.High, c.Low, c.Close, c.Volume, c.QuoteVol, source)
	return err
}

// GetKlinesForSource returns up to limit candles for (symbol, tf, source), strictly
// earlier than beforeSec if beforeSec > 0, sorted ascending by time_sec.
func (s *Store) GetKlinesForSource(ctx context.Context, symbol, tf, source string, limit int, beforeSec int64) ([]types.Candle, error) {
	if s == nil {
		return nil, nil
	}
	if limit <= 0 {
		limit = 300
	}
	clauses := []string{"symbol = ?", "tf = ?"}
	args := []any{symbol, tf}
	if source != "" {
		clauses = append(clauses, "source = ?")
		args = append(args, source)
	}
	if beforeSec > 0 {
		clauses = append(clauses, "time_sec < ?")
		args = append(args, beforeSec)
	}
	q := `SELECT time_sec, open, high, low, close, volume, quote_vol FROM klines WHERE ` + strings.Join(clauses, " AND ")
	if source == "" {
		q += ` GROUP BY time_sec`
	}
	q += ` ORDER BY time_sec DESC LIMIT ?`
	args = append(args, limit)

	rows, err := s.readDB.QueryContext(ctx, q, args...)
	if err != nil {
		return nil, err
	}
	defer func() { _ = rows.Close() }()
	return scanCandlesDescReversed(rows)
}

// GetKlinesUpToForSource returns up to limit candles for source with time_sec <= maxSec
// (zero-lookahead), sorted ascending by time_sec.
func (s *Store) GetKlinesUpToForSource(ctx context.Context, symbol, tf, source string, maxSec int64, limit int) ([]types.Candle, error) {
	if s == nil {
		return nil, nil
	}
	if limit <= 0 {
		limit = 300
	}
	clauses := []string{"symbol = ?", "tf = ?", "time_sec <= ?"}
	args := []any{symbol, tf, maxSec}
	if source != "" {
		clauses = append(clauses, "source = ?")
		args = append(args, source)
	}
	q := `SELECT time_sec, open, high, low, close, volume, quote_vol FROM klines WHERE ` + strings.Join(clauses, " AND ")
	if source == "" {
		q += ` GROUP BY time_sec`
	}
	q += ` ORDER BY time_sec DESC LIMIT ?`
	args = append(args, limit)

	rows, err := s.readDB.QueryContext(ctx, q, args...)
	if err != nil {
		return nil, err
	}
	defer func() { _ = rows.Close() }()
	return scanCandlesDescReversed(rows)
}

// GetKlinesRangeForSource returns all candles for source in [fromSec, toSec] inclusive,
// sorted ascending.
func (s *Store) GetKlinesRangeForSource(ctx context.Context, symbol, tf, source string, fromSec, toSec int64) ([]types.Candle, error) {
	if s == nil {
		return nil, nil
	}
	clauses := []string{"symbol = ?", "tf = ?", "time_sec >= ?", "time_sec <= ?"}
	args := []any{symbol, tf, fromSec, toSec}
	if source != "" {
		clauses = append(clauses, "source = ?")
		args = append(args, source)
	}
	q := `SELECT time_sec, open, high, low, close, volume, quote_vol FROM klines WHERE ` + strings.Join(clauses, " AND ")
	if source == "" {
		q += ` GROUP BY time_sec`
	}
	q += ` ORDER BY time_sec ASC`

	rows, err := s.readDB.QueryContext(ctx, q, args...)
	if err != nil {
		return nil, err
	}
	defer func() { _ = rows.Close() }()

	var out []types.Candle
	for rows.Next() {
		var c types.Candle
		if err := rows.Scan(&c.Timestamp, &c.Open, &c.High, &c.Low, &c.Close, &c.Volume, &c.QuoteVol); err != nil {
			return nil, err
		}
		out = append(out, c)
	}
	return out, rows.Err()
}

// LatestKlineTime returns the latest cached time_sec for (symbol, tf), or 0 if empty.
func (s *Store) LatestKlineTime(ctx context.Context, symbol, tf string) (int64, error) {
	return s.LatestKlineTimeForSource(ctx, symbol, tf, "")
}

// LatestKlineTimeForSource returns the latest cached time_sec for (symbol, tf, source), or 0 if empty.
func (s *Store) LatestKlineTimeForSource(ctx context.Context, symbol, tf, source string) (int64, error) {
	if s == nil {
		return 0, nil
	}
	var ts sql.NullInt64
	var err error
	if source != "" {
		err = s.readDB.QueryRowContext(ctx, `
			SELECT MAX(time_sec) FROM klines WHERE symbol = ? AND tf = ? AND source = ?
		`, symbol, tf, source).Scan(&ts)
	} else {
		err = s.readDB.QueryRowContext(ctx, `
			SELECT MAX(time_sec) FROM klines WHERE symbol = ? AND tf = ?
		`, symbol, tf).Scan(&ts)
	}
	if err != nil {
		return 0, err
	}
	if !ts.Valid {
		return 0, nil
	}
	return ts.Int64, nil
}

// ListCachedSymbols returns distinct symbols present in the klines cache.
func (s *Store) ListCachedSymbols(ctx context.Context) ([]string, error) {
	return s.ListCachedSymbolsForSource(ctx, "")
}

// ListCachedSymbolsForSource returns distinct symbols present in the klines cache for source.
func (s *Store) ListCachedSymbolsForSource(ctx context.Context, source string) ([]string, error) {
	if s == nil {
		return nil, nil
	}
	var (
		rows *sql.Rows
		err  error
	)
	if source != "" {
		rows, err = s.readDB.QueryContext(ctx, `SELECT DISTINCT symbol FROM klines WHERE source = ? ORDER BY symbol ASC`, source)
	} else {
		rows, err = s.readDB.QueryContext(ctx, `SELECT DISTINCT symbol FROM klines ORDER BY symbol ASC`)
	}
	if err != nil {
		return nil, err
	}
	defer func() { _ = rows.Close() }()
	var out []string
	for rows.Next() {
		var sym string
		if err := rows.Scan(&sym); err != nil {
			return nil, err
		}
		out = append(out, sym)
	}
	return out, rows.Err()
}

func scanCandlesDescReversed(rows *sql.Rows) ([]types.Candle, error) {
	var desc []types.Candle
	for rows.Next() {
		var c types.Candle
		if err := rows.Scan(&c.Timestamp, &c.Open, &c.High, &c.Low, &c.Close, &c.Volume, &c.QuoteVol); err != nil {
			return nil, err
		}
		desc = append(desc, c)
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	for i, j := 0, len(desc)-1; i < j; i, j = i+1, j-1 {
		desc[i], desc[j] = desc[j], desc[i]
	}
	return desc, nil
}

func normalizeSec(ts int64) int64 {
	if ts > 1_000_000_000_000 {
		return ts / 1000
	}
	return ts
}

// -----------------------------------------------------------------------------
// Trade fills, synced trades, open positions, income
// -----------------------------------------------------------------------------

func normalizeCacheExchange(exchange, fallback string) string {
	ex := strings.ToLower(strings.TrimSpace(exchange))
	if ex != "" {
		return ex
	}
	fb := strings.ToLower(strings.TrimSpace(fallback))
	if fb != "" {
		return fb
	}
	return "binance"
}

// SyncedTradeQuery configures optional time-window, keyset cursor, and row-limit
// bounds for ListSyncedTradesForExchange. Zero fields are ignored.
type SyncedTradeQuery struct {
	MinEntryTimeMs int64
	MaxEntryTimeMs int64
	BeforeTimeMs   int64
	BeforeID       string
	Limit          int
}

// TradeFillQuery configures optional time-window, keyset cursor, and row-limit
// bounds for ListTradeFillsForExchange. Zero fields are ignored.
type TradeFillQuery struct {
	MinTimeMs    int64
	MaxTimeMs    int64
	BeforeTimeMs int64
	BeforeFillID string
	Limit        int
	NewestFirst  bool
}

// AccountSyncBatch bundles all derived account-sync mutations for one exchange
// so PersistAccountSync commits them atomically in a single writeDB transaction.
type AccountSyncBatch struct {
	Exchange      string
	Trades        []SyncedTrade
	LinkedFills   []TradeFill
	OpenPositions []OpenPosition
	Meta          map[string]string
}

func buildTradeFillsUpsertSQL(rows int) string {
	var b strings.Builder
	b.WriteString(`INSERT INTO trade_fills (
		fill_id, exchange, order_id, symbol, side, position_side,
		price, qty, quote_qty, commission, commission_asset,
		realized_pnl, time_ms, trade_id
	) VALUES `)
	for i := 0; i < rows; i++ {
		if i > 0 {
			b.WriteByte(',')
		}
		b.WriteString(`(?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
	}
	b.WriteString(` ON CONFLICT(fill_id) DO UPDATE SET
		exchange = excluded.exchange,
		order_id = excluded.order_id,
		symbol = excluded.symbol,
		side = excluded.side,
		position_side = excluded.position_side,
		price = excluded.price,
		qty = excluded.qty,
		quote_qty = excluded.quote_qty,
		commission = excluded.commission,
		commission_asset = excluded.commission_asset,
		realized_pnl = excluded.realized_pnl,
		time_ms = excluded.time_ms,
		trade_id = excluded.trade_id`)
	return b.String()
}

func upsertTradeFillsTx(ctx context.Context, tx *sql.Tx, forcedExchange string, fills []TradeFill) error {
	if len(fills) == 0 {
		return nil
	}
	// 14 columns/row * 64 rows = 896 bind params (< 999 SQLite limit).
	const maxBatchRows = 64
	var fullStmt *sql.Stmt
	if len(fills) >= maxBatchRows {
		var err error
		fullStmt, err = tx.PrepareContext(ctx, buildTradeFillsUpsertSQL(maxBatchRows))
		if err != nil {
			return err
		}
		defer func() { _ = fullStmt.Close() }()
	}

	args := make([]any, 0, maxBatchRows*14)
	for i := 0; i < len(fills); i += maxBatchRows {
		end := i + maxBatchRows
		if end > len(fills) {
			end = len(fills)
		}
		chunk := fills[i:end]
		args = args[:0]
		for _, f := range chunk {
			ex := forcedExchange
			if ex == "" {
				ex = normalizeCacheExchange(f.Exchange, "binance")
			}
			args = append(args,
				f.FillID, ex, f.OrderID, f.Symbol, f.Side, f.PositionSide,
				f.Price, f.Qty, f.QuoteQty, f.Commission, f.CommissionAsset,
				f.RealizedPnL, f.TimeMs, f.TradeID,
			)
		}
		if len(chunk) == maxBatchRows && fullStmt != nil {
			if _, err := fullStmt.ExecContext(ctx, args...); err != nil {
				return err
			}
		} else {
			if _, err := tx.ExecContext(ctx, buildTradeFillsUpsertSQL(len(chunk)), args...); err != nil {
				return err
			}
		}
	}
	return nil
}

// UpsertTradeFillsForExchange persists or updates fills scoped to exchange in desktop-cache.db.
func (s *Store) UpsertTradeFillsForExchange(ctx context.Context, exchange string, fills []TradeFill) error {
	return s.upsertTradeFills(ctx, normalizeCacheExchange(exchange, ""), fills)
}

func (s *Store) upsertTradeFills(ctx context.Context, forcedExchange string, fills []TradeFill) error {
	if s == nil || len(fills) == 0 {
		return nil
	}
	tx, err := s.writeDB.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer func() { _ = tx.Rollback() }()

	if err := upsertTradeFillsTx(ctx, tx, forcedExchange, fills); err != nil {
		return err
	}
	return tx.Commit()
}

// DeleteFlipTradeFillsForExchange removes derived ":flip" fill rows for exchange before re-linking.
func (s *Store) DeleteFlipTradeFillsForExchange(ctx context.Context, exchange string) error {
	if s == nil {
		return nil
	}
	ex := normalizeCacheExchange(exchange, "")
	_, err := s.writeDB.ExecContext(ctx, `DELETE FROM trade_fills WHERE exchange = ? AND fill_id LIKE '%:flip'`, ex)
	return err
}

// ListTradeFillsForExchange returns cached fills for exchange ordered ascending by time_ms.
// Optional TradeFillQuery bounds time range, keyset cursor, and row limit.
func (s *Store) ListTradeFillsForExchange(ctx context.Context, exchange, symbol string, maxTimeMs int64, opts ...TradeFillQuery) ([]TradeFill, error) {
	var q TradeFillQuery
	if len(opts) > 0 {
		q = opts[0]
	}
	if q.MaxTimeMs <= 0 && maxTimeMs > 0 {
		q.MaxTimeMs = maxTimeMs
	}
	return s.listTradeFills(ctx, normalizeCacheExchange(exchange, ""), symbol, q)
}

func (s *Store) listTradeFills(ctx context.Context, exchange, symbol string, opt TradeFillQuery) ([]TradeFill, error) {
	if s == nil {
		return nil, nil
	}
	var (
		clauses []string
		args    []any
	)
	if exchange != "" {
		clauses = append(clauses, "exchange = ?")
		args = append(args, exchange)
	}
	if symbol != "" {
		clauses = append(clauses, "symbol = ?")
		args = append(args, symbol)
	}
	if opt.MinTimeMs > 0 {
		clauses = append(clauses, "time_ms >= ?")
		args = append(args, opt.MinTimeMs)
	}
	if opt.MaxTimeMs > 0 {
		clauses = append(clauses, "time_ms <= ?")
		args = append(args, opt.MaxTimeMs)
	}
	if opt.BeforeTimeMs > 0 {
		if opt.BeforeFillID != "" {
			clauses = append(clauses, "(time_ms, fill_id) < (?, ?)")
			args = append(args, opt.BeforeTimeMs, opt.BeforeFillID)
		} else {
			clauses = append(clauses, "time_ms < ?")
			args = append(args, opt.BeforeTimeMs)
		}
	}
	q := `SELECT exchange, fill_id, order_id, symbol, side, position_side, price, qty, quote_qty,
		commission, commission_asset, realized_pnl, time_ms, trade_id
		FROM trade_fills`
	if len(clauses) > 0 {
		q += " WHERE " + strings.Join(clauses, " AND ")
	}
	if opt.NewestFirst {
		q += " ORDER BY time_ms DESC, fill_id DESC"
	} else {
		q += " ORDER BY time_ms ASC, fill_id ASC"
	}
	if opt.Limit > 0 {
		q += " LIMIT ?"
		args = append(args, opt.Limit)
	}

	rows, err := s.readDB.QueryContext(ctx, q, args...)
	if err != nil {
		return nil, err
	}
	defer func() { _ = rows.Close() }()

	out := make([]TradeFill, 0)
	for rows.Next() {
		var f TradeFill
		if err := rows.Scan(
			&f.Exchange, &f.FillID, &f.OrderID, &f.Symbol, &f.Side, &f.PositionSide,
			&f.Price, &f.Qty, &f.QuoteQty, &f.Commission, &f.CommissionAsset,
			&f.RealizedPnL, &f.TimeMs, &f.TradeID,
		); err != nil {
			return nil, err
		}
		out = append(out, f)
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	if opt.NewestFirst {
		for i, j := 0, len(out)-1; i < j; i, j = i+1, j-1 {
			out[i], out[j] = out[j], out[i]
		}
	}
	return out, nil
}

// ListTradeFillsByTradeIDsForExchange returns cached fills for the given trade IDs
// on exchange, ordered ascending by time_ms, chunking IN clauses below SQLite parameter limits.
func (s *Store) ListTradeFillsByTradeIDsForExchange(ctx context.Context, exchange string, tradeIDs []string) ([]TradeFill, error) {
	if s == nil || len(tradeIDs) == 0 {
		return nil, nil
	}
	ex := normalizeCacheExchange(exchange, "")
	seen := make(map[string]struct{}, len(tradeIDs))
	uniq := make([]string, 0, len(tradeIDs))
	for _, id := range tradeIDs {
		if id == "" {
			continue
		}
		if _, ok := seen[id]; ok {
			continue
		}
		seen[id] = struct{}{}
		uniq = append(uniq, id)
	}
	if len(uniq) == 0 {
		return nil, nil
	}

	const chunkSize = 500
	out := make([]TradeFill, 0)
	for i := 0; i < len(uniq); i += chunkSize {
		end := i + chunkSize
		if end > len(uniq) {
			end = len(uniq)
		}
		chunk := uniq[i:end]
		placeholders := strings.Repeat("?,", len(chunk))
		placeholders = placeholders[:len(placeholders)-1]
		args := make([]any, 0, 1+len(chunk))
		args = append(args, ex)
		for _, id := range chunk {
			args = append(args, id)
		}
		rows, err := s.readDB.QueryContext(ctx, `
			SELECT exchange, fill_id, order_id, symbol, side, position_side, price, qty, quote_qty,
				commission, commission_asset, realized_pnl, time_ms, trade_id
			FROM trade_fills
			WHERE exchange = ? AND trade_id IN (`+placeholders+`)
			ORDER BY time_ms ASC, fill_id ASC
		`, args...)
		if err != nil {
			return nil, err
		}
		for rows.Next() {
			var f TradeFill
			if err := rows.Scan(
				&f.Exchange, &f.FillID, &f.OrderID, &f.Symbol, &f.Side, &f.PositionSide,
				&f.Price, &f.Qty, &f.QuoteQty, &f.Commission, &f.CommissionAsset,
				&f.RealizedPnL, &f.TimeMs, &f.TradeID,
			); err != nil {
				_ = rows.Close()
				return nil, err
			}
			out = append(out, f)
		}
		if err := rows.Err(); err != nil {
			_ = rows.Close()
			return nil, err
		}
		_ = rows.Close()
	}
	if len(uniq) > chunkSize {
		sort.Slice(out, func(i, j int) bool {
			if out[i].TimeMs != out[j].TimeMs {
				return out[i].TimeMs < out[j].TimeMs
			}
			return out[i].FillID < out[j].FillID
		})
	}
	return out, nil
}

// LatestFillTimeMsForExchange returns the max time_ms in trade_fills for exchange and optional symbol.
func (s *Store) LatestFillTimeMsForExchange(ctx context.Context, exchange, symbol string) (int64, error) {
	return s.latestFillTimeMs(ctx, normalizeCacheExchange(exchange, ""), symbol)
}

func (s *Store) latestFillTimeMs(ctx context.Context, exchange, symbol string) (int64, error) {
	if s == nil {
		return 0, nil
	}
	var (
		clauses []string
		args    []any
	)
	if exchange != "" {
		clauses = append(clauses, "exchange = ?")
		args = append(args, exchange)
	}
	if symbol != "" {
		clauses = append(clauses, "symbol = ?")
		args = append(args, symbol)
	}
	q := `SELECT MAX(time_ms) FROM trade_fills`
	if len(clauses) > 0 {
		q += " WHERE " + strings.Join(clauses, " AND ")
	}
	var ts sql.NullInt64
	if err := s.readDB.QueryRowContext(ctx, q, args...).Scan(&ts); err != nil {
		return 0, err
	}
	if !ts.Valid {
		return 0, nil
	}
	return ts.Int64, nil
}

// UpsertIncomeRecordsForExchange persists raw income entries scoped to exchange.
func (s *Store) UpsertIncomeRecordsForExchange(ctx context.Context, exchange string, records []IncomeRecord) error {
	return s.upsertIncomeRecords(ctx, normalizeCacheExchange(exchange, ""), records)
}

func (s *Store) upsertIncomeRecords(ctx context.Context, forcedExchange string, recs []IncomeRecord) error {
	if s == nil || len(recs) == 0 {
		return nil
	}
	tx, err := s.writeDB.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer func() { _ = tx.Rollback() }()

	stmt, err := tx.PrepareContext(ctx, `
		INSERT INTO account_income (tran_id, exchange, symbol, income_type, income, asset, time_ms)
		VALUES (?, ?, ?, ?, ?, ?, ?)
		ON CONFLICT(tran_id) DO UPDATE SET
			exchange = excluded.exchange,
			symbol = excluded.symbol,
			income_type = excluded.income_type,
			income = excluded.income,
			asset = excluded.asset,
			time_ms = excluded.time_ms
	`)
	if err != nil {
		return err
	}
	defer func() { _ = stmt.Close() }()

	for _, r := range recs {
		ex := forcedExchange
		if ex == "" {
			ex = normalizeCacheExchange(r.Exchange, "binance")
		}
		if _, err := stmt.ExecContext(ctx, r.TranID, ex, r.Symbol, r.IncomeType, r.Income, r.Asset, r.TimeMs); err != nil {
			return err
		}
	}
	return tx.Commit()
}

// ListIncomeRecordsForExchange returns cached income records for exchange (and optional symbol)
// ordered ascending by time_ms.
func (s *Store) ListIncomeRecordsForExchange(ctx context.Context, exchange, symbol string) ([]IncomeRecord, error) {
	if s == nil {
		return nil, nil
	}
	ex := normalizeCacheExchange(exchange, "")
	var (
		rows *sql.Rows
		err  error
	)
	if symbol != "" {
		rows, err = s.readDB.QueryContext(ctx, `
			SELECT exchange, tran_id, symbol, income_type, income, asset, time_ms
			FROM account_income WHERE exchange = ? AND symbol = ? ORDER BY time_ms ASC, tran_id ASC
		`, ex, symbol)
	} else {
		rows, err = s.readDB.QueryContext(ctx, `
			SELECT exchange, tran_id, symbol, income_type, income, asset, time_ms
			FROM account_income WHERE exchange = ? ORDER BY time_ms ASC, tran_id ASC
		`, ex)
	}
	if err != nil {
		return nil, err
	}
	defer func() { _ = rows.Close() }()
	var out []IncomeRecord
	for rows.Next() {
		var r IncomeRecord
		if err := rows.Scan(&r.Exchange, &r.TranID, &r.Symbol, &r.IncomeType, &r.Income, &r.Asset, &r.TimeMs); err != nil {
			return nil, err
		}
		out = append(out, r)
	}
	return out, rows.Err()
}

// LatestIncomeTimeMsForExchange returns the max time_ms in account_income for exchange.
func (s *Store) LatestIncomeTimeMsForExchange(ctx context.Context, exchange string) (int64, error) {
	if s == nil {
		return 0, nil
	}
	ex := normalizeCacheExchange(exchange, "")
	var ts sql.NullInt64
	if err := s.readDB.QueryRowContext(ctx, `SELECT MAX(time_ms) FROM account_income WHERE exchange = ?`, ex).Scan(&ts); err != nil {
		return 0, err
	}
	if !ts.Valid {
		return 0, nil
	}
	return ts.Int64, nil
}

func buildSyncedTradesInsertSQL(rows int) string {
	var b strings.Builder
	b.WriteString(`INSERT INTO synced_trades (
		id, exchange, symbol, direction, position_side, margin_mode, leverage,
		entry_price, exit_price, qty, entry_time_ms, exit_time_ms,
		realized_pnl, fee_usd, funding_usd, net_pnl, margin, liq_price,
		status, linked_ticket_id, gate_code
	) VALUES `)
	for i := 0; i < rows; i++ {
		if i > 0 {
			b.WriteByte(',')
		}
		b.WriteString(`(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
	}
	return b.String()
}

func replaceSyncedTradesTx(ctx context.Context, tx *sql.Tx, ex string, trades []SyncedTrade) error {
	if _, err := tx.ExecContext(ctx, `DELETE FROM synced_trades WHERE exchange = ?`, ex); err != nil {
		return err
	}
	if len(trades) == 0 {
		return nil
	}
	// 21 columns/row * 45 rows = 945 bind params (< 999 SQLite limit).
	const maxBatchRows = 45
	var fullStmt *sql.Stmt
	if len(trades) >= maxBatchRows {
		var err error
		fullStmt, err = tx.PrepareContext(ctx, buildSyncedTradesInsertSQL(maxBatchRows))
		if err != nil {
			return err
		}
		defer func() { _ = fullStmt.Close() }()
	}

	args := make([]any, 0, maxBatchRows*21)
	for i := 0; i < len(trades); i += maxBatchRows {
		end := i + maxBatchRows
		if end > len(trades) {
			end = len(trades)
		}
		chunk := trades[i:end]
		args = args[:0]
		for _, t := range chunk {
			args = append(args,
				t.ID, ex, t.Symbol, t.Direction, t.PositionSide, t.MarginMode, t.Leverage,
				t.EntryPrice, t.ExitPrice, t.Qty, t.EntryTimeMs, t.ExitTimeMs,
				t.RealizedPnL, t.FeeUSD, t.FundingUSD, t.NetPnL, t.Margin, t.LiqPrice,
				t.Status, t.LinkedTicketID, t.GateCode,
			)
		}
		if len(chunk) == maxBatchRows && fullStmt != nil {
			if _, err := fullStmt.ExecContext(ctx, args...); err != nil {
				return err
			}
		} else {
			if _, err := tx.ExecContext(ctx, buildSyncedTradesInsertSQL(len(chunk)), args...); err != nil {
				return err
			}
		}
	}
	return nil
}

// ReplaceSyncedTradesForExchange atomically replaces synced_trades rows belonging to exchange.
func (s *Store) ReplaceSyncedTradesForExchange(ctx context.Context, exchange string, trades []SyncedTrade) error {
	if s == nil {
		return nil
	}
	ex := normalizeCacheExchange(exchange, "")
	tx, err := s.writeDB.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer func() { _ = tx.Rollback() }()

	if err := replaceSyncedTradesTx(ctx, tx, ex, trades); err != nil {
		return err
	}
	return tx.Commit()
}

// ListSyncedTrades returns synced trades ordered newest-first by entry_time_ms.
func (s *Store) ListSyncedTrades(ctx context.Context, symbol string) ([]SyncedTrade, error) {
	return s.listSyncedTrades(ctx, "", symbol, SyncedTradeQuery{})
}

// ListSyncedTradesForExchange returns synced trades for exchange ordered newest-first by entry_time_ms.
// Optional SyncedTradeQuery bounds time range, keyset cursor, and row limit.
func (s *Store) ListSyncedTradesForExchange(ctx context.Context, exchange, symbol string, opts ...SyncedTradeQuery) ([]SyncedTrade, error) {
	var opt SyncedTradeQuery
	if len(opts) > 0 {
		opt = opts[0]
	}
	return s.listSyncedTrades(ctx, normalizeCacheExchange(exchange, ""), symbol, opt)
}

// ListSyncedTradesForExchanges returns synced trades matching any exchange in exchanges,
// ordered newest-first by entry_time_ms. Optional SyncedTradeQuery bounds time range,
// keyset cursor, and row limit.
func (s *Store) ListSyncedTradesForExchanges(ctx context.Context, exchanges []string, symbol string, opts ...SyncedTradeQuery) ([]SyncedTrade, error) {
	if s == nil {
		return nil, nil
	}
	var opt SyncedTradeQuery
	if len(opts) > 0 {
		opt = opts[0]
	}
	seen := make(map[string]bool, len(exchanges))
	normEx := make([]string, 0, len(exchanges))
	for _, raw := range exchanges {
		ex := strings.ToLower(strings.TrimSpace(raw))
		if ex == "" || seen[ex] {
			continue
		}
		seen[ex] = true
		normEx = append(normEx, ex)
	}
	if len(normEx) == 0 {
		return s.listSyncedTrades(ctx, "", symbol, opt)
	}
	if len(normEx) == 1 {
		return s.listSyncedTrades(ctx, normEx[0], symbol, opt)
	}

	placeholders := make([]string, len(normEx))
	args := make([]any, 0, len(normEx)+6)
	for i, ex := range normEx {
		placeholders[i] = "?"
		args = append(args, ex)
	}
	clauses := []string{"exchange IN (" + strings.Join(placeholders, ",") + ")"}
	if symbol != "" {
		clauses = append(clauses, "symbol = ?")
		args = append(args, symbol)
	}
	if opt.MinEntryTimeMs > 0 {
		clauses = append(clauses, "entry_time_ms >= ?")
		args = append(args, opt.MinEntryTimeMs)
	}
	if opt.MaxEntryTimeMs > 0 {
		clauses = append(clauses, "entry_time_ms <= ?")
		args = append(args, opt.MaxEntryTimeMs)
	}
	if opt.BeforeTimeMs > 0 {
		if opt.BeforeID != "" {
			clauses = append(clauses, "(entry_time_ms, id) < (?, ?)")
			args = append(args, opt.BeforeTimeMs, opt.BeforeID)
		} else {
			clauses = append(clauses, "entry_time_ms < ?")
			args = append(args, opt.BeforeTimeMs)
		}
	}
	q := `SELECT exchange, id, symbol, direction, position_side, margin_mode, leverage,
		entry_price, exit_price, qty, entry_time_ms, exit_time_ms,
		realized_pnl, fee_usd, funding_usd, net_pnl, margin, liq_price,
		status, linked_ticket_id, gate_code
		FROM synced_trades WHERE ` + strings.Join(clauses, " AND ") + `
		ORDER BY entry_time_ms DESC, id DESC`
	if opt.Limit > 0 {
		q += " LIMIT ?"
		args = append(args, opt.Limit)
	}

	rows, err := s.readDB.QueryContext(ctx, q, args...)
	if err != nil {
		return nil, err
	}
	defer func() { _ = rows.Close() }()

	return scanSyncedTrades(rows)
}

// UpsertImportedSyncedTrades inserts deduplicated personal CSV-imported trades into
// synced_trades with exchange = ImportedExchangeSource ("imported"). Existing rows
// (including any live exchange-synced fills) are never overwritten.
func (s *Store) UpsertImportedSyncedTrades(ctx context.Context, trades []SyncedTrade) (inserted int, duplicates int, err error) {
	if s == nil || len(trades) == 0 {
		return 0, 0, nil
	}
	tx, err := s.writeDB.BeginTx(ctx, nil)
	if err != nil {
		return 0, 0, err
	}
	defer func() { _ = tx.Rollback() }()

	stmt, err := tx.PrepareContext(ctx, `
		INSERT OR IGNORE INTO synced_trades (
			id, exchange, symbol, direction, position_side, margin_mode, leverage,
			entry_price, exit_price, qty, entry_time_ms, exit_time_ms,
			realized_pnl, fee_usd, funding_usd, net_pnl, margin, liq_price,
			status, linked_ticket_id, gate_code
		) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
	`)
	if err != nil {
		return 0, 0, err
	}
	defer func() { _ = stmt.Close() }()

	for _, t := range trades {
		res, execErr := stmt.ExecContext(ctx,
			t.ID, ImportedExchangeSource, t.Symbol, t.Direction, t.PositionSide, t.MarginMode, t.Leverage,
			t.EntryPrice, t.ExitPrice, t.Qty, t.EntryTimeMs, t.ExitTimeMs,
			t.RealizedPnL, t.FeeUSD, t.FundingUSD, t.NetPnL, t.Margin, t.LiqPrice,
			t.Status, t.LinkedTicketID, t.GateCode,
		)
		if execErr != nil {
			return 0, 0, execErr
		}
		affected, _ := res.RowsAffected()
		if affected > 0 {
			inserted++
		} else {
			duplicates++
		}
	}
	if err := tx.Commit(); err != nil {
		return 0, 0, err
	}
	return inserted, duplicates, nil
}

func (s *Store) listSyncedTrades(ctx context.Context, exchange, symbol string, opt SyncedTradeQuery) ([]SyncedTrade, error) {
	if s == nil {
		return nil, nil
	}
	var (
		clauses []string
		args    []any
	)
	if exchange != "" {
		clauses = append(clauses, "exchange = ?")
		args = append(args, exchange)
	}
	if symbol != "" {
		clauses = append(clauses, "symbol = ?")
		args = append(args, symbol)
	}
	if opt.MinEntryTimeMs > 0 {
		clauses = append(clauses, "entry_time_ms >= ?")
		args = append(args, opt.MinEntryTimeMs)
	}
	if opt.MaxEntryTimeMs > 0 {
		clauses = append(clauses, "entry_time_ms <= ?")
		args = append(args, opt.MaxEntryTimeMs)
	}
	if opt.BeforeTimeMs > 0 {
		if opt.BeforeID != "" {
			clauses = append(clauses, "(entry_time_ms, id) < (?, ?)")
			args = append(args, opt.BeforeTimeMs, opt.BeforeID)
		} else {
			clauses = append(clauses, "entry_time_ms < ?")
			args = append(args, opt.BeforeTimeMs)
		}
	}
	q := `SELECT exchange, id, symbol, direction, position_side, margin_mode, leverage,
		entry_price, exit_price, qty, entry_time_ms, exit_time_ms,
		realized_pnl, fee_usd, funding_usd, net_pnl, margin, liq_price,
		status, linked_ticket_id, gate_code
		FROM synced_trades`
	if len(clauses) > 0 {
		q += " WHERE " + strings.Join(clauses, " AND ")
	}
	q += " ORDER BY entry_time_ms DESC, id DESC"
	if opt.Limit > 0 {
		q += " LIMIT ?"
		args = append(args, opt.Limit)
	}

	rows, err := s.readDB.QueryContext(ctx, q, args...)
	if err != nil {
		return nil, err
	}
	defer func() { _ = rows.Close() }()

	return scanSyncedTrades(rows)
}

func scanSyncedTrades(rows *sql.Rows) ([]SyncedTrade, error) {
	out := make([]SyncedTrade, 0)
	for rows.Next() {
		var t SyncedTrade
		if err := rows.Scan(
			&t.Exchange, &t.ID, &t.Symbol, &t.Direction, &t.PositionSide, &t.MarginMode, &t.Leverage,
			&t.EntryPrice, &t.ExitPrice, &t.Qty, &t.EntryTimeMs, &t.ExitTimeMs,
			&t.RealizedPnL, &t.FeeUSD, &t.FundingUSD, &t.NetPnL, &t.Margin, &t.LiqPrice,
			&t.Status, &t.LinkedTicketID, &t.GateCode,
		); err != nil {
			return nil, err
		}
		out = append(out, t)
	}
	return out, rows.Err()
}

// ListOpenSyncedTradesForExchange returns synced trades with status='open' for exchange.
func (s *Store) ListOpenSyncedTradesForExchange(ctx context.Context, exchange string) ([]SyncedTrade, error) {
	if s == nil {
		return nil, nil
	}
	ex := normalizeCacheExchange(exchange, "")
	rows, err := s.readDB.QueryContext(ctx, `
		SELECT exchange, id, symbol, direction, position_side, margin_mode, leverage,
			entry_price, exit_price, qty, entry_time_ms, exit_time_ms,
			realized_pnl, fee_usd, funding_usd, net_pnl, margin, liq_price,
			status, linked_ticket_id, gate_code
		FROM synced_trades
		WHERE exchange = ? AND status = 'open'
		ORDER BY entry_time_ms DESC, id DESC
	`, ex)
	if err != nil {
		return nil, err
	}
	defer func() { _ = rows.Close() }()
	return scanSyncedTrades(rows)
}

// ListSyncedTradesByLinkedTicketsForExchange returns synced trades linked to any of ticketIDs.
func (s *Store) ListSyncedTradesByLinkedTicketsForExchange(ctx context.Context, exchange string, ticketIDs []string) ([]SyncedTrade, error) {
	if s == nil || len(ticketIDs) == 0 {
		return nil, nil
	}
	ex := normalizeCacheExchange(exchange, "")
	seen := make(map[string]struct{}, len(ticketIDs))
	uniq := make([]string, 0, len(ticketIDs))
	for _, id := range ticketIDs {
		if id == "" {
			continue
		}
		if _, ok := seen[id]; ok {
			continue
		}
		seen[id] = struct{}{}
		uniq = append(uniq, id)
	}
	if len(uniq) == 0 {
		return nil, nil
	}

	const chunkSize = 500
	out := make([]SyncedTrade, 0)
	for i := 0; i < len(uniq); i += chunkSize {
		end := i + chunkSize
		if end > len(uniq) {
			end = len(uniq)
		}
		chunk := uniq[i:end]
		placeholders := strings.Repeat("?,", len(chunk))
		placeholders = placeholders[:len(placeholders)-1]
		args := make([]any, 0, 1+len(chunk))
		args = append(args, ex)
		for _, id := range chunk {
			args = append(args, id)
		}
		rows, err := s.readDB.QueryContext(ctx, `
			SELECT exchange, id, symbol, direction, position_side, margin_mode, leverage,
				entry_price, exit_price, qty, entry_time_ms, exit_time_ms,
				realized_pnl, fee_usd, funding_usd, net_pnl, margin, liq_price,
				status, linked_ticket_id, gate_code
			FROM synced_trades
			WHERE exchange = ? AND linked_ticket_id IN (`+placeholders+`)
			ORDER BY entry_time_ms DESC, id DESC
		`, args...)
		if err != nil {
			return nil, err
		}
		part, err := scanSyncedTrades(rows)
		_ = rows.Close()
		if err != nil {
			return nil, err
		}
		out = append(out, part...)
	}
	return out, nil
}

// ListSyncedTradeSymbolsForExchange returns distinct symbols present in synced_trades for exchange.
func (s *Store) ListSyncedTradeSymbolsForExchange(ctx context.Context, exchange string) ([]string, error) {
	if s == nil {
		return nil, nil
	}
	ex := normalizeCacheExchange(exchange, "")
	rows, err := s.readDB.QueryContext(ctx, `
		SELECT DISTINCT symbol FROM synced_trades WHERE exchange = ? ORDER BY symbol ASC
	`, ex)
	if err != nil {
		return nil, err
	}
	defer func() { _ = rows.Close() }()
	var out []string
	for rows.Next() {
		var sym string
		if err := rows.Scan(&sym); err != nil {
			return nil, err
		}
		out = append(out, sym)
	}
	return out, rows.Err()
}

func buildOpenPositionsInsertSQL(rows int) string {
	var b strings.Builder
	b.WriteString(`INSERT INTO open_positions (
		exchange, symbol, position_side, margin_mode, leverage, qty,
		entry_price, mark_price, unrealized_pnl, liq_price, isolated_wallet,
		stop_loss, take_profit, position_value, break_even_price, cur_realised_pnl,
		updated_at
	) VALUES `)
	for i := 0; i < rows; i++ {
		if i > 0 {
			b.WriteByte(',')
		}
		b.WriteString(`(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
	}
	return b.String()
}

func replaceOpenPositionsTx(ctx context.Context, tx *sql.Tx, forcedExchange string, positions []OpenPosition) error {
	if _, err := tx.ExecContext(ctx, `DELETE FROM open_positions WHERE exchange = ?`, forcedExchange); err != nil {
		return err
	}
	if len(positions) == 0 {
		return nil
	}
	// 17 columns/row * 50 rows = 850 bind params (< 999 SQLite limit).
	const maxBatchRows = 50
	var fullStmt *sql.Stmt
	if len(positions) >= maxBatchRows {
		var err error
		fullStmt, err = tx.PrepareContext(ctx, buildOpenPositionsInsertSQL(maxBatchRows))
		if err != nil {
			return err
		}
		defer func() { _ = fullStmt.Close() }()
	}

	args := make([]any, 0, maxBatchRows*17)
	for i := 0; i < len(positions); i += maxBatchRows {
		end := i + maxBatchRows
		if end > len(positions) {
			end = len(positions)
		}
		chunk := positions[i:end]
		args = args[:0]
		for _, p := range chunk {
			args = append(args,
				forcedExchange, p.Symbol, p.PositionSide, p.MarginMode, p.Leverage, p.Qty,
				p.EntryPrice, p.MarkPrice, p.UnrealizedPnL, p.LiqPrice, p.IsolatedWallet,
				p.StopLoss, p.TakeProfit, p.PositionValue, p.BreakEvenPrice, p.CurRealisedPnL,
				p.UpdatedAt,
			)
		}
		if len(chunk) == maxBatchRows && fullStmt != nil {
			if _, err := fullStmt.ExecContext(ctx, args...); err != nil {
				return err
			}
		} else {
			if _, err := tx.ExecContext(ctx, buildOpenPositionsInsertSQL(len(chunk)), args...); err != nil {
				return err
			}
		}
	}
	return nil
}

func upsertAccountMetaTx(ctx context.Context, tx *sql.Tx, meta map[string]string) error {
	if len(meta) == 0 {
		return nil
	}
	keys := make([]string, 0, len(meta))
	for k := range meta {
		keys = append(keys, k)
	}
	sort.Strings(keys)

	stmt, err := tx.PrepareContext(ctx, `
		INSERT INTO account_meta (key, value) VALUES (?, ?)
		ON CONFLICT(key) DO UPDATE SET value = excluded.value
	`)
	if err != nil {
		return err
	}
	defer func() { _ = stmt.Close() }()

	for _, k := range keys {
		if _, err := stmt.ExecContext(ctx, k, meta[k]); err != nil {
			return err
		}
	}
	return nil
}

// PersistAccountSync executes synced trade replacement, flip-fill deletion,
// batched fill upserts, open position replacement, and account_meta updates
// atomically inside a single writeDB transaction.
func (s *Store) PersistAccountSync(ctx context.Context, batch AccountSyncBatch) error {
	if s == nil {
		return nil
	}
	ex := normalizeCacheExchange(batch.Exchange, "")
	tx, err := s.writeDB.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer func() { _ = tx.Rollback() }()

	if err := replaceSyncedTradesTx(ctx, tx, ex, batch.Trades); err != nil {
		return err
	}
	if len(batch.LinkedFills) > 0 {
		if _, err := tx.ExecContext(ctx, `DELETE FROM trade_fills WHERE exchange = ? AND fill_id LIKE '%:flip'`, ex); err != nil {
			return err
		}
		if err := upsertTradeFillsTx(ctx, tx, ex, batch.LinkedFills); err != nil {
			return err
		}
	}
	if err := replaceOpenPositionsTx(ctx, tx, ex, batch.OpenPositions); err != nil {
		return err
	}
	if err := upsertAccountMetaTx(ctx, tx, batch.Meta); err != nil {
		return err
	}
	return tx.Commit()
}

// ReplaceOpenPositionsForExchange atomically replaces open_positions rows belonging to exchange.
func (s *Store) ReplaceOpenPositionsForExchange(ctx context.Context, exchange string, positions []OpenPosition) error {
	return s.replaceOpenPositions(ctx, normalizeCacheExchange(exchange, ""), positions)
}

func (s *Store) replaceOpenPositions(ctx context.Context, forcedExchange string, positions []OpenPosition) error {
	if s == nil {
		return nil
	}
	tx, err := s.writeDB.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer func() { _ = tx.Rollback() }()

	if err := replaceOpenPositionsTx(ctx, tx, forcedExchange, positions); err != nil {
		return err
	}
	return tx.Commit()
}

// ListOpenPositions returns all cached open positions ordered by symbol.
func (s *Store) ListOpenPositions(ctx context.Context) ([]OpenPosition, error) {
	return s.listOpenPositions(ctx, "")
}

// ListOpenPositionsForExchange returns cached open positions for exchange ordered by symbol.
func (s *Store) ListOpenPositionsForExchange(ctx context.Context, exchange string) ([]OpenPosition, error) {
	return s.listOpenPositions(ctx, normalizeCacheExchange(exchange, ""))
}

func (s *Store) listOpenPositions(ctx context.Context, exchange string) ([]OpenPosition, error) {
	if s == nil {
		return nil, nil
	}
	var (
		rows *sql.Rows
		err  error
	)
	if exchange != "" {
		rows, err = s.readDB.QueryContext(ctx, `
			SELECT exchange, symbol, position_side, margin_mode, leverage, qty,
				entry_price, mark_price, unrealized_pnl, liq_price, isolated_wallet,
				stop_loss, take_profit, position_value, break_even_price, cur_realised_pnl,
				updated_at
			FROM open_positions
			WHERE exchange = ?
			ORDER BY symbol ASC, position_side ASC
		`, exchange)
	} else {
		rows, err = s.readDB.QueryContext(ctx, `
			SELECT exchange, symbol, position_side, margin_mode, leverage, qty,
				entry_price, mark_price, unrealized_pnl, liq_price, isolated_wallet,
				stop_loss, take_profit, position_value, break_even_price, cur_realised_pnl,
				updated_at
			FROM open_positions
			ORDER BY exchange ASC, symbol ASC, position_side ASC
		`)
	}
	if err != nil {
		return nil, err
	}
	defer func() { _ = rows.Close() }()

	out := make([]OpenPosition, 0)
	for rows.Next() {
		var p OpenPosition
		if err := rows.Scan(
			&p.Exchange, &p.Symbol, &p.PositionSide, &p.MarginMode, &p.Leverage, &p.Qty,
			&p.EntryPrice, &p.MarkPrice, &p.UnrealizedPnL, &p.LiqPrice, &p.IsolatedWallet,
			&p.StopLoss, &p.TakeProfit, &p.PositionValue, &p.BreakEvenPrice, &p.CurRealisedPnL,
			&p.UpdatedAt,
		); err != nil {
			return nil, err
		}
		out = append(out, p)
	}
	return out, rows.Err()
}

// -----------------------------------------------------------------------------
// Chart drawings
// -----------------------------------------------------------------------------

// CreateDrawing inserts a new chart drawing and returns it with its assigned ID.
func (s *Store) CreateDrawing(ctx context.Context, d ChartDrawing) (ChartDrawing, error) {
	if s == nil {
		return d, fmt.Errorf("cache store is nil")
	}
	if d.Points == nil {
		d.Points = []ChartDrawingPoint{}
	}
	now := time.Now().Unix()
	if d.CreatedAt <= 0 {
		d.CreatedAt = now
	}
	if d.UpdatedAt <= 0 {
		d.UpdatedAt = now
	}
	ptsJSON, err := json.Marshal(d.Points)
	if err != nil {
		return d, err
	}
	res, err := s.writeDB.ExecContext(ctx, `
		INSERT INTO chart_drawings (symbol, kind, points_json, label, created_at, updated_at)
		VALUES (?, ?, ?, ?, ?, ?)
	`, d.Symbol, d.Kind, string(ptsJSON), d.Label, d.CreatedAt, d.UpdatedAt)
	if err != nil {
		return d, err
	}
	id, err := res.LastInsertId()
	if err != nil {
		return d, err
	}
	d.ID = id
	return d, nil
}

// UpdateDrawing updates the anchor points (and optional label) of a persisted drawing.
func (s *Store) UpdateDrawing(ctx context.Context, id int64, points []ChartDrawingPoint, label *string) (ChartDrawing, error) {
	if s == nil {
		return ChartDrawing{}, fmt.Errorf("cache store is nil")
	}
	if points == nil {
		points = []ChartDrawingPoint{}
	}
	ptsJSON, err := json.Marshal(points)
	if err != nil {
		return ChartDrawing{}, err
	}
	now := time.Now().Unix()

	var res sql.Result
	if label != nil {
		res, err = s.writeDB.ExecContext(ctx, `
			UPDATE chart_drawings
			SET points_json = ?, label = ?, updated_at = ?
			WHERE id = ?
		`, string(ptsJSON), *label, now, id)
	} else {
		res, err = s.writeDB.ExecContext(ctx, `
			UPDATE chart_drawings
			SET points_json = ?, updated_at = ?
			WHERE id = ?
		`, string(ptsJSON), now, id)
	}
	if err != nil {
		return ChartDrawing{}, err
	}
	affected, err := res.RowsAffected()
	if err != nil {
		return ChartDrawing{}, err
	}
	if affected == 0 {
		return ChartDrawing{}, sql.ErrNoRows
	}

	var (
		d          ChartDrawing
		rawPtsJSON string
	)
	err = s.writeDB.QueryRowContext(ctx, `
		SELECT id, symbol, kind, points_json, label, created_at, updated_at
		FROM chart_drawings
		WHERE id = ?
	`, id).Scan(&d.ID, &d.Symbol, &d.Kind, &rawPtsJSON, &d.Label, &d.CreatedAt, &d.UpdatedAt)
	if err != nil {
		return ChartDrawing{}, err
	}
	d.Points = []ChartDrawingPoint{}
	_ = json.Unmarshal([]byte(rawPtsJSON), &d.Points)
	if d.Points == nil {
		d.Points = []ChartDrawingPoint{}
	}
	return d, nil
}

// ListDrawings returns drawings for symbol. When maxTimeSec > 0 (zero-lookahead replay),
// only drawings whose points ALL satisfy point.Time <= maxTimeSec are returned.
func (s *Store) ListDrawings(ctx context.Context, symbol string, maxTimeSec int64) ([]ChartDrawing, error) {
	if s == nil {
		return []ChartDrawing{}, nil
	}
	var (
		rows *sql.Rows
		err  error
	)
	if symbol != "" {
		rows, err = s.readDB.QueryContext(ctx, `
			SELECT id, symbol, kind, points_json, label, created_at, updated_at
			FROM chart_drawings
			WHERE symbol = ?
			ORDER BY id ASC
		`, symbol)
	} else {
		rows, err = s.readDB.QueryContext(ctx, `
			SELECT id, symbol, kind, points_json, label, created_at, updated_at
			FROM chart_drawings
			ORDER BY id ASC
		`)
	}
	if err != nil {
		return nil, err
	}
	defer func() { _ = rows.Close() }()

	out := make([]ChartDrawing, 0)
	for rows.Next() {
		var (
			d       ChartDrawing
			ptsJSON string
		)
		if err := rows.Scan(&d.ID, &d.Symbol, &d.Kind, &ptsJSON, &d.Label, &d.CreatedAt, &d.UpdatedAt); err != nil {
			return nil, err
		}
		d.Points = []ChartDrawingPoint{}
		_ = json.Unmarshal([]byte(ptsJSON), &d.Points)
		if d.Points == nil {
			d.Points = []ChartDrawingPoint{}
		}
		if maxTimeSec > 0 && !drawingAllPointsAtOrBefore(d, maxTimeSec) {
			continue
		}
		out = append(out, d)
	}
	return out, rows.Err()
}

func drawingAllPointsAtOrBefore(d ChartDrawing, maxTimeSec int64) bool {
	if len(d.Points) == 0 {
		return d.CreatedAt <= maxTimeSec
	}
	for _, p := range d.Points {
		if p.Time > maxTimeSec {
			return false
		}
	}
	return true
}

// DeleteDrawing deletes a single drawing by ID.
func (s *Store) DeleteDrawing(ctx context.Context, id int64) error {
	if s == nil {
		return nil
	}
	_, err := s.writeDB.ExecContext(ctx, `DELETE FROM chart_drawings WHERE id = ?`, id)
	return err
}

// DeleteDrawingsForSymbol deletes all drawings for a symbol.
func (s *Store) DeleteDrawingsForSymbol(ctx context.Context, symbol string) error {
	if s == nil {
		return nil
	}
	_, err := s.writeDB.ExecContext(ctx, `DELETE FROM chart_drawings WHERE symbol = ?`, symbol)
	return err
}

// -----------------------------------------------------------------------------
// Account meta
// -----------------------------------------------------------------------------

// SetAccountMeta sets a key/value pair in account_meta.
func (s *Store) SetAccountMeta(ctx context.Context, key, value string) error {
	if s == nil {
		return nil
	}
	_, err := s.writeDB.ExecContext(ctx, `
		INSERT INTO account_meta (key, value) VALUES (?, ?)
		ON CONFLICT(key) DO UPDATE SET value = excluded.value
	`, key, value)
	return err
}

// DeleteAccountMeta removes a key from account_meta.
func (s *Store) DeleteAccountMeta(ctx context.Context, key string) error {
	if s == nil {
		return nil
	}
	_, err := s.writeDB.ExecContext(ctx, `DELETE FROM account_meta WHERE key = ?`, key)
	return err
}

// GetAllAccountMeta returns all key/value entries in account_meta.
func (s *Store) GetAllAccountMeta(ctx context.Context) (map[string]string, error) {
	out := make(map[string]string)
	if s == nil {
		return out, nil
	}
	rows, err := s.readDB.QueryContext(ctx, `SELECT key, value FROM account_meta`)
	if err != nil {
		return nil, err
	}
	defer func() { _ = rows.Close() }()
	for rows.Next() {
		var k, v string
		if err := rows.Scan(&k, &v); err != nil {
			return nil, err
		}
		out[k] = v
	}
	return out, rows.Err()
}

// SetExchangeMeta writes an exchange-scoped entry under "<exchange>:<key>" in account_meta.
func (s *Store) SetExchangeMeta(ctx context.Context, exchange, key, value string) error {
	if s == nil {
		return nil
	}
	ex := normalizeCacheExchange(exchange, "")
	return s.SetAccountMeta(ctx, ex+":"+key, value)
}

// GetAllExchangeMeta returns exchange-scoped meta keyed by unprefixed key
// (e.g. "wallet_balance_usd", "unrealized_pnl_usd", "last_sync_at", "sync_error"),
// falling back to legacy unprefixed account keys when exchange is "binance".
func (s *Store) GetAllExchangeMeta(ctx context.Context, exchange string) (map[string]string, error) {
	out := make(map[string]string)
	if s == nil {
		return out, nil
	}
	ex := normalizeCacheExchange(exchange, "")
	if ex == "binance" {
		legacyRows, err := s.readDB.QueryContext(ctx, `
			SELECT key, value FROM account_meta
			WHERE instr(key, ':') = 0 AND substr(key, 1, 8) != 'setting_'
		`)
		if err != nil {
			return nil, err
		}
		for legacyRows.Next() {
			var k, v string
			if err := legacyRows.Scan(&k, &v); err != nil {
				_ = legacyRows.Close()
				return nil, err
			}
			out[k] = v
		}
		if err := legacyRows.Err(); err != nil {
			_ = legacyRows.Close()
			return nil, err
		}
		_ = legacyRows.Close()
	}

	prefix := ex + ":"
	rows, err := s.readDB.QueryContext(ctx, `
		SELECT key, value FROM account_meta
		WHERE substr(key, 1, ?) = ?
	`, len(prefix), prefix)
	if err != nil {
		return nil, err
	}
	defer func() { _ = rows.Close() }()
	for rows.Next() {
		var k, v string
		if err := rows.Scan(&k, &v); err != nil {
			return nil, err
		}
		out[strings.TrimPrefix(k, prefix)] = v
	}
	return out, rows.Err()
}
