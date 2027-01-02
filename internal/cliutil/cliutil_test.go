package cliutil

import (
	"bytes"
	"path/filepath"
	"strings"
	"testing"
)

func TestEncodeJSON(t *testing.T) {
	var buf bytes.Buffer
	err := EncodeJSON(&buf, map[string]int{"count": 3})
	if err != nil {
		t.Fatalf("EncodeJSON: %v", err)
	}
	got := buf.String()
	if !strings.Contains(got, "  \"count\": 3") {
		t.Fatalf("expected indented JSON, got %q", got)
	}
}

func TestOpenJournal_OverrideDirAndJSONL(t *testing.T) {
	dir := t.TempDir()

	jDir, err := OpenJournal("", dir)
	if err != nil || jDir == nil {
		t.Fatalf("OpenJournal(dir): j=%v err=%v", jDir, err)
	}

	jJSONL, err := OpenJournal("", filepath.Join(dir, "legacy.jsonl"))
	if err != nil || jJSONL == nil {
		t.Fatalf("OpenJournal(jsonl): j=%v err=%v", jJSONL, err)
	}
}
