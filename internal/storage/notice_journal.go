package storage

import (
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"time"

	"github.com/ArchdevilForge/kairos/internal/types"
)

// Independent Notice journal record kinds (§3 B2/B4/B5).
const (
	NoticeJournalKindNotice   = "notice"
	NoticeJournalKindFeedback = "notice_feedback"
)

// NoticeJournalPath returns the dedicated JSONL path for Phase 3c notices & feedback,
// completely separate from trading-journal.jsonl (§3 B2).
func NoticeJournalPath(cfg types.StorageConfig) string {
	return filepath.Join(Dir(cfg), "notice-journal.jsonl")
}

// NoticeJournal is an append-only JSONL store for Opportunity Notices and owner feedback.
type NoticeJournal struct {
	path string
	mu   sync.Mutex
	meta ResearchMeta

	loaded        bool
	cachedSize    int64
	cachedModNano int64
	noticesByID   map[string]types.Notice
	sortedNotices []types.Notice
	sortedDirty   bool
	feedbacksByID map[string]types.NoticeFeedback
	diskScans     int64
}

// NewNoticeJournal opens or creates the notice journal directory and handle.
func NewNoticeJournal(cfg types.StorageConfig) (*NoticeJournal, error) {
	dir := Dir(cfg)
	if err := os.MkdirAll(dir, 0o750); err != nil {
		return nil, fmt.Errorf("notice journal mkdir: %w", err)
	}
	return &NoticeJournal{path: NoticeJournalPath(cfg)}, nil
}

// NewNoticeJournalAt opens a NoticeJournal at an explicit file path (for CLI/research/tests).
func NewNoticeJournalAt(path string) (*NoticeJournal, error) {
	if err := os.MkdirAll(filepath.Dir(path), 0o750); err != nil {
		return nil, fmt.Errorf("notice journal mkdir: %w", err)
	}
	return &NoticeJournal{path: path}, nil
}

// SetMetadata attaches reproducibility metadata to subsequent lines.
func (nj *NoticeJournal) SetMetadata(m ResearchMeta) {
	if nj == nil {
		return
	}
	nj.mu.Lock()
	defer nj.mu.Unlock()
	nj.meta = m
}

// Path returns the underlying JSONL file path.
func (nj *NoticeJournal) Path() string {
	if nj == nil {
		return ""
	}
	return nj.path
}

func (nj *NoticeJournal) append(kind, id string, at time.Time, payload any, updateCache func()) error {
	if nj == nil {
		return nil
	}
	if at.IsZero() {
		at = time.Now().UTC()
	} else {
		at = at.UTC()
	}
	raw, err := json.Marshal(payload)
	if err != nil {
		return err
	}
	nj.mu.Lock()
	defer nj.mu.Unlock()
	if err := nj.syncCacheBeforeAppendLocked(); err != nil {
		return err
	}
	rec := journalLine{
		Kind:            kind,
		ID:              id,
		At:              at,
		Payload:         raw,
		GitSHA:          nj.meta.GitSHA,
		ConfigHash:      nj.meta.ConfigHash,
		StrategyVersion: nj.meta.StrategyVersion,
		ExperimentID:    nj.meta.ExperimentID,
		Mode:            nj.meta.Mode,
	}
	if err := appendJSONLLine(nj.path, rec); err != nil {
		return err
	}
	if updateCache != nil {
		updateCache()
	}
	if info, err := os.Stat(nj.path); err == nil {
		nj.cachedSize = info.Size()
		nj.cachedModNano = info.ModTime().UnixNano()
		nj.loaded = true
	} else {
		nj.loaded = false
	}
	return nil
}

// SaveNotice persists a Notice record (sent, suppressed, dry_run, or failed).
func (nj *NoticeJournal) SaveNotice(n types.Notice) error {
	if strings.TrimSpace(n.NoticeID) == "" {
		return fmt.Errorf("notice_id required")
	}
	if n.SchemaVersion == "" {
		n.SchemaVersion = types.NoticeSchemaVersion
	}
	if n.CreatedAt.IsZero() {
		n.CreatedAt = time.Now().UTC()
	} else {
		n.CreatedAt = n.CreatedAt.UTC()
	}
	n.Env.SeasonRegime = types.NormalizeSeasonRegime(n.Env.SeasonRegime)
	n.Env.WinterDefenseHint = types.WinterDefenseHintFor(n.Env.SeasonRegime)
	if n.Env.BoxState == "" {
		n.Env.BoxState = types.NoticeBoxUnknown
	}
	if n.Disclaimer == "" {
		n.Disclaimer = types.NoticeDisclaimerLine
	}
	return nj.append(NoticeJournalKindNotice, n.NoticeID, n.CreatedAt, n, func() {
		_, existed := nj.noticesByID[n.NoticeID]
		nj.noticesByID[n.NoticeID] = n
		if !existed && !nj.sortedDirty {
			if len(nj.sortedNotices) == 0 || noticeLess(nj.sortedNotices[len(nj.sortedNotices)-1], n) {
				nj.sortedNotices = append(nj.sortedNotices, n)
			} else {
				nj.sortedDirty = true
			}
		} else {
			nj.sortedDirty = true
		}
	})
}

// SaveFeedback persists an owner feedback record (看了 / 做了 / 忽略) keyed by notice_id (§3 B5).
func (nj *NoticeJournal) SaveFeedback(fb types.NoticeFeedback) error {
	if strings.TrimSpace(fb.NoticeID) == "" {
		return fmt.Errorf("notice_id required")
	}
	act, ok := types.ParseNoticeFeedbackAction(string(fb.Action))
	if !ok {
		return fmt.Errorf("invalid notice feedback action %q", fb.Action)
	}
	fb.Action = act
	if fb.SchemaVersion == "" {
		fb.SchemaVersion = types.NoticeFeedbackSchemaVersion
	}
	if fb.RecordedAt.IsZero() {
		fb.RecordedAt = time.Now().UTC()
	} else {
		fb.RecordedAt = fb.RecordedAt.UTC()
	}
	return nj.append(NoticeJournalKindFeedback, fb.NoticeID, fb.RecordedAt, fb, func() {
		nj.feedbacksByID[fb.NoticeID] = fb
	})
}

func noticeLess(a, b types.Notice) bool {
	if a.CreatedAt.Equal(b.CreatedAt) {
		return a.NoticeID < b.NoticeID
	}
	return a.CreatedAt.Before(b.CreatedAt)
}

func (nj *NoticeJournal) resetCacheLocked(loaded bool) {
	nj.noticesByID = make(map[string]types.Notice)
	nj.feedbacksByID = make(map[string]types.NoticeFeedback)
	nj.sortedNotices = nil
	nj.sortedDirty = false
	nj.cachedSize = 0
	nj.cachedModNano = 0
	nj.loaded = loaded
}

func (nj *NoticeJournal) syncCacheBeforeAppendLocked() error {
	info, statErr := os.Stat(nj.path)
	if !nj.loaded {
		if os.IsNotExist(statErr) {
			nj.resetCacheLocked(true)
			return nil
		}
		if statErr != nil {
			return statErr
		}
		return nj.loadFromDiskLocked()
	}
	if os.IsNotExist(statErr) {
		if nj.cachedSize != 0 {
			nj.resetCacheLocked(true)
		}
		return nil
	}
	if statErr != nil {
		return statErr
	}
	if info.Size() != nj.cachedSize || info.ModTime().UnixNano() != nj.cachedModNano {
		return nj.loadFromDiskLocked()
	}
	return nil
}

func (nj *NoticeJournal) ensureLoadedLocked() error {
	info, statErr := os.Stat(nj.path)
	if os.IsNotExist(statErr) {
		nj.resetCacheLocked(true)
		return nil
	}
	if statErr != nil {
		return statErr
	}
	if nj.loaded && info.Size() == nj.cachedSize && info.ModTime().UnixNano() == nj.cachedModNano {
		return nil
	}
	return nj.loadFromDiskLocked()
}

func (nj *NoticeJournal) loadFromDiskLocked() error {
	byNoticeID := make(map[string]types.Notice)
	feedbacks := make(map[string]types.NoticeFeedback)

	nj.diskScans++
	err := scanJSONLLines(nj.path, 4*1024*1024, func(raw string) {
		var line journalLine
		if err := json.Unmarshal([]byte(raw), &line); err != nil {
			return
		}
		switch line.Kind {
		case NoticeJournalKindNotice:
			var n types.Notice
			if err := json.Unmarshal(line.Payload, &n); err == nil && n.NoticeID != "" {
				byNoticeID[n.NoticeID] = n
			}
		case NoticeJournalKindFeedback:
			var fb types.NoticeFeedback
			if err := json.Unmarshal(line.Payload, &fb); err == nil && fb.NoticeID != "" {
				feedbacks[fb.NoticeID] = fb
			}
		}
	})
	if os.IsNotExist(err) {
		nj.resetCacheLocked(true)
		return nil
	}
	if err != nil {
		return err
	}

	notices := make([]types.Notice, 0, len(byNoticeID))
	for _, n := range byNoticeID {
		notices = append(notices, n)
	}
	sort.Slice(notices, func(i, j int) bool {
		return noticeLess(notices[i], notices[j])
	})

	nj.noticesByID = byNoticeID
	nj.feedbacksByID = feedbacks
	nj.sortedNotices = notices
	nj.sortedDirty = false
	if postInfo, pErr := os.Stat(nj.path); pErr == nil {
		nj.cachedSize = postInfo.Size()
		nj.cachedModNano = postInfo.ModTime().UnixNano()
		nj.loaded = true
	} else {
		nj.loaded = false
	}
	return nil
}

func (nj *NoticeJournal) ensureSortedLocked() {
	if !nj.sortedDirty {
		return
	}
	notices := make([]types.Notice, 0, len(nj.noticesByID))
	for _, n := range nj.noticesByID {
		notices = append(notices, n)
	}
	sort.Slice(notices, func(i, j int) bool {
		return noticeLess(notices[i], notices[j])
	})
	nj.sortedNotices = notices
	nj.sortedDirty = false
}

// ListNotices returns all persisted notices ordered chronologically.
func (nj *NoticeJournal) ListNotices() ([]types.Notice, error) {
	if nj == nil {
		return nil, nil
	}
	nj.mu.Lock()
	defer nj.mu.Unlock()
	if err := nj.ensureLoadedLocked(); err != nil {
		return nil, err
	}
	nj.ensureSortedLocked()
	if len(nj.sortedNotices) == 0 {
		return nil, nil
	}
	out := make([]types.Notice, len(nj.sortedNotices))
	copy(out, nj.sortedNotices)
	return out, nil
}

// GetNotice looks up a single Notice by notice_id.
func (nj *NoticeJournal) GetNotice(noticeID string) (*types.Notice, error) {
	if nj == nil {
		return nil, nil
	}
	nj.mu.Lock()
	defer nj.mu.Unlock()
	if err := nj.ensureLoadedLocked(); err != nil {
		return nil, err
	}
	n, ok := nj.noticesByID[noticeID]
	if !ok {
		return nil, nil
	}
	cp := n
	return &cp, nil
}

// ListFeedbacks returns the latest owner feedback per notice_id.
func (nj *NoticeJournal) ListFeedbacks() (map[string]types.NoticeFeedback, error) {
	if nj == nil {
		return nil, nil
	}
	nj.mu.Lock()
	defer nj.mu.Unlock()
	if err := nj.ensureLoadedLocked(); err != nil {
		return nil, err
	}
	out := make(map[string]types.NoticeFeedback, len(nj.feedbacksByID))
	for k, v := range nj.feedbacksByID {
		out[k] = v
	}
	return out, nil
}

// GetFeedback looks up the latest owner feedback for noticeID.
func (nj *NoticeJournal) GetFeedback(noticeID string) (*types.NoticeFeedback, error) {
	if nj == nil {
		return nil, nil
	}
	nj.mu.Lock()
	defer nj.mu.Unlock()
	if err := nj.ensureLoadedLocked(); err != nil {
		return nil, err
	}
	fb, ok := nj.feedbacksByID[noticeID]
	if !ok {
		return nil, nil
	}
	cp := fb
	return &cp, nil
}

// NoticeBudgetStats summarizes delivery & suppression counts from notice-journal.jsonl (§3 B4).
//
// Accepted* counts every notice that consumed owner attention (sent, dry_run,
// failed); Sent* only counts actual deliveries. Cooldown and the daily cap read
// the Accepted* fields so a missing/failing delivery channel cannot silently
// disable them.
type NoticeBudgetStats struct {
	LastSentSymbolAt     time.Time
	LastAcceptedSymbolAt time.Time
	SentInDayWindow      int
	AcceptedInDayWindow  int
	TotalNotices         int
	SentTotal            int
	AcceptedTotal        int
	SuppressedTotal      int
	SuppressedByReason   map[string]int
}

// BudgetStats computes symbol cooldown timestamp, rolling day-window sent count,
// and suppression counters from notice-journal.jsonl.
func (nj *NoticeJournal) BudgetStats(symbol string, now time.Time, dayWindow time.Duration) (NoticeBudgetStats, error) {
	stats := NoticeBudgetStats{
		SuppressedByReason: make(map[string]int),
	}
	if nj == nil {
		return stats, nil
	}
	nj.mu.Lock()
	defer nj.mu.Unlock()
	if err := nj.ensureLoadedLocked(); err != nil {
		return stats, err
	}
	if dayWindow <= 0 {
		dayWindow = 24 * time.Hour
	}
	cutoff := now.Add(-dayWindow)
	stats.TotalNotices = len(nj.noticesByID)
	for _, n := range nj.noticesByID {
		if n.DeliveryStatus.Accepted() {
			stats.AcceptedTotal++
			if !n.CreatedAt.After(now) && !n.CreatedAt.Before(cutoff) {
				stats.AcceptedInDayWindow++
			}
			if symbol != "" && n.Symbol == symbol && !n.CreatedAt.After(now) && n.CreatedAt.After(stats.LastAcceptedSymbolAt) {
				stats.LastAcceptedSymbolAt = n.CreatedAt
			}
		}
		switch n.DeliveryStatus {
		case types.NoticeStatusSent:
			stats.SentTotal++
			if !n.CreatedAt.After(now) && !n.CreatedAt.Before(cutoff) {
				stats.SentInDayWindow++
			}
			if symbol != "" && n.Symbol == symbol && !n.CreatedAt.After(now) && n.CreatedAt.After(stats.LastSentSymbolAt) {
				stats.LastSentSymbolAt = n.CreatedAt
			}
		case types.NoticeStatusSuppressed:
			stats.SuppressedTotal++
			reason := n.SuppressReason
			if reason == "" {
				reason = "unspecified"
			}
			stats.SuppressedByReason[reason]++
		}
	}
	return stats, nil
}

// LastAcceptedEvent returns the most recent accepted notice for symbol+eventType
// created inside [since, until]. Suppressed records are skipped: a suppressed
// window never represents an event, so it must not dedup a later one. The upper
// bound keeps an out-of-order (future-timestamped) record from deduping an older
// event that it is not the same underlying move.
func (nj *NoticeJournal) LastAcceptedEvent(symbol, eventType string, since, until time.Time) (types.Notice, bool, error) {
	if nj == nil {
		return types.Notice{}, false, nil
	}
	nj.mu.Lock()
	defer nj.mu.Unlock()
	if err := nj.ensureLoadedLocked(); err != nil {
		return types.Notice{}, false, err
	}
	var best types.Notice
	found := false
	for _, n := range nj.noticesByID {
		if !n.DeliveryStatus.Accepted() || n.Symbol != symbol {
			continue
		}
		if n.TriggerFacts.EventType != eventType || n.CreatedAt.Before(since) {
			continue
		}
		if !until.IsZero() && n.CreatedAt.After(until) {
			continue
		}
		if !found || n.CreatedAt.After(best.CreatedAt) {
			best = n
			found = true
		}
	}
	return best, found, nil
}
