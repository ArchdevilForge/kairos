package cache

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"strings"
	"time"
)

// PriceAlert is a server-backed user price crossing alert evaluated in memory on live ticks.
type PriceAlert struct {
	ID              int64   `json:"id"`
	Symbol          string  `json:"symbol"`
	Condition       string  `json:"condition"` // cross_above | cross_below
	TargetPrice     float64 `json:"target_price"`
	Mode            string  `json:"mode"` // one_shot | cooldown
	CooldownSec     int64   `json:"cooldown_sec"`
	Active          bool    `json:"active"`
	Note            string  `json:"note,omitempty"`
	LastTriggeredAt int64   `json:"last_triggered_at"`
	TriggerCount    int64   `json:"trigger_count"`
	CreatedAt       int64   `json:"created_at"`
	UpdatedAt       int64   `json:"updated_at"`
}

// PriceAlertUpdate specifies optional fields to patch on an existing price alert.
type PriceAlertUpdate struct {
	Condition   *string
	TargetPrice *float64
	Mode        *string
	CooldownSec *int64
	Active      *bool
	Note        *string
}

// ListPriceAlerts returns all price alerts, optionally filtered by canonical symbol.
func (s *Store) ListPriceAlerts(ctx context.Context, symbol string) ([]PriceAlert, error) {
	if s == nil || s.readDB == nil {
		return []PriceAlert{}, nil
	}
	var (
		rows *sql.Rows
		err  error
	)
	if strings.TrimSpace(symbol) != "" {
		rows, err = s.readDB.QueryContext(ctx, `
			SELECT id, symbol, condition, target_price, mode, cooldown_sec, active, note,
			       last_triggered_at, trigger_count, created_at, updated_at
			FROM price_alerts
			WHERE symbol = ?
			ORDER BY id DESC
		`, strings.TrimSpace(symbol))
	} else {
		rows, err = s.readDB.QueryContext(ctx, `
			SELECT id, symbol, condition, target_price, mode, cooldown_sec, active, note,
			       last_triggered_at, trigger_count, created_at, updated_at
			FROM price_alerts
			ORDER BY id DESC
		`)
	}
	if err != nil {
		return nil, err
	}
	defer func() { _ = rows.Close() }()

	out := make([]PriceAlert, 0)
	for rows.Next() {
		var (
			a         PriceAlert
			activeInt int
		)
		if err := rows.Scan(
			&a.ID,
			&a.Symbol,
			&a.Condition,
			&a.TargetPrice,
			&a.Mode,
			&a.CooldownSec,
			&activeInt,
			&a.Note,
			&a.LastTriggeredAt,
			&a.TriggerCount,
			&a.CreatedAt,
			&a.UpdatedAt,
		); err != nil {
			return nil, err
		}
		a.Active = activeInt != 0
		out = append(out, a)
	}
	return out, rows.Err()
}

// CreatePriceAlert inserts a new price alert and returns it with its assigned ID.
func (s *Store) CreatePriceAlert(ctx context.Context, a PriceAlert) (PriceAlert, error) {
	if s == nil || s.writeDB == nil {
		return a, errors.New("cache store unavailable")
	}
	now := time.Now().Unix()
	if a.Mode == "" {
		a.Mode = "one_shot"
	}
	if a.CooldownSec <= 0 {
		a.CooldownSec = 300
	}
	if a.CreatedAt <= 0 {
		a.CreatedAt = now
	}
	if a.UpdatedAt <= 0 {
		a.UpdatedAt = now
	}
	activeInt := 0
	if a.Active {
		activeInt = 1
	}
	res, err := s.writeDB.ExecContext(ctx, `
		INSERT INTO price_alerts (
			symbol, condition, target_price, mode, cooldown_sec, active, note,
			last_triggered_at, trigger_count, created_at, updated_at
		) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
	`,
		a.Symbol,
		a.Condition,
		a.TargetPrice,
		a.Mode,
		a.CooldownSec,
		activeInt,
		a.Note,
		a.LastTriggeredAt,
		a.TriggerCount,
		a.CreatedAt,
		a.UpdatedAt,
	)
	if err != nil {
		return a, err
	}
	id, err := res.LastInsertId()
	if err != nil {
		return a, err
	}
	a.ID = id
	return a, nil
}

// UpdatePriceAlert patches fields on an existing price alert and returns the updated record.
func (s *Store) UpdatePriceAlert(ctx context.Context, id int64, patch PriceAlertUpdate) (PriceAlert, error) {
	if s == nil || s.writeDB == nil {
		return PriceAlert{}, errors.New("cache store unavailable")
	}
	now := time.Now().Unix()
	clauses := make([]string, 0, 7)
	args := make([]any, 0, 8)

	if patch.Condition != nil {
		clauses = append(clauses, "condition = ?")
		args = append(args, *patch.Condition)
	}
	if patch.TargetPrice != nil {
		clauses = append(clauses, "target_price = ?")
		args = append(args, *patch.TargetPrice)
	}
	if patch.Mode != nil {
		clauses = append(clauses, "mode = ?")
		args = append(args, *patch.Mode)
	}
	if patch.CooldownSec != nil {
		clauses = append(clauses, "cooldown_sec = ?")
		args = append(args, *patch.CooldownSec)
	}
	if patch.Active != nil {
		v := 0
		if *patch.Active {
			v = 1
		}
		clauses = append(clauses, "active = ?")
		args = append(args, v)
	}
	if patch.Note != nil {
		clauses = append(clauses, "note = ?")
		args = append(args, *patch.Note)
	}
	clauses = append(clauses, "updated_at = ?")
	args = append(args, now, id)

	res, err := s.writeDB.ExecContext(
		ctx,
		"UPDATE price_alerts SET "+strings.Join(clauses, ", ")+" WHERE id = ?",
		args...,
	)
	if err != nil {
		return PriceAlert{}, err
	}
	affected, err := res.RowsAffected()
	if err != nil {
		return PriceAlert{}, err
	}
	if affected == 0 {
		return PriceAlert{}, sql.ErrNoRows
	}

	var (
		a         PriceAlert
		activeInt int
	)
	err = s.writeDB.QueryRowContext(ctx, `
		SELECT id, symbol, condition, target_price, mode, cooldown_sec, active, note,
		       last_triggered_at, trigger_count, created_at, updated_at
		FROM price_alerts
		WHERE id = ?
	`, id).Scan(
		&a.ID,
		&a.Symbol,
		&a.Condition,
		&a.TargetPrice,
		&a.Mode,
		&a.CooldownSec,
		&activeInt,
		&a.Note,
		&a.LastTriggeredAt,
		&a.TriggerCount,
		&a.CreatedAt,
		&a.UpdatedAt,
	)
	if err != nil {
		return PriceAlert{}, fmt.Errorf("reload price_alert %d: %w", id, err)
	}
	a.Active = activeInt != 0
	return a, nil
}

// RecordPriceAlertTriggered persists trigger count, timestamp, and optional one-shot deactivation.
func (s *Store) RecordPriceAlertTriggered(ctx context.Context, id int64, triggeredAt int64, deactivate bool) error {
	if s == nil || s.writeDB == nil {
		return nil
	}
	if deactivate {
		_, err := s.writeDB.ExecContext(ctx, `
			UPDATE price_alerts
			SET active = 0, last_triggered_at = ?, trigger_count = trigger_count + 1, updated_at = ?
			WHERE id = ?
		`, triggeredAt, triggeredAt, id)
		return err
	}
	_, err := s.writeDB.ExecContext(ctx, `
		UPDATE price_alerts
		SET last_triggered_at = ?, trigger_count = trigger_count + 1, updated_at = ?
		WHERE id = ?
	`, triggeredAt, triggeredAt, id)
	return err
}

// DeletePriceAlert deletes a price alert by ID.
func (s *Store) DeletePriceAlert(ctx context.Context, id int64) error {
	if s == nil || s.writeDB == nil {
		return nil
	}
	_, err := s.writeDB.ExecContext(ctx, `DELETE FROM price_alerts WHERE id = ?`, id)
	return err
}
