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

	syncState jsonlSyncState

	byNoticeID         map[string]types.Notice
	sortedNotices      []types.Notice
	sortedDirty        bool
	feedbacks          map[string]types.NoticeFeedback
	acceptedBySymbol   map[string][]types.Notice
	acceptedDirty      bool
	sentTotal          int
	acceptedTotal      int
	suppressedTotal    int
	suppressedByReason map[string]int
	diskScans          int64
}

// NewNoticeJournal opens or creates the notice journal directory and handle.
func NewNoticeJournal(cfg types.StorageConfig) (*NoticeJournal, error) {
	dir := Dir(cfg)
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return nil, fmt.Errorf("notice journal mkdir: %w", err)
	}
	return &NoticeJournal{path: NoticeJournalPath(cfg)}, nil
}

// NewNoticeJournalAt opens a NoticeJournal at an explicit file path (for CLI/research/tests).
func NewNoticeJournalAt(path string) (*NoticeJournal, error) {
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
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

func (nj *NoticeJournal) append(kind, id string, at time.Time, payload any) error {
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
	written, postInfo, err := appendJSONLLineWithStat(nj.path, rec)
	if err == nil {
		if canApply, isFresh := nj.syncState.canApplyOwnAppend(written, postInfo); canApply {
			if isFresh {
				nj.resetIndexLocked()
			}
			nj.applyPayloadLocked(kind, payload)
			nj.syncState.recordOwnAppend(postInfo)
		}
	}
	return err
}

func noticeLess(a, b types.Notice) bool {
	if a.CreatedAt.Equal(b.CreatedAt) {
		return a.NoticeID < b.NoticeID
	}
	return a.CreatedAt.Before(b.CreatedAt)
}

func (nj *NoticeJournal) resetIndexLocked() {
	nj.byNoticeID = make(map[string]types.Notice)
	nj.sortedNotices = nil
	nj.sortedDirty = false
	nj.feedbacks = make(map[string]types.NoticeFeedback)
	nj.acceptedBySymbol = make(map[string][]types.Notice)
	nj.acceptedDirty = false
	nj.sentTotal = 0
	nj.acceptedTotal = 0
	nj.suppressedTotal = 0
	nj.suppressedByReason = make(map[string]int)
}

func (nj *NoticeJournal) adjustTotalsLocked(n types.Notice, delta int) {
	if nj.suppressedByReason == nil {
		nj.suppressedByReason = make(map[string]int)
	}
	if n.DeliveryStatus.Accepted() {
		nj.acceptedTotal += delta
	}
	switch n.DeliveryStatus {
	case types.NoticeStatusSent:
		nj.sentTotal += delta
	case types.NoticeStatusSuppressed:
		nj.suppressedTotal += delta
		reason := n.SuppressReason
		if reason == "" {
			reason = "unspecified"
		}
		nj.suppressedByReason[reason] += delta
		if nj.suppressedByReason[reason] <= 0 {
			delete(nj.suppressedByReason, reason)
		}
	}
}

func (nj *NoticeJournal) applyNoticeLocked(n types.Notice) {
	if n.NoticeID == "" {
		return
	}
	if nj.byNoticeID == nil {
		nj.byNoticeID = make(map[string]types.Notice)
	}
	if nj.acceptedBySymbol == nil {
		nj.acceptedBySymbol = make(map[string][]types.Notice)
	}
	cp := cloneNotice(n)
	if prev, existed := nj.byNoticeID[cp.NoticeID]; existed {
		nj.adjustTotalsLocked(prev, -1)
		nj.sortedDirty = true
		nj.acceptedDirty = true
	} else {
		if !nj.sortedDirty {
			if len(nj.sortedNotices) == 0 || noticeLess(nj.sortedNotices[len(nj.sortedNotices)-1], cp) {
				nj.sortedNotices = append(nj.sortedNotices, cp)
			} else {
				nj.sortedDirty = true
			}
		}
		if !nj.acceptedDirty && cp.DeliveryStatus.Accepted() {
			nj.acceptedBySymbol[cp.Symbol] = append(nj.acceptedBySymbol[cp.Symbol], cp)
		}
	}
	nj.byNoticeID[cp.NoticeID] = cp
	nj.adjustTotalsLocked(cp, 1)
}

func (nj *NoticeJournal) applyFeedbackLocked(fb types.NoticeFeedback) {
	if fb.NoticeID == "" {
		return
	}
	if nj.feedbacks == nil {
		nj.feedbacks = make(map[string]types.NoticeFeedback)
	}
	nj.feedbacks[fb.NoticeID] = fb
}

func (nj *NoticeJournal) applyPayloadLocked(kind string, payload any) {
	switch kind {
	case NoticeJournalKindNotice:
		if n, ok := payload.(types.Notice); ok {
			nj.applyNoticeLocked(n)
		}
	case NoticeJournalKindFeedback:
		if fb, ok := payload.(types.NoticeFeedback); ok {
			nj.applyFeedbackLocked(fb)
		}
	}
}

func (nj *NoticeJournal) syncLocked() error {
	err := nj.syncState.sync(nj.path, nj.resetIndexLocked, func(raw string) bool {
		var line journalLine
		if err := json.Unmarshal([]byte(raw), &line); err != nil {
			return false
		}
		switch line.Kind {
		case NoticeJournalKindNotice:
			var n types.Notice
			if err := json.Unmarshal(line.Payload, &n); err == nil && n.NoticeID != "" {
				nj.applyNoticeLocked(n)
			}
		case NoticeJournalKindFeedback:
			var fb types.NoticeFeedback
			if err := json.Unmarshal(line.Payload, &fb); err == nil && fb.NoticeID != "" {
				nj.applyFeedbackLocked(fb)
			}
		}
		return true
	})
	nj.diskScans = int64(nj.syncState.rebuilds)
	return err
}

func (nj *NoticeJournal) ensureSortedLocked() {
	if !nj.sortedDirty {
		return
	}
	notices := make([]types.Notice, 0, len(nj.byNoticeID))
	for _, n := range nj.byNoticeID {
		notices = append(notices, n)
	}
	sort.Slice(notices, func(i, j int) bool {
		return noticeLess(notices[i], notices[j])
	})
	nj.sortedNotices = notices
	nj.sortedDirty = false
}

func (nj *NoticeJournal) ensureAcceptedLocked() {
	if !nj.acceptedDirty {
		return
	}
	nj.ensureSortedLocked()
	bySym := make(map[string][]types.Notice)
	for _, n := range nj.sortedNotices {
		if n.DeliveryStatus.Accepted() {
			bySym[n.Symbol] = append(bySym[n.Symbol], n)
		}
	}
	nj.acceptedBySymbol = bySym
	nj.acceptedDirty = false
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
	return nj.append(NoticeJournalKindNotice, n.NoticeID, n.CreatedAt, n)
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
	return nj.append(NoticeJournalKindFeedback, fb.NoticeID, fb.RecordedAt, fb)
}

// ListNotices returns all persisted notices ordered chronologically.
func (nj *NoticeJournal) ListNotices() ([]types.Notice, error) {
	if nj == nil {
		return nil, nil
	}
	nj.mu.Lock()
	defer nj.mu.Unlock()
	if err := nj.syncLocked(); err != nil {
		return nil, err
	}
	nj.ensureSortedLocked()
	if len(nj.sortedNotices) == 0 {
		return nil, nil
	}
	out := make([]types.Notice, len(nj.sortedNotices))
	for i, n := range nj.sortedNotices {
		out[i] = cloneNotice(n)
	}
	return out, nil
}

// GetNotice looks up a single Notice by notice_id.
func (nj *NoticeJournal) GetNotice(noticeID string) (*types.Notice, error) {
	if nj == nil {
		return nil, nil
	}
	nj.mu.Lock()
	defer nj.mu.Unlock()
	if err := nj.syncLocked(); err != nil {
		return nil, err
	}
	n, ok := nj.byNoticeID[noticeID]
	if !ok {
		return nil, nil
	}
	cp := cloneNotice(n)
	return &cp, nil
}

// ListFeedbacks returns the latest owner feedback per notice_id.
func (nj *NoticeJournal) ListFeedbacks() (map[string]types.NoticeFeedback, error) {
	if nj == nil {
		return nil, nil
	}
	nj.mu.Lock()
	defer nj.mu.Unlock()
	if err := nj.syncLocked(); err != nil {
		return nil, err
	}
	out := make(map[string]types.NoticeFeedback, len(nj.feedbacks))
	for id, fb := range nj.feedbacks {
		out[id] = fb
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
	if err := nj.syncLocked(); err != nil {
		return nil, err
	}
	fb, ok := nj.feedbacks[noticeID]
	if !ok {
		return nil, nil
	}
	return &fb, nil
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
	if err := nj.syncLocked(); err != nil {
		return stats, err
	}
	nj.ensureSortedLocked()
	nj.ensureAcceptedLocked()

	if dayWindow <= 0 {
		dayWindow = 24 * time.Hour
	}
	cutoff := now.Add(-dayWindow)
	stats.TotalNotices = len(nj.sortedNotices)
	stats.SentTotal = nj.sentTotal
	stats.AcceptedTotal = nj.acceptedTotal
	stats.SuppressedTotal = nj.suppressedTotal
	for reason, cnt := range nj.suppressedByReason {
		if cnt > 0 {
			stats.SuppressedByReason[reason] = cnt
		}
	}

	// Binary-search [cutoff, now] on chronologically sorted notices.
	start := sort.Search(len(nj.sortedNotices), func(i int) bool {
		return !nj.sortedNotices[i].CreatedAt.Before(cutoff)
	})
	for i := start; i < len(nj.sortedNotices); i++ {
		n := nj.sortedNotices[i]
		if n.CreatedAt.After(now) {
			break
		}
		if n.DeliveryStatus.Accepted() {
			stats.AcceptedInDayWindow++
		}
		if n.DeliveryStatus == types.NoticeStatusSent {
			stats.SentInDayWindow++
		}
	}

	if symbol != "" {
		for _, n := range nj.acceptedBySymbol[symbol] {
			if n.CreatedAt.After(now) {
				continue
			}
			if n.CreatedAt.After(stats.LastAcceptedSymbolAt) {
				stats.LastAcceptedSymbolAt = n.CreatedAt
			}
			if n.DeliveryStatus == types.NoticeStatusSent && n.CreatedAt.After(stats.LastSentSymbolAt) {
				stats.LastSentSymbolAt = n.CreatedAt
			}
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
	if err := nj.syncLocked(); err != nil {
		return types.Notice{}, false, err
	}
	nj.ensureAcceptedLocked()

	var best types.Notice
	found := false
	for _, n := range nj.acceptedBySymbol[symbol] {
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
	if !found {
		return types.Notice{}, false, nil
	}
	return cloneNotice(best), true, nil
}
