package cache

import (
	"context"
	"errors"
	"strings"
	"time"
)

// WatchlistItem persists a user-starred symbol monitored by Screener and InPlayScanner.
type WatchlistItem struct {
	Symbol  string `json:"symbol"`
	Tier    int    `json:"tier"`
	Note    string `json:"note"`
	AddedAt int64  `json:"added_at"`
}

// ListWatchlist returns all watchlisted symbols ordered by tier ASC, added_at DESC, symbol ASC.
func (s *Store) ListWatchlist(ctx context.Context) ([]WatchlistItem, error) {
	if s == nil || s.readDB == nil {
		return []WatchlistItem{}, nil
	}
	rows, err := s.readDB.QueryContext(ctx, `
		SELECT symbol, tier, note, added_at
		FROM watchlist
		ORDER BY tier ASC, added_at DESC, symbol ASC
	`)
	if err != nil {
		return nil, err
	}
	defer func() { _ = rows.Close() }()

	items := make([]WatchlistItem, 0)
	for rows.Next() {
		var item WatchlistItem
		if err := rows.Scan(&item.Symbol, &item.Tier, &item.Note, &item.AddedAt); err != nil {
			return nil, err
		}
		items = append(items, item)
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	return items, nil
}

// UpsertWatchlistItem inserts or updates a watchlisted symbol, defaulting tier to 1.
func (s *Store) UpsertWatchlistItem(ctx context.Context, item WatchlistItem) (WatchlistItem, error) {
	if s == nil || s.writeDB == nil {
		return WatchlistItem{}, errors.New("cache store unavailable")
	}
	item.Symbol = strings.ToUpper(strings.TrimSpace(item.Symbol))
	if item.Symbol == "" {
		return WatchlistItem{}, errors.New("symbol is required")
	}
	if item.Tier <= 0 {
		item.Tier = 1
	}
	item.Note = strings.TrimSpace(item.Note)
	item.AddedAt = time.Now().Unix()

	err := s.writeDB.QueryRowContext(ctx, `
		INSERT INTO watchlist (symbol, tier, note, added_at)
		VALUES (?, ?, ?, ?)
		ON CONFLICT(symbol) DO UPDATE SET
			tier = excluded.tier,
			note = excluded.note
		RETURNING symbol, tier, note, added_at
	`, item.Symbol, item.Tier, item.Note, item.AddedAt).Scan(
		&item.Symbol, &item.Tier, &item.Note, &item.AddedAt,
	)
	if err != nil {
		return WatchlistItem{}, err
	}
	return item, nil
}

// DeleteWatchlistItem removes a symbol from the watchlist table.
func (s *Store) DeleteWatchlistItem(ctx context.Context, symbol string) error {
	if s == nil || s.writeDB == nil {
		return nil
	}
	sym := strings.ToUpper(strings.TrimSpace(symbol))
	if sym == "" {
		return errors.New("symbol is required")
	}
	_, err := s.writeDB.ExecContext(ctx, `DELETE FROM watchlist WHERE symbol = ?`, sym)
	return err
}

// WatchlistSymbolSet returns an O(1) lookup set of watchlisted canonical symbols.
func (s *Store) WatchlistSymbolSet(ctx context.Context) (map[string]bool, error) {
	out := make(map[string]bool)
	if s == nil || s.readDB == nil {
		return out, nil
	}
	rows, err := s.readDB.QueryContext(ctx, `SELECT symbol FROM watchlist`)
	if err != nil {
		return nil, err
	}
	defer func() { _ = rows.Close() }()

	for rows.Next() {
		var sym string
		if err := rows.Scan(&sym); err != nil {
			return nil, err
		}
		if sym != "" {
			out[sym] = true
		}
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	return out, nil
}
