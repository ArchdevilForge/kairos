package cache

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"strings"
	"time"
)

func normalizeJournalTags(tags []string) []string {
	if len(tags) == 0 {
		return []string{}
	}
	seen := make(map[string]bool, len(tags))
	out := make([]string, 0, len(tags))
	for _, raw := range tags {
		tag := strings.TrimSpace(raw)
		if tag == "" {
			continue
		}
		key := strings.ToLower(tag)
		if seen[key] {
			continue
		}
		seen[key] = true
		out = append(out, tag)
	}
	return out
}

func normalizeJournalChecklist(m map[string]bool) map[string]bool {
	out := make(map[string]bool, len(m))
	for k, v := range m {
		clean := strings.TrimSpace(k)
		if clean == "" {
			continue
		}
		out[clean] = v
	}
	return out
}

// UpsertTradeJournalEntry creates or updates a journal entry keyed by (subject_kind, subject_id).
// Existing created_at timestamps are preserved on updates, and there is no entry count cap.
func (s *Store) UpsertTradeJournalEntry(ctx context.Context, entry TradeJournalEntry) (TradeJournalEntry, error) {
	if s == nil {
		return entry, errors.New("cache store is nil")
	}
	entry.SubjectKind = strings.ToLower(strings.TrimSpace(entry.SubjectKind))
	entry.SubjectID = strings.TrimSpace(entry.SubjectID)
	entry.Symbol = strings.TrimSpace(entry.Symbol)
	if entry.SubjectKind == "" || entry.SubjectID == "" {
		return entry, errors.New("subject_kind and subject_id are required")
	}
	entry.Checklist = normalizeJournalChecklist(entry.Checklist)
	entry.SetupTags = normalizeJournalTags(entry.SetupTags)
	entry.MistakeTags = normalizeJournalTags(entry.MistakeTags)

	now := time.Now().Unix()
	if entry.CreatedAt <= 0 {
		entry.CreatedAt = now
	}
	entry.UpdatedAt = now

	checklistRaw, err := json.Marshal(entry.Checklist)
	if err != nil {
		return entry, err
	}
	setupRaw, err := json.Marshal(entry.SetupTags)
	if err != nil {
		return entry, err
	}
	mistakeRaw, err := json.Marshal(entry.MistakeTags)
	if err != nil {
		return entry, err
	}

	_, err = s.writeDB.ExecContext(ctx, `
		INSERT INTO trade_journal_entries (
			subject_kind, subject_id, symbol, notes,
			checklist_json, setup_tags_json, mistake_tags_json,
			created_at, updated_at
		) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
		ON CONFLICT(subject_kind, subject_id) DO UPDATE SET
			symbol = CASE WHEN excluded.symbol <> '' THEN excluded.symbol ELSE trade_journal_entries.symbol END,
			notes = excluded.notes,
			checklist_json = excluded.checklist_json,
			setup_tags_json = excluded.setup_tags_json,
			mistake_tags_json = excluded.mistake_tags_json,
			updated_at = excluded.updated_at
	`,
		entry.SubjectKind,
		entry.SubjectID,
		entry.Symbol,
		entry.Notes,
		string(checklistRaw),
		string(setupRaw),
		string(mistakeRaw),
		entry.CreatedAt,
		entry.UpdatedAt,
	)
	if err != nil {
		return entry, err
	}

	saved, ok, err := s.GetTradeJournalEntry(ctx, entry.SubjectKind, entry.SubjectID)
	if err != nil {
		return entry, err
	}
	if ok && saved != nil {
		return *saved, nil
	}
	return entry, nil
}

// GetTradeJournalEntry returns a single journal entry by (subject_kind, subject_id).
func (s *Store) GetTradeJournalEntry(ctx context.Context, subjectKind, subjectID string) (*TradeJournalEntry, bool, error) {
	if s == nil {
		return nil, false, nil
	}
	kind := strings.ToLower(strings.TrimSpace(subjectKind))
	id := strings.TrimSpace(subjectID)
	if kind == "" || id == "" {
		return nil, false, nil
	}
	row := s.readDB.QueryRowContext(ctx, `
		SELECT subject_kind, subject_id, symbol, notes,
			checklist_json, setup_tags_json, mistake_tags_json,
			created_at, updated_at
		FROM trade_journal_entries
		WHERE subject_kind = ? AND subject_id = ?
	`, kind, id)
	var (
		e            TradeJournalEntry
		checklistRaw string
		setupRaw     string
		mistakeRaw   string
	)
	err := row.Scan(
		&e.SubjectKind, &e.SubjectID, &e.Symbol, &e.Notes,
		&checklistRaw, &setupRaw, &mistakeRaw,
		&e.CreatedAt, &e.UpdatedAt,
	)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, false, nil
	}
	if err != nil {
		return nil, false, err
	}
	decodeJournalJSON(&e, checklistRaw, setupRaw, mistakeRaw)
	return &e, true, nil
}

// ListTradeJournalEntries returns saved journal entries ordered newest-updated first.
// Optional subjectKind and subjectID filters narrow the query when non-empty.
func (s *Store) ListTradeJournalEntries(ctx context.Context, subjectKind, subjectID string) ([]TradeJournalEntry, error) {
	if s == nil {
		return nil, nil
	}
	var (
		clauses []string
		args    []any
	)
	if kind := strings.ToLower(strings.TrimSpace(subjectKind)); kind != "" {
		clauses = append(clauses, "subject_kind = ?")
		args = append(args, kind)
	}
	if id := strings.TrimSpace(subjectID); id != "" {
		clauses = append(clauses, "subject_id = ?")
		args = append(args, id)
	}
	q := `SELECT subject_kind, subject_id, symbol, notes,
		checklist_json, setup_tags_json, mistake_tags_json,
		created_at, updated_at
		FROM trade_journal_entries`
	if len(clauses) > 0 {
		q += " WHERE " + strings.Join(clauses, " AND ")
	}
	q += " ORDER BY updated_at DESC, subject_kind ASC, subject_id ASC"

	rows, err := s.readDB.QueryContext(ctx, q, args...)
	if err != nil {
		return nil, err
	}
	defer func() { _ = rows.Close() }()

	out := make([]TradeJournalEntry, 0)
	for rows.Next() {
		var (
			e            TradeJournalEntry
			checklistRaw string
			setupRaw     string
			mistakeRaw   string
		)
		if err := rows.Scan(
			&e.SubjectKind, &e.SubjectID, &e.Symbol, &e.Notes,
			&checklistRaw, &setupRaw, &mistakeRaw,
			&e.CreatedAt, &e.UpdatedAt,
		); err != nil {
			return nil, err
		}
		decodeJournalJSON(&e, checklistRaw, setupRaw, mistakeRaw)
		out = append(out, e)
	}
	return out, rows.Err()
}

// DeleteTradeJournalEntry deletes a journal entry by (subject_kind, subject_id).
func (s *Store) DeleteTradeJournalEntry(ctx context.Context, subjectKind, subjectID string) (bool, error) {
	if s == nil {
		return false, nil
	}
	kind := strings.ToLower(strings.TrimSpace(subjectKind))
	id := strings.TrimSpace(subjectID)
	if kind == "" || id == "" {
		return false, nil
	}
	res, err := s.writeDB.ExecContext(ctx, `
		DELETE FROM trade_journal_entries WHERE subject_kind = ? AND subject_id = ?
	`, kind, id)
	if err != nil {
		return false, err
	}
	affected, _ := res.RowsAffected()
	return affected > 0, nil
}

func decodeJournalJSON(e *TradeJournalEntry, checklistRaw, setupRaw, mistakeRaw string) {
	e.Checklist = map[string]bool{}
	if checklistRaw != "" {
		_ = json.Unmarshal([]byte(checklistRaw), &e.Checklist)
		if e.Checklist == nil {
			e.Checklist = map[string]bool{}
		}
	}
	e.SetupTags = []string{}
	if setupRaw != "" {
		_ = json.Unmarshal([]byte(setupRaw), &e.SetupTags)
		if e.SetupTags == nil {
			e.SetupTags = []string{}
		}
	}
	e.MistakeTags = []string{}
	if mistakeRaw != "" {
		_ = json.Unmarshal([]byte(mistakeRaw), &e.MistakeTags)
		if e.MistakeTags == nil {
			e.MistakeTags = []string{}
		}
	}
}
