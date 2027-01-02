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

	cursor jsonlCursor

	byNoticeID map[string]types.Notice
	feedbacks  map[string]types.NoticeFeedback

	// Derived views rebuilt lazily when derivedDirty is true,
	// or maintained in O(1) on in-order appends of new NoticeIDs.
	derivedDirty       bool
	sortedNotices      []types.Notice
	acceptedNotices    []types.Notice
	acceptedBySymbol   map[string][]types.Notice
	sentTotal          int
	acceptedTotal      int
	suppressedTotal    int
	suppressedByReason map[string]int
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

func cloneNotice(n types.Notice) types.Notice {
	if n.TriggerFacts.Dimensions != nil {
		dims := make([]string, len(n.TriggerFacts.Dimensions))
		copy(dims, n.TriggerFacts.Dimensions)
		n.TriggerFacts.Dimensions = dims
	}
	if n.Scenes != nil {
		scenes := make([]types.NoticeSceneDetail, len(n.Scenes))
		copy(scenes, n.Scenes)
		n.Scenes = scenes
	}
	return n
}

func noticeLess(a, b types.Notice) bool {
	if a.CreatedAt.Equal(b.CreatedAt) {
		return a.NoticeID < b.NoticeID
	}
	return a.CreatedAt.Before(b.CreatedAt)
}

func (nj *NoticeJournal) resetLocked() {
	nj.byNoticeID = make(map[string]types.Notice)
	nj.feedbacks = make(map[string]types.NoticeFeedback)
	nj.derivedDirty = false
	nj.sortedNotices = nil
	nj.acceptedNotices = nil
	nj.acceptedBySymbol = make(map[string][]types.Notice)
	nj.sentTotal = 0
	nj.acceptedTotal = 0
	nj.suppressedTotal = 0
	nj.suppressedByReason = make(map[string]int)
}

func (nj *NoticeJournal) applyNoticeLocked(n types.Notice, allowIncremental bool) {
	if n.NoticeID == "" {
		return
	}
	if nj.byNoticeID == nil {
		nj.byNoticeID = make(map[string]types.Notice)
	}
	if nj.acceptedBySymbol == nil {
		nj.acceptedBySymbol = make(map[string][]types.Notice)
	}
	if nj.suppressedByReason == nil {
		nj.suppressedByReason = make(map[string]int)
	}
	cp := cloneNotice(n)
	_, existed := nj.byNoticeID[cp.NoticeID]
	nj.byNoticeID[cp.NoticeID] = cp

	if !allowIncremental || nj.derivedDirty || existed {
		nj.derivedDirty = true
		return
	}
	if len(nj.sortedNotices) > 0 && !noticeLess(nj.sortedNotices[len(nj.sortedNotices)-1], cp) {
		nj.derivedDirty = true
		return
	}

	nj.sortedNotices = append(nj.sortedNotices, cp)
	if cp.DeliveryStatus.Accepted() {
		nj.acceptedTotal++
		nj.acceptedNotices = append(nj.acceptedNotices, cp)
		nj.acceptedBySymbol[cp.Symbol] = append(nj.acceptedBySymbol[cp.Symbol], cp)
	}
	switch cp.DeliveryStatus {
	case types.NoticeStatusSent:
		nj.sentTotal++
	case types.NoticeStatusSuppressed:
		nj.suppressedTotal++
		reason := cp.SuppressReason
		if reason == "" {
			reason = "unspecified"
		}
		nj.suppressedByReason[reason]++
	}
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

func (nj *NoticeJournal) ensureDerivedLocked() {
	if !nj.derivedDirty {
		return
	}
	nj.sortedNotices = make([]types.Notice, 0, len(nj.byNoticeID))
	for _, n := range nj.byNoticeID {
		nj.sortedNotices = append(nj.sortedNotices, n)
	}
	sort.Slice(nj.sortedNotices, func(i, j int) bool {
		return noticeLess(nj.sortedNotices[i], nj.sortedNotices[j])
	})

	nj.acceptedNotices = nj.acceptedNotices[:0]
	nj.acceptedBySymbol = make(map[string][]types.Notice)
	nj.sentTotal = 0
	nj.acceptedTotal = 0
	nj.suppressedTotal = 0
	nj.suppressedByReason = make(map[string]int)
	for _, n := range nj.sortedNotices {
		if n.DeliveryStatus.Accepted() {
			nj.acceptedTotal++
			nj.acceptedNotices = append(nj.acceptedNotices, n)
			nj.acceptedBySymbol[n.Symbol] = append(nj.acceptedBySymbol[n.Symbol], n)
		}
		switch n.DeliveryStatus {
		case types.NoticeStatusSent:
			nj.sentTotal++
		case types.NoticeStatusSuppressed:
			nj.suppressedTotal++
			reason := n.SuppressReason
			if reason == "" {
				reason = "unspecified"
			}
			nj.suppressedByReason[reason]++
		}
	}
	nj.derivedDirty = false
}

func (nj *NoticeJournal) syncLocked() error {
	isRebuild := false
	return nj.cursor.sync(nj.path, func() {
		nj.resetLocked()
		isRebuild = true
	}, func(raw []byte) bool {
		var line journalLine
		if err := json.Unmarshal(raw, &line); err != nil {
			return false
		}
		switch line.Kind {
		case NoticeJournalKindNotice:
			var n types.Notice
			if err := json.Unmarshal(line.Payload, &n); err == nil && n.NoticeID != "" {
				nj.applyNoticeLocked(n, !isRebuild)
			}
		case NoticeJournalKindFeedback:
			var fb types.NoticeFeedback
			if err := json.Unmarshal(line.Payload, &fb); err == nil && fb.NoticeID != "" {
				nj.applyFeedbackLocked(fb)
			}
		}
		return true
	})
}

func (nj *NoticeJournal) append(kind, id string, at time.Time, payload any) error {
	if nj == nil {
		return nil
	}
	if at.IsZero() {
		at = time.Now().UTC().Round(0)
	} else {
		at = at.UTC().Round(0)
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
	written, postInfo, err := appendJSONLLineWithInfo(nj.path, rec)
	if err == nil {
		nj.cursor.recordAppend(written, postInfo, nj.resetLocked, func() {
			switch p := payload.(type) {
			case types.Notice:
				nj.applyNoticeLocked(p, true)
			case types.NoticeFeedback:
				nj.applyFeedbackLocked(p)
			}
		})
	}
	return err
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
		n.CreatedAt = time.Now().UTC().Round(0)
	} else {
		n.CreatedAt = n.CreatedAt.UTC().Round(0)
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
		fb.RecordedAt = time.Now().UTC().Round(0)
	} else {
		fb.RecordedAt = fb.RecordedAt.UTC().Round(0)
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
	nj.ensureDerivedLocked()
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
	for k, fb := range nj.feedbacks {
		out[k] = fb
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
	if err := nj.syncLocked(); err != nil {
		return stats, err
	}
	nj.ensureDerivedLocked()

	if dayWindow <= 0 {
		dayWindow = 24 * time.Hour
	}
	cutoff := now.Add(-dayWindow)
	stats.TotalNotices = len(nj.byNoticeID)
	stats.AcceptedTotal = nj.acceptedTotal
	stats.SentTotal = nj.sentTotal
	stats.SuppressedTotal = nj.suppressedTotal
	for reason, cnt := range nj.suppressedByReason {
		stats.SuppressedByReason[reason] = cnt
	}

	start := sort.Search(len(nj.acceptedNotices), func(i int) bool {
		return !nj.acceptedNotices[i].CreatedAt.Before(cutoff)
	})
	for i := start; i < len(nj.acceptedNotices) && !nj.acceptedNotices[i].CreatedAt.After(now); i++ {
		stats.AcceptedInDayWindow++
		if nj.acceptedNotices[i].DeliveryStatus == types.NoticeStatusSent {
			stats.SentInDayWindow++
		}
	}

	if symbol != "" {
		symList := nj.acceptedBySymbol[symbol]
		idx := sort.Search(len(symList), func(i int) bool {
			return symList[i].CreatedAt.After(now)
		}) - 1
		if idx >= 0 {
			stats.LastAcceptedSymbolAt = symList[idx].CreatedAt
			for k := idx; k >= 0; k-- {
				if symList[k].DeliveryStatus == types.NoticeStatusSent {
					stats.LastSentSymbolAt = symList[k].CreatedAt
					break
				}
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
	nj.ensureDerivedLocked()

	symList := nj.acceptedBySymbol[symbol]
	start := sort.Search(len(symList), func(i int) bool {
		return !symList[i].CreatedAt.Before(since)
	})
	var best types.Notice
	found := false
	for i := start; i < len(symList); i++ {
		n := symList[i]
		if !until.IsZero() && n.CreatedAt.After(until) {
			break
		}
		if n.TriggerFacts.EventType != eventType {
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
