package storage

import (
	"bufio"
	"encoding/json"
	"io"
	"os"
	"strings"
)

// jsonlSyncState tracks file identity, byte offset, and stat metadata for an
// append-only JSONL file so readers can skip unchanged files in O(1), tail-read
// external appends from the last parsed byte offset, and fall back to a full
// rebuild if the file shrinks, is replaced, or is modified in place.
type jsonlSyncState struct {
	loaded   bool
	offset   int64
	fileSize int64
	modNano  int64
	fileInfo os.FileInfo

	// Unexported counters for white-box tests verifying zero-reread & tail-read behavior.
	rebuilds  int
	tailReads int
}

// sync ensures the caller's in-memory index reflects the file at path.
// The caller must hold the store's mutex.
//
// reset is called before a full rebuild (or when the file does not exist).
// onLine is called for each non-empty line; it returns true if the line was
// valid JSON (used only for partial trailing lines without '\n' at EOF).
func (s *jsonlSyncState) sync(path string, reset func(), onLine func(line string) bool) error {
	info, statErr := os.Stat(path)
	if os.IsNotExist(statErr) {
		if !s.loaded || s.fileInfo != nil || s.offset != 0 {
			reset()
		}
		s.loaded = true
		s.offset = 0
		s.fileSize = 0
		s.modNano = 0
		s.fileInfo = nil
		return nil
	}
	if statErr != nil {
		return statErr
	}

	// Fast path: file identity, size, and mtime are unchanged.
	if s.loaded && s.fileInfo != nil && os.SameFile(s.fileInfo, info) &&
		info.Size() == s.fileSize && info.ModTime().UnixNano() == s.modNano {
		return nil
	}

	// Decide between incremental tail read and full rebuild.
	// Only tail-read if the file identity matches and the file grew past our
	// last parsed byte offset. Same-size mtime changes or shrinkage rebuild.
	incremental := s.loaded && s.fileInfo != nil && os.SameFile(s.fileInfo, info) && info.Size() > s.offset

	f, err := os.Open(path)
	if os.IsNotExist(err) {
		reset()
		s.loaded = true
		s.offset = 0
		s.fileSize = 0
		s.modNano = 0
		s.fileInfo = nil
		return nil
	}
	if err != nil {
		return err
	}
	defer func() { _ = f.Close() }()

	fdInfo, err := f.Stat()
	if err != nil {
		return err
	}

	if incremental {
		if !os.SameFile(s.fileInfo, fdInfo) || fdInfo.Size() < s.offset {
			incremental = false
		}
	}

	startOffset := s.offset
	if !incremental {
		reset()
		startOffset = 0
		s.rebuilds++
	} else {
		if _, err := f.Seek(startOffset, io.SeekStart); err != nil {
			return err
		}
		s.tailReads++
	}

	br := bufio.NewReader(f)
	newOffset := startOffset
	for {
		raw, readErr := br.ReadBytes('\n')
		if len(raw) > 0 {
			hasNewline := raw[len(raw)-1] == '\n'
			trimmed := strings.TrimSpace(string(raw))
			if hasNewline {
				newOffset += int64(len(raw))
				if trimmed != "" {
					onLine(trimmed)
				}
			} else if readErr == io.EOF {
				// Partial or non-newline-terminated trailing line at EOF.
				if trimmed == "" {
					newOffset += int64(len(raw))
				} else if onLine(trimmed) {
					newOffset += int64(len(raw))
				}
				// If onLine returned false (partial/incomplete JSON), leave
				// newOffset before this line so a subsequent read retries once
				// the writer finishes appending.
			}
		}
		if readErr == io.EOF {
			break
		}
		if readErr != nil {
			s.loaded = false
			return readErr
		}
	}

	s.offset = newOffset
	s.fileSize = fdInfo.Size()
	s.modNano = fdInfo.ModTime().UnixNano()
	s.fileInfo = fdInfo
	s.loaded = true
	return nil
}

// canApplyOwnAppend reports whether an in-process append of written bytes that
// resulted in postInfo can be applied directly to the in-memory index without
// missing any concurrent external writes.
func (s *jsonlSyncState) canApplyOwnAppend(written int64, postInfo os.FileInfo) (canApply bool, isFreshFile bool) {
	if postInfo == nil || written <= 0 {
		return false, false
	}
	if s.loaded && s.fileInfo != nil && os.SameFile(s.fileInfo, postInfo) && postInfo.Size() == s.offset+written {
		return true, false
	}
	if s.fileInfo == nil && s.offset == 0 && postInfo.Size() == written {
		return true, true
	}
	return false, false
}

// recordOwnAppend advances the tracked file metadata after an in-process append
// has been applied to the in-memory index.
func (s *jsonlSyncState) recordOwnAppend(postInfo os.FileInfo) {
	s.offset = postInfo.Size()
	s.fileSize = postInfo.Size()
	s.modNano = postInfo.ModTime().UnixNano()
	s.fileInfo = postInfo
	s.loaded = true
}

// resetAfterRewrite updates tracking state after an atomic file replacement
// (such as HintStore compaction) whose contents exactly match the in-memory index.
func (s *jsonlSyncState) resetAfterRewrite(postInfo os.FileInfo) {
	if postInfo == nil {
		s.loaded = false
		s.offset = 0
		s.fileSize = 0
		s.modNano = 0
		s.fileInfo = nil
		return
	}
	s.offset = postInfo.Size()
	s.fileSize = postInfo.Size()
	s.modNano = postInfo.ModTime().UnixNano()
	s.fileInfo = postInfo
	s.loaded = true
}

func appendJSONLLineWithStat(path string, v any) (int64, os.FileInfo, error) {
	line, err := json.Marshal(v)
	if err != nil {
		return 0, nil, err
	}
	buf := append(line, '\n')
	f, err := os.OpenFile(path, os.O_APPEND|os.O_CREATE|os.O_WRONLY, 0o644)
	if err != nil {
		return 0, nil, err
	}
	defer func() { _ = f.Close() }()
	n, err := f.Write(buf)
	if err != nil {
		return 0, nil, err
	}
	info, statErr := f.Stat()
	if statErr != nil {
		return int64(n), nil, nil
	}
	return int64(n), info, nil
}
