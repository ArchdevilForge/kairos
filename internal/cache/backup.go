package cache

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
)

const (
	// BackupSchemaVersion is the current JSON schema version for workspace backups.
	BackupSchemaVersion = 1
	// BackupModeMerge upserts backup records without deleting existing records.
	BackupModeMerge = "merge"
	// BackupModeReplace clears user-authored tables before inserting backup records.
	BackupModeReplace = "replace"
)

// BackupImportedTrader is the JSON representation of an imported_traders row.
type BackupImportedTrader struct {
	ID             string `json:"id"`
	Nickname       string `json:"nickname"`
	ProfileJSON    string `json:"profile_json"`
	DeliveriesJSON string `json:"deliveries_json"`
	CreatedAt      int64  `json:"created_at"`
	UpdatedAt      int64  `json:"updated_at"`
}

// BackupTrainerSession is the JSON representation of a trainer_sessions row.
type BackupTrainerSession struct {
	ID               string  `json:"id"`
	PackID           string  `json:"pack_id"`
	Mode             string  `json:"mode"`
	FocusBucket      string  `json:"focus_bucket"`
	BatchSize        int     `json:"batch_size"`
	BankrollUSD      float64 `json:"bankroll_usd"`
	DefaultRiskUSD   float64 `json:"default_risk_usd"`
	ConsecutiveAMiss int     `json:"consecutive_a_miss"`
	CreatedAt        int64   `json:"created_at"`
	UpdatedAt        int64   `json:"updated_at"`
}

// BackupTrainerAttempt is the JSON representation of a trainer_attempts row.
type BackupTrainerAttempt struct {
	ID               string `json:"id"`
	SessionID        string `json:"session_id"`
	SeqNo            int    `json:"seq_no"`
	ScenarioID       string `json:"scenario_id"`
	Bucket           string `json:"bucket"`
	Stage            string `json:"stage"`
	BlindProfileJSON string `json:"blind_profile_json"`
	Stage1JSON       string `json:"stage1_json"`
	Stage2JSON       string `json:"stage2_json"`
	CommitJSON       string `json:"commit_json"`
	ProcessJSON      string `json:"process_json"`
	RevealJSON       string `json:"reveal_json"`
	Contaminated     bool   `json:"contaminated"`
	StartedAtMs      int64  `json:"started_at_ms"`
	CommittedAtMs    int64  `json:"committed_at_ms"`
	RevealedAtMs     int64  `json:"revealed_at_ms"`
}

// UserDataBackup holds all user-authored SQLite tables exported by backup endpoints.
// Regenerable caches (klines, trade_fills, synced_trades, open_positions, account_income,
// trader_list_cache, trader_records_cache) and account_meta are intentionally excluded.
type UserDataBackup struct {
	ChartDrawings   []ChartDrawing         `json:"chart_drawings"`
	ImportedTraders []BackupImportedTrader `json:"imported_traders"`
	TrainerSessions []BackupTrainerSession `json:"trainer_sessions"`
	TrainerAttempts []BackupTrainerAttempt `json:"trainer_attempts"`
}

// BackupTableCounts reports record counts per user-authored SQLite table.
type BackupTableCounts struct {
	ChartDrawings   int `json:"chart_drawings"`
	ImportedTraders int `json:"imported_traders"`
	TrainerSessions int `json:"trainer_sessions"`
	TrainerAttempts int `json:"trainer_attempts"`
}

// Counts returns the per-table record counts for this backup payload.
func (b UserDataBackup) Counts() BackupTableCounts {
	return BackupTableCounts{
		ChartDrawings:   len(b.ChartDrawings),
		ImportedTraders: len(b.ImportedTraders),
		TrainerSessions: len(b.TrainerSessions),
		TrainerAttempts: len(b.TrainerAttempts),
	}
}

// ExportUserData reads all user-authored SQLite tables without touching market caches or secrets.
func (s *Store) ExportUserData(ctx context.Context) (UserDataBackup, error) {
	out := UserDataBackup{
		ChartDrawings:   []ChartDrawing{},
		ImportedTraders: []BackupImportedTrader{},
		TrainerSessions: []BackupTrainerSession{},
		TrainerAttempts: []BackupTrainerAttempt{},
	}
	if s == nil || s.readDB == nil {
		return out, nil
	}

	// 1. chart_drawings
	drawRows, err := s.readDB.QueryContext(ctx, `
		SELECT id, symbol, kind, points_json, label, created_at, updated_at
		FROM chart_drawings
		ORDER BY id ASC
	`)
	if err != nil {
		return out, fmt.Errorf("backup export chart_drawings: %w", err)
	}
	for drawRows.Next() {
		var d ChartDrawing
		var pointsJSON string
		if err := drawRows.Scan(&d.ID, &d.Symbol, &d.Kind, &pointsJSON, &d.Label, &d.CreatedAt, &d.UpdatedAt); err != nil {
			_ = drawRows.Close()
			return out, fmt.Errorf("backup scan chart_drawings: %w", err)
		}
		if err := json.Unmarshal([]byte(pointsJSON), &d.Points); err != nil {
			d.Points = []ChartDrawingPoint{}
		}
		if d.Points == nil {
			d.Points = []ChartDrawingPoint{}
		}
		out.ChartDrawings = append(out.ChartDrawings, d)
	}
	if err := drawRows.Err(); err != nil {
		_ = drawRows.Close()
		return out, fmt.Errorf("backup iterate chart_drawings: %w", err)
	}
	_ = drawRows.Close()

	// 2. imported_traders
	traderRows, err := s.readDB.QueryContext(ctx, `
		SELECT id, nickname, profile_json, deliveries_json, created_at, updated_at
		FROM imported_traders
		ORDER BY created_at ASC, id ASC
	`)
	if err != nil {
		return out, fmt.Errorf("backup export imported_traders: %w", err)
	}
	for traderRows.Next() {
		var r BackupImportedTrader
		if err := traderRows.Scan(&r.ID, &r.Nickname, &r.ProfileJSON, &r.DeliveriesJSON, &r.CreatedAt, &r.UpdatedAt); err != nil {
			_ = traderRows.Close()
			return out, fmt.Errorf("backup scan imported_traders: %w", err)
		}
		out.ImportedTraders = append(out.ImportedTraders, r)
	}
	if err := traderRows.Err(); err != nil {
		_ = traderRows.Close()
		return out, fmt.Errorf("backup iterate imported_traders: %w", err)
	}
	_ = traderRows.Close()

	// 3. trainer_sessions
	sessRows, err := s.readDB.QueryContext(ctx, `
		SELECT id, pack_id, mode, focus_bucket, batch_size, bankroll_usd, default_risk_usd,
		       consecutive_a_miss, created_at, updated_at
		FROM trainer_sessions
		ORDER BY created_at ASC, id ASC
	`)
	if err != nil {
		return out, fmt.Errorf("backup export trainer_sessions: %w", err)
	}
	for sessRows.Next() {
		var r BackupTrainerSession
		if err := sessRows.Scan(
			&r.ID, &r.PackID, &r.Mode, &r.FocusBucket, &r.BatchSize,
			&r.BankrollUSD, &r.DefaultRiskUSD, &r.ConsecutiveAMiss,
			&r.CreatedAt, &r.UpdatedAt,
		); err != nil {
			_ = sessRows.Close()
			return out, fmt.Errorf("backup scan trainer_sessions: %w", err)
		}
		out.TrainerSessions = append(out.TrainerSessions, r)
	}
	if err := sessRows.Err(); err != nil {
		_ = sessRows.Close()
		return out, fmt.Errorf("backup iterate trainer_sessions: %w", err)
	}
	_ = sessRows.Close()

	// 4. trainer_attempts
	attemptRows, err := s.readDB.QueryContext(ctx, `
		SELECT id, session_id, seq_no, scenario_id, bucket, stage, blind_profile_json,
		       stage1_json, stage2_json, commit_json, process_json, reveal_json,
		       contaminated, started_at_ms, committed_at_ms, revealed_at_ms
		FROM trainer_attempts
		ORDER BY started_at_ms ASC, id ASC
	`)
	if err != nil {
		return out, fmt.Errorf("backup export trainer_attempts: %w", err)
	}
	for attemptRows.Next() {
		var r BackupTrainerAttempt
		var contam int
		if err := attemptRows.Scan(
			&r.ID, &r.SessionID, &r.SeqNo, &r.ScenarioID, &r.Bucket, &r.Stage,
			&r.BlindProfileJSON, &r.Stage1JSON, &r.Stage2JSON, &r.CommitJSON,
			&r.ProcessJSON, &r.RevealJSON, &contam, &r.StartedAtMs,
			&r.CommittedAtMs, &r.RevealedAtMs,
		); err != nil {
			_ = attemptRows.Close()
			return out, fmt.Errorf("backup scan trainer_attempts: %w", err)
		}
		r.Contaminated = contam != 0
		out.TrainerAttempts = append(out.TrainerAttempts, r)
	}
	if err := attemptRows.Err(); err != nil {
		_ = attemptRows.Close()
		return out, fmt.Errorf("backup iterate trainer_attempts: %w", err)
	}
	_ = attemptRows.Close()

	return out, nil
}

// ImportUserData restores user-authored SQLite tables inside a single transaction.
// On any validation or SQL error, the entire transaction is rolled back cleanly.
func (s *Store) ImportUserData(ctx context.Context, mode string, data UserDataBackup) (BackupTableCounts, error) {
	var counts BackupTableCounts
	if s == nil || s.writeDB == nil {
		return counts, errors.New("cache store is not initialized")
	}

	normalizedMode := strings.ToLower(strings.TrimSpace(mode))
	if normalizedMode == "" {
		normalizedMode = BackupModeMerge
	}
	if normalizedMode != BackupModeMerge && normalizedMode != BackupModeReplace {
		return counts, fmt.Errorf("invalid backup import mode %q: expected %q or %q", mode, BackupModeMerge, BackupModeReplace)
	}

	tx, err := s.writeDB.BeginTx(ctx, nil)
	if err != nil {
		return counts, fmt.Errorf("backup import begin tx: %w", err)
	}
	defer func() {
		_ = tx.Rollback()
	}()

	if normalizedMode == BackupModeReplace {
		for _, table := range []string{"chart_drawings", "imported_traders", "trainer_sessions", "trainer_attempts"} {
			if _, err := tx.ExecContext(ctx, "DELETE FROM "+table); err != nil {
				return counts, fmt.Errorf("backup import clear %s: %w", table, err)
			}
		}
	}

	// 1. chart_drawings
	for i, d := range data.ChartDrawings {
		symbol := strings.TrimSpace(d.Symbol)
		kind := strings.TrimSpace(d.Kind)
		if symbol == "" || kind == "" {
			return counts, fmt.Errorf("chart_drawings[%d]: symbol and kind are required", i)
		}
		pts := d.Points
		if pts == nil {
			pts = []ChartDrawingPoint{}
		}
		pointsBytes, err := json.Marshal(pts)
		if err != nil {
			return counts, fmt.Errorf("chart_drawings[%d]: marshal points: %w", i, err)
		}
		if d.ID > 0 {
			if _, err := tx.ExecContext(ctx, `
				INSERT INTO chart_drawings (id, symbol, kind, points_json, label, created_at, updated_at)
				VALUES (?, ?, ?, ?, ?, ?, ?)
				ON CONFLICT(id) DO UPDATE SET
					symbol = excluded.symbol,
					kind = excluded.kind,
					points_json = excluded.points_json,
					label = excluded.label,
					created_at = excluded.created_at,
					updated_at = excluded.updated_at
			`, d.ID, symbol, kind, string(pointsBytes), d.Label, d.CreatedAt, d.UpdatedAt); err != nil {
				return counts, fmt.Errorf("chart_drawings[%d]: upsert: %w", i, err)
			}
		} else {
			if _, err := tx.ExecContext(ctx, `
				INSERT INTO chart_drawings (symbol, kind, points_json, label, created_at, updated_at)
				VALUES (?, ?, ?, ?, ?, ?)
			`, symbol, kind, string(pointsBytes), d.Label, d.CreatedAt, d.UpdatedAt); err != nil {
				return counts, fmt.Errorf("chart_drawings[%d]: insert: %w", i, err)
			}
		}
		counts.ChartDrawings++
	}

	// 2. imported_traders
	for i, r := range data.ImportedTraders {
		id := strings.TrimSpace(r.ID)
		nickname := strings.TrimSpace(r.Nickname)
		if id == "" || nickname == "" {
			return counts, fmt.Errorf("imported_traders[%d]: id and nickname are required", i)
		}
		if _, err := tx.ExecContext(ctx, `
			INSERT INTO imported_traders (id, nickname, profile_json, deliveries_json, created_at, updated_at)
			VALUES (?, ?, ?, ?, ?, ?)
			ON CONFLICT(id) DO UPDATE SET
				nickname = excluded.nickname,
				profile_json = excluded.profile_json,
				deliveries_json = excluded.deliveries_json,
				created_at = excluded.created_at,
				updated_at = excluded.updated_at
		`, id, nickname, r.ProfileJSON, r.DeliveriesJSON, r.CreatedAt, r.UpdatedAt); err != nil {
			return counts, fmt.Errorf("imported_traders[%d]: upsert: %w", i, err)
		}
		counts.ImportedTraders++
	}

	// 3. trainer_sessions
	for i, r := range data.TrainerSessions {
		id := strings.TrimSpace(r.ID)
		if id == "" || strings.TrimSpace(r.PackID) == "" || strings.TrimSpace(r.Mode) == "" {
			return counts, fmt.Errorf("trainer_sessions[%d]: id, pack_id, and mode are required", i)
		}
		if _, err := tx.ExecContext(ctx, `
			INSERT INTO trainer_sessions (
				id, pack_id, mode, focus_bucket, batch_size, bankroll_usd, default_risk_usd,
				consecutive_a_miss, created_at, updated_at
			) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
			ON CONFLICT(id) DO UPDATE SET
				pack_id = excluded.pack_id,
				mode = excluded.mode,
				focus_bucket = excluded.focus_bucket,
				batch_size = excluded.batch_size,
				bankroll_usd = excluded.bankroll_usd,
				default_risk_usd = excluded.default_risk_usd,
				consecutive_a_miss = excluded.consecutive_a_miss,
				created_at = excluded.created_at,
				updated_at = excluded.updated_at
		`, id, r.PackID, r.Mode, r.FocusBucket, r.BatchSize, r.BankrollUSD, r.DefaultRiskUSD,
			r.ConsecutiveAMiss, r.CreatedAt, r.UpdatedAt); err != nil {
			return counts, fmt.Errorf("trainer_sessions[%d]: upsert: %w", i, err)
		}
		counts.TrainerSessions++
	}

	// 4. trainer_attempts
	for i, r := range data.TrainerAttempts {
		id := strings.TrimSpace(r.ID)
		if id == "" || strings.TrimSpace(r.SessionID) == "" || strings.TrimSpace(r.ScenarioID) == "" {
			return counts, fmt.Errorf("trainer_attempts[%d]: id, session_id, and scenario_id are required", i)
		}
		contam := 0
		if r.Contaminated {
			contam = 1
		}
		if _, err := tx.ExecContext(ctx, `
			INSERT INTO trainer_attempts (
				id, session_id, seq_no, scenario_id, bucket, stage, blind_profile_json,
				stage1_json, stage2_json, commit_json, process_json, reveal_json,
				contaminated, started_at_ms, committed_at_ms, revealed_at_ms
			) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
			ON CONFLICT(id) DO UPDATE SET
				session_id = excluded.session_id,
				seq_no = excluded.seq_no,
				scenario_id = excluded.scenario_id,
				bucket = excluded.bucket,
				stage = excluded.stage,
				blind_profile_json = excluded.blind_profile_json,
				stage1_json = excluded.stage1_json,
				stage2_json = excluded.stage2_json,
				commit_json = excluded.commit_json,
				process_json = excluded.process_json,
				reveal_json = excluded.reveal_json,
				contaminated = excluded.contaminated,
				started_at_ms = excluded.started_at_ms,
				committed_at_ms = excluded.committed_at_ms,
				revealed_at_ms = excluded.revealed_at_ms
		`, id, r.SessionID, r.SeqNo, r.ScenarioID, r.Bucket, r.Stage, r.BlindProfileJSON,
			r.Stage1JSON, r.Stage2JSON, r.CommitJSON, r.ProcessJSON, r.RevealJSON,
			contam, r.StartedAtMs, r.CommittedAtMs, r.RevealedAtMs); err != nil {
			return counts, fmt.Errorf("trainer_attempts[%d]: upsert: %w", i, err)
		}
		counts.TrainerAttempts++
	}

	if err := tx.Commit(); err != nil {
		return counts, fmt.Errorf("backup import commit tx: %w", err)
	}
	return counts, nil
}
