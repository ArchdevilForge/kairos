package deskapi

import (
	"bytes"
	"encoding/json"
	"io"
	"net/http"
	"strings"
	"time"

	"github.com/ArchdevilForge/kairos/internal/cache"
)

const maxBackupImportBytes = 16 << 20 // 16 MiB

// BackupExportResponse is the JSON payload returned by GET /api/v1/backup/export.
type BackupExportResponse struct {
	SchemaVersion int                     `json:"schema_version"`
	ExportedAt    string                  `json:"exported_at"`
	Tables        cache.UserDataBackup    `json:"tables"`
	Counts        cache.BackupTableCounts `json:"counts"`
}

// BackupImportRequest is the JSON payload accepted by POST /api/v1/backup/import.
type BackupImportRequest struct {
	SchemaVersion int                   `json:"schema_version"`
	Mode          string                `json:"mode"`
	Tables        *cache.UserDataBackup `json:"tables"`
}

// BackupImportResponse is the JSON payload returned by POST /api/v1/backup/import.
type BackupImportResponse struct {
	OK            bool                    `json:"ok"`
	SchemaVersion int                     `json:"schema_version"`
	Mode          string                  `json:"mode"`
	Counts        cache.BackupTableCounts `json:"counts"`
}

var forbiddenSecretKeys = map[string]struct{}{
	"api_key":          {},
	"apikey":           {},
	"api_secret":       {},
	"apisecret":        {},
	"secret":           {},
	"secret_key":       {},
	"secretkey":        {},
	"passphrase":       {},
	"auth_token":       {},
	"authtoken":        {},
	"access_token":     {},
	"accesstoken":      {},
	"binance_api_key":  {},
	"bybit_api_key":    {},
	"okx_api_key":      {},
	"okx_passphrase":   {},
	"telegram_token":   {},
	"desk_token":       {},
	"private_key":      {},
	"privatekey":       {},
	"exchange_secrets": {},
}

func findForbiddenSecretKey(v any) (string, bool) {
	switch cur := v.(type) {
	case map[string]any:
		for k, val := range cur {
			norm := strings.ToLower(strings.TrimSpace(k))
			if _, banned := forbiddenSecretKeys[norm]; banned {
				return k, true
			}
			if hit, ok := findForbiddenSecretKey(val); ok {
				return hit, true
			}
		}
	case []any:
		for _, item := range cur {
			if hit, ok := findForbiddenSecretKey(item); ok {
				return hit, true
			}
		}
	}
	return "", false
}

func (s *Server) handleBackupExport(w http.ResponseWriter, r *http.Request) {
	if s.cache == nil {
		writeError(w, http.StatusServiceUnavailable, "cache store unavailable", "STORE_UNAVAILABLE")
		return
	}
	data, err := s.cache.ExportUserData(r.Context())
	if err != nil {
		writeError(w, http.StatusInternalServerError, err.Error(), "BACKUP_EXPORT_FAILED")
		return
	}
	writeJSON(w, http.StatusOK, BackupExportResponse{
		SchemaVersion: cache.BackupSchemaVersion,
		ExportedAt:    time.Now().UTC().Format(time.RFC3339),
		Tables:        data,
		Counts:        data.Counts(),
	})
}

func (s *Server) handleBackupImport(w http.ResponseWriter, r *http.Request) {
	if s.cache == nil {
		writeError(w, http.StatusServiceUnavailable, "cache store unavailable", "STORE_UNAVAILABLE")
		return
	}

	r.Body = http.MaxBytesReader(w, r.Body, maxBackupImportBytes)
	raw, err := io.ReadAll(r.Body)
	if err != nil {
		writeError(w, http.StatusBadRequest, "failed to read backup payload", "INVALID_BODY")
		return
	}
	if len(bytes.TrimSpace(raw)) == 0 {
		writeError(w, http.StatusBadRequest, "empty backup payload", "INVALID_JSON")
		return
	}

	// First pass: validate JSON syntax and reject any credential/secret keys.
	var generic any
	if err := json.Unmarshal(raw, &generic); err != nil {
		writeError(w, http.StatusBadRequest, "malformed backup JSON", "INVALID_JSON")
		return
	}
	if key, found := findForbiddenSecretKey(generic); found {
		writeError(w, http.StatusBadRequest, "backup payload must not contain secret field: "+key, "FORBIDDEN_SECRET_FIELD")
		return
	}

	var req BackupImportRequest
	if err := json.Unmarshal(raw, &req); err != nil {
		writeError(w, http.StatusBadRequest, "invalid backup payload structure", "INVALID_SCHEMA")
		return
	}
	if req.SchemaVersion != cache.BackupSchemaVersion {
		writeError(w, http.StatusBadRequest, "unsupported backup schema_version", "UNSUPPORTED_SCHEMA_VERSION")
		return
	}
	if req.Tables == nil {
		writeError(w, http.StatusBadRequest, "backup payload missing tables object", "MISSING_TABLES")
		return
	}

	mode := strings.ToLower(strings.TrimSpace(req.Mode))
	if mode == "" {
		mode = cache.BackupModeMerge
	}
	if mode != cache.BackupModeMerge && mode != cache.BackupModeReplace {
		writeError(w, http.StatusBadRequest, "invalid import mode: expected merge or replace", "INVALID_MODE")
		return
	}

	counts, err := s.cache.ImportUserData(r.Context(), mode, *req.Tables)
	if err != nil {
		writeError(w, http.StatusBadRequest, err.Error(), "BACKUP_IMPORT_FAILED")
		return
	}

	writeJSON(w, http.StatusOK, BackupImportResponse{
		OK:            true,
		SchemaVersion: cache.BackupSchemaVersion,
		Mode:          mode,
		Counts:        counts,
	})
}
