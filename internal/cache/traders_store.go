package cache

import (
	"context"
	"database/sql"
	"fmt"
)

// TraderListCacheRow persists a cached public trader leaderboard payload.
type TraderListCacheRow struct {
	CacheKey    string
	Source      string
	PayloadJSON string
	FetchedAt   int64
}

// TraderRecordsCacheRow persists cached deliveries and live positions for one public trader.
type TraderRecordsCacheRow struct {
	TraderID    string
	Source      string
	ExternalID  string
	PayloadJSON string
	FetchedAt   int64
}

// ImportedTraderRow persists a locally imported CSV/JSON trader pack.
type ImportedTraderRow struct {
	ID             string
	Nickname       string
	ProfileJSON    string
	DeliveriesJSON string
	CreatedAt      int64
	UpdatedAt      int64
}

// GetTraderListCache returns a cached trader list row by cache_key.
func (s *Store) GetTraderListCache(ctx context.Context, cacheKey string) (TraderListCacheRow, bool, error) {
	if s == nil || s.readDB == nil {
		return TraderListCacheRow{}, false, nil
	}
	var r TraderListCacheRow
	err := s.readDB.QueryRowContext(ctx, `
		SELECT cache_key, source, payload_json, fetched_at
		FROM trader_list_cache WHERE cache_key = ?
	`, cacheKey).Scan(&r.CacheKey, &r.Source, &r.PayloadJSON, &r.FetchedAt)
	if err == sql.ErrNoRows {
		return TraderListCacheRow{}, false, nil
	}
	if err != nil {
		return TraderListCacheRow{}, false, err
	}
	return r, true, nil
}

// UpsertTraderListCache saves or replaces a cached trader list row.
func (s *Store) UpsertTraderListCache(ctx context.Context, row TraderListCacheRow) error {
	if s == nil || s.writeDB == nil {
		return nil
	}
	_, err := s.writeDB.ExecContext(ctx, `
		INSERT INTO trader_list_cache (cache_key, source, payload_json, fetched_at)
		VALUES (?, ?, ?, ?)
		ON CONFLICT(cache_key) DO UPDATE SET
			source = excluded.source,
			payload_json = excluded.payload_json,
			fetched_at = excluded.fetched_at
	`, row.CacheKey, row.Source, row.PayloadJSON, row.FetchedAt)
	return err
}

// GetTraderRecordsCache returns cached records for one public trader.
func (s *Store) GetTraderRecordsCache(ctx context.Context, traderID string) (TraderRecordsCacheRow, bool, error) {
	if s == nil || s.readDB == nil {
		return TraderRecordsCacheRow{}, false, nil
	}
	var r TraderRecordsCacheRow
	err := s.readDB.QueryRowContext(ctx, `
		SELECT trader_id, source, external_id, payload_json, fetched_at
		FROM trader_records_cache WHERE trader_id = ?
	`, traderID).Scan(&r.TraderID, &r.Source, &r.ExternalID, &r.PayloadJSON, &r.FetchedAt)
	if err == sql.ErrNoRows {
		return TraderRecordsCacheRow{}, false, nil
	}
	if err != nil {
		return TraderRecordsCacheRow{}, false, err
	}
	return r, true, nil
}

// UpsertTraderRecordsCache saves or replaces cached records for one public trader.
func (s *Store) UpsertTraderRecordsCache(ctx context.Context, row TraderRecordsCacheRow) error {
	if s == nil || s.writeDB == nil {
		return nil
	}
	_, err := s.writeDB.ExecContext(ctx, `
		INSERT INTO trader_records_cache (trader_id, source, external_id, payload_json, fetched_at)
		VALUES (?, ?, ?, ?, ?)
		ON CONFLICT(trader_id) DO UPDATE SET
			source = excluded.source,
			external_id = excluded.external_id,
			payload_json = excluded.payload_json,
			fetched_at = excluded.fetched_at
	`, row.TraderID, row.Source, row.ExternalID, row.PayloadJSON, row.FetchedAt)
	return err
}

// ListImportedTraders lists all locally imported trader profiles without loading deliveries_json.
func (s *Store) ListImportedTraders(ctx context.Context) ([]ImportedTraderRow, error) {
	if s == nil || s.readDB == nil {
		return nil, nil
	}
	rows, err := s.readDB.QueryContext(ctx, `
		SELECT id, nickname, profile_json, created_at, updated_at
		FROM imported_traders ORDER BY updated_at DESC
	`)
	if err != nil {
		return nil, fmt.Errorf("list imported traders: %w", err)
	}
	defer func() { _ = rows.Close() }()
	var out []ImportedTraderRow
	for rows.Next() {
		var r ImportedTraderRow
		if err := rows.Scan(&r.ID, &r.Nickname, &r.ProfileJSON, &r.CreatedAt, &r.UpdatedAt); err != nil {
			return nil, err
		}
		out = append(out, r)
	}
	return out, rows.Err()
}

// ListImportedTradersWithDeliveries lists all locally imported trader packs including deliveries_json.
func (s *Store) ListImportedTradersWithDeliveries(ctx context.Context) ([]ImportedTraderRow, error) {
	if s == nil || s.readDB == nil {
		return nil, nil
	}
	rows, err := s.readDB.QueryContext(ctx, `
		SELECT id, nickname, profile_json, deliveries_json, created_at, updated_at
		FROM imported_traders ORDER BY updated_at DESC
	`)
	if err != nil {
		return nil, fmt.Errorf("list imported traders with deliveries: %w", err)
	}
	defer func() { _ = rows.Close() }()
	var out []ImportedTraderRow
	for rows.Next() {
		var r ImportedTraderRow
		if err := rows.Scan(&r.ID, &r.Nickname, &r.ProfileJSON, &r.DeliveriesJSON, &r.CreatedAt, &r.UpdatedAt); err != nil {
			return nil, err
		}
		out = append(out, r)
	}
	return out, rows.Err()
}

// GetImportedTrader loads one imported trader pack including deliveries_json.
func (s *Store) GetImportedTrader(ctx context.Context, id string) (ImportedTraderRow, bool, error) {
	if s == nil || s.readDB == nil {
		return ImportedTraderRow{}, false, nil
	}
	var r ImportedTraderRow
	err := s.readDB.QueryRowContext(ctx, `
		SELECT id, nickname, profile_json, deliveries_json, created_at, updated_at
		FROM imported_traders WHERE id = ?
	`, id).Scan(&r.ID, &r.Nickname, &r.ProfileJSON, &r.DeliveriesJSON, &r.CreatedAt, &r.UpdatedAt)
	if err == sql.ErrNoRows {
		return ImportedTraderRow{}, false, nil
	}
	if err != nil {
		return ImportedTraderRow{}, false, err
	}
	return r, true, nil
}

// UpsertImportedTrader inserts or updates a locally imported trader pack.
func (s *Store) UpsertImportedTrader(ctx context.Context, row ImportedTraderRow) error {
	if s == nil || s.writeDB == nil {
		return nil
	}
	_, err := s.writeDB.ExecContext(ctx, `
		INSERT INTO imported_traders (id, nickname, profile_json, deliveries_json, created_at, updated_at)
		VALUES (?, ?, ?, ?, ?, ?)
		ON CONFLICT(id) DO UPDATE SET
			nickname = excluded.nickname,
			profile_json = excluded.profile_json,
			deliveries_json = excluded.deliveries_json,
			updated_at = excluded.updated_at
	`, row.ID, row.Nickname, row.ProfileJSON, row.DeliveriesJSON, row.CreatedAt, row.UpdatedAt)
	return err
}

// DeleteImportedTrader deletes an imported trader pack by ID and reports whether a row was removed.
func (s *Store) DeleteImportedTrader(ctx context.Context, id string) (bool, error) {
	if s == nil || s.writeDB == nil {
		return false, nil
	}
	res, err := s.writeDB.ExecContext(ctx, `DELETE FROM imported_traders WHERE id = ?`, id)
	if err != nil {
		return false, err
	}
	n, err := res.RowsAffected()
	if err != nil {
		return false, err
	}
	return n > 0, nil
}
