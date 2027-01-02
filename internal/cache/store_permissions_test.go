package cache

import (
	"context"
	"os"
	"path/filepath"
	"runtime"
	"testing"
)

func TestOpen_Enforces0700DirPermissions(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("POSIX directory permission bits are not enforced on Windows")
	}

	// Case 1: New parent directory is created with 0o700.
	newDir := filepath.Join(t.TempDir(), "fresh-cache-dir")
	store, err := Open(filepath.Join(newDir, "desktop-cache.db"))
	if err != nil {
		t.Fatalf("Open(newDir): %v", err)
	}
	_ = store.Close()

	info, err := os.Stat(newDir)
	if err != nil {
		t.Fatal(err)
	}
	if perm := info.Mode().Perm(); perm != 0o700 {
		t.Fatalf("new cache dir perm = %04o, want 0700", perm)
	}

	// Case 2: Existing permissive 0o755 directory is tightened to 0o700.
	existingDir := filepath.Join(t.TempDir(), "existing-cache-dir")
	if err := os.MkdirAll(existingDir, 0o755); err != nil { //nolint:gosec // G301: intentionally creates permissive 0o755 dir to verify tightening to 0o700
		t.Fatal(err)
	}
	if err := os.Chmod(existingDir, 0o755); err != nil { //nolint:gosec // G302: intentionally sets permissive 0o755 dir to verify tightening to 0o700
		t.Fatal(err)
	}
	store2, err := Open(filepath.Join(existingDir, "desktop-cache.db"))
	if err != nil {
		t.Fatalf("Open(existingDir): %v", err)
	}
	_ = store2.Close()

	info2, err := os.Stat(existingDir)
	if err != nil {
		t.Fatal(err)
	}
	if perm := info2.Mode().Perm(); perm != 0o700 {
		t.Fatalf("existing cache dir perm = %04o, want 0700", perm)
	}
}

func TestDeleteAccountMeta(t *testing.T) {
	ctx := context.Background()
	store, err := Open(filepath.Join(t.TempDir(), "desktop-cache.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = store.Close() }()

	if err := store.SetAccountMeta(ctx, "setting_proxy_url", "http://u:p@127.0.0.1:8080"); err != nil {
		t.Fatal(err)
	}
	if err := store.SetAccountMeta(ctx, "setting_timezone", "UTC"); err != nil {
		t.Fatal(err)
	}
	if err := store.DeleteAccountMeta(ctx, "setting_proxy_url"); err != nil {
		t.Fatal(err)
	}
	meta, err := store.GetAllAccountMeta(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if _, exists := meta["setting_proxy_url"]; exists {
		t.Fatalf("setting_proxy_url still present in account_meta: %+v", meta)
	}
	if meta["setting_timezone"] != "UTC" {
		t.Fatalf("setting_timezone = %q, want UTC", meta["setting_timezone"])
	}
}
