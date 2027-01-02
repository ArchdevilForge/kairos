package deskapi_test

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"testing"

	"github.com/ArchdevilForge/kairos/internal/cache"
	"github.com/ArchdevilForge/kairos/internal/deskapi"
)

func TestHandleUpdateSettingsTimezoneValidation(t *testing.T) {
	dir := t.TempDir()
	cs, err := cache.Open(filepath.Join(dir, "cache.sqlite"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = cs.Close() })

	srv := deskapi.NewServer(nil, cs, "tok")
	ts := httptest.NewServer(srv.Handler())
	t.Cleanup(ts.Close)

	putSettings := func(tz string) (*http.Response, []byte) {
		t.Helper()
		body, _ := json.Marshal(deskapi.UpdateSettingsRequest{
			Timezone: strPtr(tz),
		})
		req, err := http.NewRequest(http.MethodPut, ts.URL+"/api/v1/settings", bytes.NewReader(body))
		if err != nil {
			t.Fatal(err)
		}
		req.Header.Set("Authorization", "Bearer tok")
		req.Header.Set("Content-Type", "application/json")
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		raw, err := io.ReadAll(resp.Body)
		_ = resp.Body.Close()
		if err != nil {
			t.Fatal(err)
		}
		return resp, raw
	}

	// 1. Valid IANA timezone persists and returns HTTP 200.
	resp, raw := putSettings("America/New_York")
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("PUT valid timezone status = %d, want 200; body=%s", resp.StatusCode, string(raw))
	}
	meta, err := cs.GetAllAccountMeta(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	if got := meta["setting_timezone"]; got != "America/New_York" {
		t.Fatalf("setting_timezone = %q, want %q", got, "America/New_York")
	}

	// 2. Invalid IANA timezones return HTTP 400 and leave stored timezone unchanged.
	for _, invalid := range []string{"Invalid/Zone", "Mars/Olympus", "", "   ", "UTC+8"} {
		resp, raw := putSettings(invalid)
		if resp.StatusCode != http.StatusBadRequest {
			t.Fatalf("PUT invalid timezone %q status = %d, want 400; body=%s", invalid, resp.StatusCode, string(raw))
		}
		var errBody struct {
			Code string `json:"code"`
		}
		if err := json.Unmarshal(raw, &errBody); err != nil {
			t.Fatalf("decode error body for %q: %v", invalid, err)
		}
		if errBody.Code != "INVALID_TIMEZONE" {
			t.Fatalf("error code for %q = %q, want INVALID_TIMEZONE", invalid, errBody.Code)
		}
		meta, err := cs.GetAllAccountMeta(context.Background())
		if err != nil {
			t.Fatal(err)
		}
		if got := meta["setting_timezone"]; got != "America/New_York" {
			t.Fatalf("stored timezone mutated after invalid %q: got %q, want %q", invalid, got, "America/New_York")
		}
	}

	// 3. Whitespace around valid IANA identifier is trimmed and stored cleanly.
	resp, raw = putSettings("  UTC  ")
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("PUT trimmed valid timezone status = %d, want 200; body=%s", resp.StatusCode, string(raw))
	}
	meta, err = cs.GetAllAccountMeta(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	if got := meta["setting_timezone"]; got != "UTC" {
		t.Fatalf("setting_timezone after trim = %q, want %q", got, "UTC")
	}
}
