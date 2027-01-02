// Package storage persists JSONL logs and journals.
package storage

import (
	"bufio"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
)

func appendJSONLLine(path string, v any) error {
	line, err := json.Marshal(v)
	if err != nil {
		return err
	}
	//nolint:gosec // G304: path is resolved from local storage configuration
	f, err := os.OpenFile(path, os.O_APPEND|os.O_CREATE|os.O_WRONLY, 0o600)
	if err != nil {
		return err
	}
	defer func() { _ = f.Close() }()
	_, err = f.Write(append(line, '\n'))
	return err
}

func scanJSONLLines(path string, maxTokenSize int, fn func(line string)) error {
	//nolint:gosec // G304: path is resolved from local storage configuration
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
