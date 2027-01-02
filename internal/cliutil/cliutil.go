package cliutil

import (
	"encoding/json"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"

	"github.com/ArchdevilForge/kairos/internal/config"
	"github.com/ArchdevilForge/kairos/internal/storage"
	"github.com/ArchdevilForge/kairos/internal/types"
)

// OpenJournal opens the trading journal using an explicit override path/dir
// when provided, or otherwise loads the storage configuration from cfgPath
// (falling back to data/kairos.db if config loading fails).
func OpenJournal(cfgPath, override string) (*storage.Journal, error) {
	if override != "" {
		dbPath := override
		if strings.HasSuffix(override, ".jsonl") {
			dbPath = filepath.Join(filepath.Dir(override), "kairos.db")
		} else if fi, err := os.Stat(override); err == nil && fi.IsDir() {
			dbPath = filepath.Join(override, "kairos.db")
		}
		return storage.NewJournal(types.StorageConfig{DatabasePath: dbPath})
	}
	cfg, err := config.Load(cfgPath)
	if err != nil {
		j, jerr := storage.NewJournal(types.StorageConfig{DatabasePath: "data/kairos.db"})
		if jerr != nil {
			return nil, fmt.Errorf("load config: %w (and default journal: %v)", err, jerr)
		}
		return j, nil
	}
	return storage.NewJournal(cfg.Storage)
}

// EncodeJSON pretty-prints v as indented JSON to w.
func EncodeJSON(w io.Writer, v any) error {
	enc := json.NewEncoder(w)
	enc.SetIndent("", "  ")
	return enc.Encode(v)
}

// PrintJSON pretty-prints v as indented JSON to os.Stdout.
func PrintJSON(v any) error {
	return EncodeJSON(os.Stdout, v)
}
