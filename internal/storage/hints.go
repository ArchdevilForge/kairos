// Package storage persists cross-runtime hints (watch → scanner).
package storage

import (
	"bufio"
	"bytes"
	"encoding/json"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"time"

	"github.com/ArchdevilForge/kairos/internal/types"
)

const (
	hintCompactMinLines = 256
	hintCompactMinBytes = 32 * 1024
	hintCompactInterval = 5 * time.Minute
)

type watchHint struct {
	Symbol    string    `json:"symbol"`
	EventType string    `json:"event_type"`
	Exchange  string    `json:"exchange"`
	At        time.Time `json:"at"`
}

// jsonlCursor tracks an append-only JSONL file using cross-platform file identity
// (os.SameFile), byte offset, size, and modification time for incremental tail reads.
type jsonlCursor struct {
	indexed        bool
	cachedInfo     os.FileInfo
	cachedOffset   int64
	cachedStatSize int64
	cachedModNano  int64

	fullRebuilds int64
	tailReads    int64
}

func (c *jsonlCursor) sync(path string, reset func(), onLine func(line []byte) bool) error {
	info, err := os.Stat(path)
	if os.IsNotExist(err) {
		if !c.indexed || c.cachedInfo != nil {
			reset()
		}
		c.indexed = true
		c.cachedInfo = nil
		c.cachedOffset = 0
		c.cachedStatSize = 0
		c.cachedModNano = 0
		return nil
	}
	if err != nil {
		return err
	}
	if c.indexed && c.cachedInfo != nil &&
		os.SameFile(c.cachedInfo, info) &&
		info.Size() == c.cachedStatSize &&
		info.ModTime().UnixNano() == c.cachedModNano {
		return nil
	}

	f, err := os.Open(path)
	if os.IsNotExist(err) {
		if !c.indexed || c.cachedInfo != nil {
			reset()
		}
		c.indexed = true
		c.cachedInfo = nil
		c.cachedOffset = 0
		c.cachedStatSize = 0
		c.cachedModNano = 0
		return nil
	}
	if err != nil {
		return err
	}
	defer func() { _ = f.Close() }()

	fInfo, err := f.Stat()
	if err != nil {
		return err
	}

	incremental := c.indexed && c.cachedInfo != nil &&
		os.SameFile(c.cachedInfo, fInfo) &&
		fInfo.Size() > c.cachedStatSize &&
		fInfo.Size() >= c.cachedOffset

	var offset int64
	if incremental {
		if _, err := f.Seek(c.cachedOffset, io.SeekStart); err != nil {
			return err
		}
		offset = c.cachedOffset
		c.tailReads++
	} else {
		reset()
		c.indexed = false
		offset = 0
		c.fullRebuilds++
	}

	r := bufio.NewReaderSize(f, 64*1024)
	consumedOffset := offset
	totalReadOffset := offset
	for {
		chunk, readErr := r.ReadBytes('\n')
		if len(chunk) > 0 {
			totalReadOffset += int64(len(chunk))
			hasNewline := chunk[len(chunk)-1] == '\n'
			trimmed := bytes.TrimSpace(chunk)
			if len(trimmed) == 0 {
				if hasNewline || readErr == io.EOF {
					consumedOffset = totalReadOffset
				}
			} else if hasNewline {
				onLine(trimmed)
				consumedOffset = totalReadOffset
			} else if onLine(trimmed) {
				consumedOffset = totalReadOffset
			}
		}
		if readErr == io.EOF {
			break
		}
		if readErr != nil {
			return readErr
		}
	}

	metaInfo := fInfo
	if totalReadOffset != fInfo.Size() {
		if postInfo, sErr := f.Stat(); sErr == nil && postInfo.Size() == totalReadOffset {
			metaInfo = postInfo
		}
	}
	c.indexed = true
	c.cachedInfo = metaInfo
	c.cachedOffset = consumedOffset
	c.cachedStatSize = totalReadOffset
	c.cachedModNano = metaInfo.ModTime().UnixNano()
	return nil
}

func (c *jsonlCursor) recordAppend(written int64, postInfo os.FileInfo, reset func(), apply func()) {
	if postInfo == nil || written <= 0 {
		return
	}
	if c.indexed && c.cachedInfo != nil &&
		c.cachedOffset == c.cachedStatSize &&
		os.SameFile(c.cachedInfo, postInfo) &&
		postInfo.Size() == c.cachedStatSize+written {
		apply()
		c.cachedInfo = postInfo
		c.cachedOffset = postInfo.Size()
		c.cachedStatSize = postInfo.Size()
		c.cachedModNano = postInfo.ModTime().UnixNano()
		return
	}
	if (!c.indexed || c.cachedInfo == nil) && postInfo.Size() == written {
		reset()
		apply()
		c.indexed = true
		c.cachedInfo = postInfo
		c.cachedOffset = postInfo.Size()
		c.cachedStatSize = postInfo.Size()
		c.cachedModNano = postInfo.ModTime().UnixNano()
	}
}

func (c *jsonlCursor) resetAfterRewrite(info os.FileInfo) {
	c.indexed = true
	c.cachedInfo = info
	if info == nil {
		c.cachedOffset = 0
		c.cachedStatSize = 0
		c.cachedModNano = 0
		return
	}
	c.cachedOffset = info.Size()
	c.cachedStatSize = info.Size()
	c.cachedModNano = info.ModTime().UnixNano()
}

// HintStore append-only JSONL store for recent watch-path anomalies.
type HintStore struct {
	path      string
	retention time.Duration
	boost     float64
	mu        sync.Mutex

	cursor        jsonlCursor
	hints         map[string]watchHint
	totalLines    int
	lastCompacted time.Time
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
	return &HintStore{path: path, retention: retention, boost: boost}, nil
}

func (h *HintStore) resetLocked() {
	h.hints = make(map[string]watchHint)
	h.totalLines = 0
}

func (h *HintStore) applyHintLocked(rec watchHint, cutoff time.Time) {
	if h.hints == nil {
		h.hints = make(map[string]watchHint)
	}
	if rec.Symbol == "" || rec.At.Before(cutoff) {
		return
	}
	if prev, ok := h.hints[rec.Symbol]; !ok || rec.At.After(prev.At) {
		h.hints[rec.Symbol] = rec
	}
}

func (h *HintStore) pruneExpiredLocked(now time.Time) {
	if len(h.hints) == 0 {
		return
	}
	cutoff := now.Add(-h.retention)
	for sym, rec := range h.hints {
		if rec.At.Before(cutoff) {
			delete(h.hints, sym)
		}
	}
}

func (h *HintStore) syncLocked(now time.Time) error {
	cutoff := now.Add(-h.retention)
	err := h.cursor.sync(h.path, h.resetLocked, func(raw []byte) bool {
		var rec watchHint
		if err := json.Unmarshal(raw, &rec); err != nil {
			return false
		}
		h.totalLines++
		h.applyHintLocked(rec, cutoff)
		return true
	})
	if err != nil {
		return err
	}
	h.pruneExpiredLocked(now)
	return nil
}

func (h *HintStore) shouldCompactLocked(now time.Time) bool {
	return h.cursor.indexed && h.cursor.cachedInfo != nil &&
		h.totalLines >= hintCompactMinLines &&
		h.totalLines > len(h.hints)*2 &&
		(h.lastCompacted.IsZero() || now.Sub(h.lastCompacted) >= hintCompactInterval)
}

// Compact atomically rewrites watch-hints.jsonl keeping only active hints within retention.
func (h *HintStore) Compact() error {
	if h == nil {
		return nil
	}
	h.mu.Lock()
	defer h.mu.Unlock()
	return h.compactLocked(time.Now().UTC().Round(0))
}

func (h *HintStore) compactLocked(now time.Time) error {
	if err := h.syncLocked(now); err != nil {
		return err
	}
	if h.cursor.cachedInfo == nil && len(h.hints) == 0 {
		return nil
	}
	active := make([]watchHint, 0, len(h.hints))
	for _, rec := range h.hints {
		active = append(active, rec)
	}
	sort.Slice(active, func(i, j int) bool {
		if !active[i].At.Equal(active[j].At) {
			return active[i].At.Before(active[j].At)
		}
		return active[i].Symbol < active[j].Symbol
	})

	dir := filepath.Dir(h.path)
	tmp, err := os.CreateTemp(dir, ".watch-hints-*.tmp")
	if err != nil {
		return err
	}
	tmpName := tmp.Name()
	cleanup := true
	defer func() {
		if cleanup {
			_ = os.Remove(tmpName)
		}
	}()

	bw := bufio.NewWriter(tmp)
	for _, rec := range active {
		raw, mErr := json.Marshal(rec)
		if mErr != nil {
			_ = tmp.Close()
			return mErr
		}
		if _, wErr := bw.Write(raw); wErr != nil {
			_ = tmp.Close()
			return wErr
		}
		if wErr := bw.WriteByte('\n'); wErr != nil {
			_ = tmp.Close()
			return wErr
		}
	}
	if err := bw.Flush(); err != nil {
		_ = tmp.Close()
		return err
	}
	if err := tmp.Close(); err != nil {
		return err
	}
	if err := os.Chmod(tmpName, 0o644); err != nil {
		return err
	}
	if err := os.Rename(tmpName, h.path); err != nil {
		return err
	}
	cleanup = false

	info, err := os.Stat(h.path)
	if err != nil {
		return err
	}
	h.cursor.resetAfterRewrite(info)
	h.totalLines = len(active)
	h.lastCompacted = now
	return nil
}

// Record appends a watch anomaly hint for scanner boosting.
func (h *HintStore) Record(symbol, eventType, exchange string) error {
	if h == nil || symbol == "" {
		return nil
	}
	now := time.Now().UTC().Round(0)
	rec := watchHint{
		Symbol:    symbol,
		EventType: eventType,
		Exchange:  exchange,
		At:        now,
	}
	h.mu.Lock()
	defer h.mu.Unlock()
	written, postInfo, err := appendJSONLLineWithInfo(h.path, rec)
	if err != nil {
		return err
	}
	h.cursor.recordAppend(written, postInfo, h.resetLocked, func() {
		h.totalLines++
		h.applyHintLocked(rec, now.Add(-h.retention))
	})
	if !h.cursor.indexed && postInfo != nil && postInfo.Size() >= hintCompactMinBytes &&
		(h.lastCompacted.IsZero() || now.Sub(h.lastCompacted) >= hintCompactInterval) {
		_ = h.syncLocked(now)
	}
	if h.shouldCompactLocked(now) {
		_ = h.compactLocked(now)
	}
	return nil
}

// ActiveBoosts returns per-symbol candidate_score boost for hints inside retention.
func (h *HintStore) ActiveBoosts() map[string]float64 {
	if h == nil {
		return nil
	}
	h.mu.Lock()
	defer h.mu.Unlock()
	now := time.Now().UTC()
	_ = h.syncLocked(now)
	if h.shouldCompactLocked(now) {
		_ = h.compactLocked(now)
	}
	out := make(map[string]float64, len(h.hints))
	for sym := range h.hints {
		out[sym] = h.boost
	}
	return out
}

func appendJSONLLineWithInfo(path string, v any) (int64, os.FileInfo, error) {
	line, err := json.Marshal(v)
	if err != nil {
		return 0, nil, err
	}
	f, err := os.OpenFile(path, os.O_APPEND|os.O_CREATE|os.O_WRONLY, 0o644)
	if err != nil {
		return 0, nil, err
	}
	n, writeErr := f.Write(append(line, '\n'))
	var info os.FileInfo
	if writeErr == nil {
		info, _ = f.Stat()
	}
	closeErr := f.Close()
	if writeErr != nil {
		return int64(n), nil, writeErr
	}
	if closeErr != nil {
		return int64(n), nil, closeErr
	}
	return int64(n), info, nil
}

func appendJSONLLine(path string, v any) error {
	_, _, err := appendJSONLLineWithInfo(path, v)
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
