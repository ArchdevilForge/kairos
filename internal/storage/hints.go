// Package storage persists cross-runtime hints (watch → scanner).
package storage

import (
	"bufio"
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

const (
	hintCompactMinExpired = 64
	hintCompactInterval   = 5 * time.Minute
)

type watchHint struct {
	Symbol    string    `json:"symbol"`
	EventType string    `json:"event_type"`
	Exchange  string    `json:"exchange"`
	At        time.Time `json:"at"`
}

// HintStore append-only JSONL store for recent watch-path anomalies.
type HintStore struct {
	path      string
	retention time.Duration
	boost     float64
	mu        sync.Mutex

	syncState     jsonlSyncState
	active        map[string]watchHint
	totalLines    int
	expiredLines  int
	lastCompactAt time.Time
}

// NewHintStore opens or creates the hint log from storage config.
func NewHintStore(cfg types.StorageConfig) (*HintStore, error) {
	path := cfg.WatchHintsPath
	if path == "" {
		dir := filepath.Dir(expandPath(cfg.DatabasePath))
		path = filepath.Join(dir, "watch-hints.jsonl")
	} else {
		path = expandPath(path)
	}
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		return nil, fmt.Errorf("hint store mkdir: %w", err)
	}
	retention := time.Duration(cfg.WatchHintRetentionHours) * time.Hour
	if retention <= 0 {
		retention = 24 * time.Hour
	}
	boost := cfg.WatchHintScoreBoost
	if boost <= 0 {
		boost = 0.5
	}
	return &HintStore{
		path:      path,
		retention: retention,
		boost:     boost,
		active:    make(map[string]watchHint),
	}, nil
}

// Record appends a watch anomaly hint for scanner boosting.
func (h *HintStore) Record(symbol, eventType, exchange string) error {
	if h == nil || symbol == "" {
		return nil
	}
	now := time.Now().UTC()
	rec := watchHint{
		Symbol:    symbol,
		EventType: eventType,
		Exchange:  exchange,
		At:        now,
	}
	h.mu.Lock()
	defer h.mu.Unlock()
	written, postInfo, err := appendJSONLLineWithStat(h.path, rec)
	if err != nil {
		return err
	}
	if canApply, isFresh := h.syncState.canApplyOwnAppend(written, postInfo); canApply {
		if isFresh {
			h.resetIndexLocked()
		}
		h.applyHintLocked(rec, now.Add(-h.retention))
		h.syncState.recordOwnAppend(postInfo)
		h.maybeCompactLocked(now)
	}
	return nil
}

// ActiveBoosts returns per-symbol candidate_score boost for hints inside retention.
func (h *HintStore) ActiveBoosts() map[string]float64 {
	if h == nil {
		return nil
	}
	now := time.Now().UTC()
	h.mu.Lock()
	defer h.mu.Unlock()
	_ = h.syncLocked(now)
	h.maybeCompactLocked(now)
	out := make(map[string]float64, len(h.active))
	for sym := range h.active {
		out[sym] = h.boost
	}
	return out
}

// Compact atomically rewrites watch-hints.jsonl to retain only active hints
// within the retention window.
func (h *HintStore) Compact() error {
	if h == nil {
		return nil
	}
	h.mu.Lock()
	defer h.mu.Unlock()
	return h.compactLocked(time.Now().UTC())
}

func (h *HintStore) resetIndexLocked() {
	h.active = make(map[string]watchHint)
	h.totalLines = 0
	h.expiredLines = 0
}

func (h *HintStore) applyHintLocked(rec watchHint, cutoff time.Time) {
	if h.active == nil {
		h.active = make(map[string]watchHint)
	}
	h.totalLines++
	if rec.Symbol == "" || rec.At.Before(cutoff) {
		h.expiredLines++
		return
	}
	if prev, ok := h.active[rec.Symbol]; !ok || rec.At.After(prev.At) {
		if ok {
			h.expiredLines++
		}
		h.active[rec.Symbol] = rec
	} else {
		h.expiredLines++
	}
}

func (h *HintStore) pruneExpiredLocked(cutoff time.Time) {
	for sym, rec := range h.active {
		if rec.At.Before(cutoff) {
			delete(h.active, sym)
			h.expiredLines++
		}
	}
}

func (h *HintStore) syncLocked(now time.Time) error {
	cutoff := now.Add(-h.retention)
	err := h.syncState.sync(h.path, h.resetIndexLocked, func(line string) bool {
		var rec watchHint
		if err := json.Unmarshal([]byte(line), &rec); err != nil {
			return false
		}
		h.applyHintLocked(rec, cutoff)
		return true
	})
	if err != nil {
		return err
	}
	h.pruneExpiredLocked(cutoff)
	return nil
}

func (h *HintStore) maybeCompactLocked(now time.Time) {
	if h.expiredLines < hintCompactMinExpired {
		return
	}
	if !h.lastCompactAt.IsZero() && now.Sub(h.lastCompactAt) < hintCompactInterval {
		return
	}
	_ = h.compactLocked(now)
}

func (h *HintStore) compactLocked(now time.Time) error {
	if err := h.syncLocked(now); err != nil {
		return err
	}
	if h.syncState.fileInfo == nil && len(h.active) == 0 {
		h.lastCompactAt = now
		return nil
	}

	items := make([]watchHint, 0, len(h.active))
	for _, rec := range h.active {
		items = append(items, rec)
	}
	sort.Slice(items, func(i, j int) bool {
		if items[i].At.Equal(items[j].At) {
			return items[i].Symbol < items[j].Symbol
		}
		return items[i].At.Before(items[j].At)
	})

	dir := filepath.Dir(h.path)
	tmp, err := os.CreateTemp(dir, ".watch-hints-*.tmp")
	if err != nil {
		return err
	}
	tmpPath := tmp.Name()
	cleanup := func() {
		_ = tmp.Close()
		_ = os.Remove(tmpPath)
	}

	bw := bufio.NewWriter(tmp)
	for _, rec := range items {
		b, err := json.Marshal(rec)
		if err != nil {
			cleanup()
			return err
		}
		if _, err := bw.Write(b); err != nil {
			cleanup()
			return err
		}
		if err := bw.WriteByte('\n'); err != nil {
			cleanup()
			return err
		}
	}
	if err := bw.Flush(); err != nil {
		cleanup()
		return err
	}
	if err := tmp.Sync(); err != nil {
		cleanup()
		return err
	}
	if err := tmp.Close(); err != nil {
		_ = os.Remove(tmpPath)
		return err
	}
	if err := os.Chmod(tmpPath, 0o644); err != nil {
		_ = os.Remove(tmpPath)
		return err
	}
	if err := os.Rename(tmpPath, h.path); err != nil {
		_ = os.Remove(tmpPath)
		return err
	}

	info, statErr := os.Stat(h.path)
	if statErr == nil {
		h.syncState.resetAfterRewrite(info)
	} else {
		h.syncState.resetAfterRewrite(nil)
	}
	h.totalLines = len(items)
	h.expiredLines = 0
	h.lastCompactAt = now
	return nil
}

func appendJSONLLine(path string, v any) error {
	line, err := json.Marshal(v)
	if err != nil {
		return err
	}
	f, err := os.OpenFile(path, os.O_APPEND|os.O_CREATE|os.O_WRONLY, 0o644)
	if err != nil {
		return err
	}
	defer func() { _ = f.Close() }()
	_, err = f.Write(append(line, '\n'))
	return err
}

func scanJSONLLines(path string, maxTokenSize int, fn func(line string)) error {
	f, err := os.Open(path)
	if err != nil {
		return err
	}
	defer func() { _ = f.Close() }()

	sc := bufio.NewScanner(f)
	if maxTokenSize > 0 {
		sc.Buffer(make([]byte, 0, 64*1024), maxTokenSize)
	}
	for sc.Scan() {
		line := strings.TrimSpace(sc.Text())
		if line == "" {
			continue
		}
		fn(line)
	}
	return sc.Err()
}

func expandPath(p string) string {
	if p == "" {
		return p
	}
	if strings.HasPrefix(p, "~/") {
		home, err := os.UserHomeDir()
		if err != nil {
			return p
		}
		return filepath.Join(home, p[2:])
	}
	return p
}
