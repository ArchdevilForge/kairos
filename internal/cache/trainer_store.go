package cache

import (
	"context"
	"database/sql"
	"fmt"
	"time"
)

// TrainerSessionRow is the isolated SQLite persistence row for a double-blind training session.
type TrainerSessionRow struct {
	ID               string
	PackID           string
	Mode             string
	FocusBucket      string
	BatchSize        int
	BankrollUSD      float64
	DefaultRiskUSD   float64
	ConsecutiveAMiss int
	CreatedAt        int64
	UpdatedAt        int64
}

// TrainerAttemptRow is the isolated SQLite persistence row for one double-blind drill attempt.
type TrainerAttemptRow struct {
	ID               string
	SessionID        string
	SeqNo            int
	ScenarioID       string
	Bucket           string
	Stage            string
	BlindProfileJSON string
	Stage1JSON       string
	Stage2JSON       string
	CommitJSON       string
	ProcessJSON      string
	RevealJSON       string
	Contaminated     bool
	StartedAtMs      int64
	CommittedAtMs    int64
	RevealedAtMs     int64
}

// UpsertTrainerSession saves or updates a training session row.
func (s *Store) UpsertTrainerSession(ctx context.Context, row TrainerSessionRow) error {
	if s == nil || s.writeDB == nil {
		return nil
	}
	_, err := s.writeDB.ExecContext(ctx, `
		INSERT INTO trainer_sessions (
			id, pack_id, mode, focus_bucket, batch_size, bankroll_usd, default_risk_usd,
			consecutive_a_miss, created_at, updated_at
		) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
		ON CONFLICT(id) DO UPDATE SET
			consecutive_a_miss = excluded.consecutive_a_miss,
			updated_at = excluded.updated_at
	`, row.ID, row.PackID, row.Mode, row.FocusBucket, row.BatchSize, row.BankrollUSD, row.DefaultRiskUSD,
		row.ConsecutiveAMiss, row.CreatedAt, row.UpdatedAt)
	return err
}

// GetTrainerSession fetches a single training session by ID.
func (s *Store) GetTrainerSession(ctx context.Context, id string) (TrainerSessionRow, bool, error) {
	if s == nil || s.readDB == nil {
		return TrainerSessionRow{}, false, nil
	}
	var r TrainerSessionRow
	err := s.readDB.QueryRowContext(ctx, `
		SELECT id, pack_id, mode, focus_bucket, batch_size, bankroll_usd, default_risk_usd,
		       consecutive_a_miss, created_at, updated_at
		FROM trainer_sessions WHERE id = ?
	`, id).Scan(&r.ID, &r.PackID, &r.Mode, &r.FocusBucket, &r.BatchSize, &r.BankrollUSD, &r.DefaultRiskUSD,
		&r.ConsecutiveAMiss, &r.CreatedAt, &r.UpdatedAt)
	if err == sql.ErrNoRows {
		return TrainerSessionRow{}, false, nil
	}
	if err != nil {
		return TrainerSessionRow{}, false, err
	}
	return r, true, nil
}

// ListTrainerSessions lists recent training sessions ordered newest first.
func (s *Store) ListTrainerSessions(ctx context.Context, limit int) ([]TrainerSessionRow, error) {
	if s == nil || s.readDB == nil {
		return nil, nil
	}
	if limit <= 0 {
		limit = 20
	}
	rows, err := s.readDB.QueryContext(ctx, `
		SELECT id, pack_id, mode, focus_bucket, batch_size, bankroll_usd, default_risk_usd,
		       consecutive_a_miss, created_at, updated_at
		FROM trainer_sessions ORDER BY updated_at DESC LIMIT ?
	`, limit)
	if err != nil {
		return nil, err
	}
	defer func() { _ = rows.Close() }()
	var out []TrainerSessionRow
	for rows.Next() {
		var r TrainerSessionRow
		if err := rows.Scan(&r.ID, &r.PackID, &r.Mode, &r.FocusBucket, &r.BatchSize, &r.BankrollUSD, &r.DefaultRiskUSD,
			&r.ConsecutiveAMiss, &r.CreatedAt, &r.UpdatedAt); err != nil {
			return nil, err
		}
		out = append(out, r)
	}
	return out, rows.Err()
}

// UpsertTrainerAttempt saves or updates one training attempt row.
func (s *Store) UpsertTrainerAttempt(ctx context.Context, row TrainerAttemptRow) error {
	if s == nil || s.writeDB == nil {
		return nil
	}
	contam := 0
	if row.Contaminated {
		contam = 1
	}
	_, err := s.writeDB.ExecContext(ctx, `
		INSERT INTO trainer_attempts (
			id, session_id, seq_no, scenario_id, bucket, stage, blind_profile_json,
			stage1_json, stage2_json, commit_json, process_json, reveal_json,
			contaminated, started_at_ms, committed_at_ms, revealed_at_ms
		) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
		ON CONFLICT(id) DO UPDATE SET
			stage = excluded.stage,
			stage1_json = excluded.stage1_json,
			stage2_json = excluded.stage2_json,
			commit_json = excluded.commit_json,
			process_json = excluded.process_json,
			reveal_json = excluded.reveal_json,
			contaminated = excluded.contaminated,
			committed_at_ms = excluded.committed_at_ms,
			revealed_at_ms = excluded.revealed_at_ms
	`, row.ID, row.SessionID, row.SeqNo, row.ScenarioID, row.Bucket, row.Stage, row.BlindProfileJSON,
		row.Stage1JSON, row.Stage2JSON, row.CommitJSON, row.ProcessJSON, row.RevealJSON,
		contam, row.StartedAtMs, row.CommittedAtMs, row.RevealedAtMs)
	return err
}

// UpdateTrainerAttemptContaminated atomically toggles the contaminated flag on an attempt row
// without overwriting stage or JSON payload columns.
func (s *Store) UpdateTrainerAttemptContaminated(ctx context.Context, id string, contaminated bool) error {
	if s == nil || s.writeDB == nil {
		return nil
	}
	contam := 0
	if contaminated {
		contam = 1
	}
	res, err := s.writeDB.ExecContext(ctx, `UPDATE trainer_attempts SET contaminated = ? WHERE id = ?`, contam, id)
	if err != nil {
		return err
	}
	n, err := res.RowsAffected()
	if err == nil && n == 0 {
		return fmt.Errorf("attempt %q not found", id)
	}
	return nil
}

// GetTrainerAttempt fetches one attempt by ID.
func (s *Store) GetTrainerAttempt(ctx context.Context, id string) (TrainerAttemptRow, bool, error) {
	if s == nil || s.readDB == nil {
		return TrainerAttemptRow{}, false, nil
	}
	var r TrainerAttemptRow
	var contam int
	err := s.readDB.QueryRowContext(ctx, `
		SELECT id, session_id, seq_no, scenario_id, bucket, stage, blind_profile_json,
		       stage1_json, stage2_json, commit_json, process_json, reveal_json,
		       contaminated, started_at_ms, committed_at_ms, revealed_at_ms
		FROM trainer_attempts WHERE id = ?
	`, id).Scan(&r.ID, &r.SessionID, &r.SeqNo, &r.ScenarioID, &r.Bucket, &r.Stage, &r.BlindProfileJSON,
		&r.Stage1JSON, &r.Stage2JSON, &r.CommitJSON, &r.ProcessJSON, &r.RevealJSON,
		&contam, &r.StartedAtMs, &r.CommittedAtMs, &r.RevealedAtMs)
	if err == sql.ErrNoRows {
		return TrainerAttemptRow{}, false, nil
	}
	if err != nil {
		return TrainerAttemptRow{}, false, err
	}
	r.Contaminated = contam != 0
	return r, true, nil
}

// ListTrainerAttempts lists all attempts in a session ordered by seq_no ascending.
func (s *Store) ListTrainerAttempts(ctx context.Context, sessionID string) ([]TrainerAttemptRow, error) {
	if s == nil || s.readDB == nil {
		return nil, nil
	}
	rows, err := s.readDB.QueryContext(ctx, `
		SELECT id, session_id, seq_no, scenario_id, bucket, stage, blind_profile_json,
		       stage1_json, stage2_json, commit_json, process_json, reveal_json,
		       contaminated, started_at_ms, committed_at_ms, revealed_at_ms
		FROM trainer_attempts WHERE session_id = ? ORDER BY seq_no ASC
	`, sessionID)
	if err != nil {
		return nil, fmt.Errorf("list trainer attempts: %w", err)
	}
	defer func() { _ = rows.Close() }()
	var out []TrainerAttemptRow
	for rows.Next() {
		var r TrainerAttemptRow
		var contam int
		if err := rows.Scan(&r.ID, &r.SessionID, &r.SeqNo, &r.ScenarioID, &r.Bucket, &r.Stage, &r.BlindProfileJSON,
			&r.Stage1JSON, &r.Stage2JSON, &r.CommitJSON, &r.ProcessJSON, &r.RevealJSON,
			&contam, &r.StartedAtMs, &r.CommittedAtMs, &r.RevealedAtMs); err != nil {
			return nil, err
		}
		r.Contaminated = contam != 0
		out = append(out, r)
	}
	return out, rows.Err()
}

// RecentTrainerScenarioIDs returns scenario IDs seen within the last `days` days (for 14-day dedup).
func (s *Store) RecentTrainerScenarioIDs(ctx context.Context, days int) (map[string]bool, error) {
	out := make(map[string]bool)
	if s == nil || s.readDB == nil || days <= 0 {
		return out, nil
	}
	cutoffMs := (sqlNowUnix() - int64(days)*86400) * 1000
	rows, err := s.readDB.QueryContext(ctx, `
		SELECT DISTINCT scenario_id FROM trainer_attempts WHERE started_at_ms >= ?
	`, cutoffMs)
	if err != nil {
		return out, err
	}
	defer func() { _ = rows.Close() }()
	for rows.Next() {
		var id string
		if err := rows.Scan(&id); err == nil {
			out[id] = true
		}
	}
	return out, rows.Err()
}

func sqlNowUnix() int64 {
	return time.Now().Unix()
}
