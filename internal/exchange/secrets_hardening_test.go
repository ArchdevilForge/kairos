package exchange

import (
	"errors"
	"fmt"
	"net/http"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"testing"
)

func TestSaveReadonlyKeys_RejectsControlCharacters(t *testing.T) {
	home := t.TempDir()
	t.Setenv("HOME", home)
	t.Setenv("USERPROFILE", home)

	secretsPath, err := SecretsFilePath()
	if err != nil {
		t.Fatal(err)
	}

	// Seed a valid secrets.env so we can verify rejected writes do not modify it.
	if err := SaveBybitReadonlyKeys("valid_key_1234", "valid_sec_5678"); err != nil {
		t.Fatalf("seed SaveBybitReadonlyKeys: %v", err)
	}
	origBytes, err := os.ReadFile(secretsPath) //nolint:gosec // G304: reads temp test secrets.env path
	if err != nil {
		t.Fatal(err)
	}

	badValues := []string{
		"key\nINJECTED=1",
		"key\rINJECTED=1",
		"key\x00value",
		"key\tvalue",
		"key\x07bell",
		"key\x7fdel",
		"trailing_newline\n",
		"\rleading_cr",
	}

	for _, bad := range badValues {
		if err := SaveBybitReadonlyKeys(bad, "ok_secret"); !errors.Is(err, ErrInvalidCredential) {
			t.Fatalf("SaveBybitReadonlyKeys(key=%q) = %v, want ErrInvalidCredential", bad, err)
		}
		if err := SaveBybitReadonlyKeys("ok_key", bad); !errors.Is(err, ErrInvalidCredential) {
			t.Fatalf("SaveBybitReadonlyKeys(secret=%q) = %v, want ErrInvalidCredential", bad, err)
		}
		if err := SaveOKXReadonlyKeys(bad, "ok_sec", "ok_pass"); !errors.Is(err, ErrInvalidCredential) {
			t.Fatalf("SaveOKXReadonlyKeys(key=%q) = %v, want ErrInvalidCredential", bad, err)
		}
		if err := SaveOKXReadonlyKeys("ok_key", bad, "ok_pass"); !errors.Is(err, ErrInvalidCredential) {
			t.Fatalf("SaveOKXReadonlyKeys(secret=%q) = %v, want ErrInvalidCredential", bad, err)
		}
		if err := SaveOKXReadonlyKeys("ok_key", "ok_sec", bad); !errors.Is(err, ErrInvalidCredential) {
			t.Fatalf("SaveOKXReadonlyKeys(pass=%q) = %v, want ErrInvalidCredential", bad, err)
		}
		if err := SaveProxyURL(bad); !errors.Is(err, ErrInvalidCredential) {
			t.Fatalf("SaveProxyURL(%q) = %v, want ErrInvalidCredential", bad, err)
		}
	}

	afterBytes, err := os.ReadFile(secretsPath) //nolint:gosec // G304: reads temp test secrets.env path
	if err != nil {
		t.Fatal(err)
	}
	if string(afterBytes) != string(origBytes) {
		t.Fatalf("secrets.env modified after rejected writes:\ngot:\n%s\nwant:\n%s", string(afterBytes), string(origBytes))
	}
}

func TestSaveReadonlyKeys_RejectsSymlink(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("symlink creation requires elevated privileges on Windows")
	}
	home := t.TempDir()
	t.Setenv("HOME", home)

	secretsPath, err := SecretsFilePath()
	if err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Dir(secretsPath), 0o700); err != nil {
		t.Fatal(err)
	}

	target := filepath.Join(t.TempDir(), "victim.txt")
	const sentinel = "DO_NOT_OVERWRITE\n"
	if err := os.WriteFile(target, []byte(sentinel), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(target, secretsPath); err != nil {
		t.Fatal(err)
	}

	if err := SaveBybitReadonlyKeys("bybit_key", "bybit_sec"); !errors.Is(err, ErrSecretsSymlink) {
		t.Fatalf("SaveBybitReadonlyKeys on symlink = %v, want ErrSecretsSymlink", err)
	}
	if err := SaveOKXReadonlyKeys("okx_key", "okx_sec", "okx_pass"); !errors.Is(err, ErrSecretsSymlink) {
		t.Fatalf("SaveOKXReadonlyKeys on symlink = %v, want ErrSecretsSymlink", err)
	}
	if err := SaveProxyURL("http://user:pass@127.0.0.1:8080"); !errors.Is(err, ErrSecretsSymlink) {
		t.Fatalf("SaveProxyURL on symlink = %v, want ErrSecretsSymlink", err)
	}

	got, err := os.ReadFile(target) //nolint:gosec // G304: reads temp test symlink target
	if err != nil {
		t.Fatal(err)
	}
	if string(got) != sentinel {
		t.Fatalf("symlink target was modified: got %q, want %q", string(got), sentinel)
	}

	// Also verify dangling symlink is rejected.
	if err := os.Remove(target); err != nil {
		t.Fatal(err)
	}
	if err := SaveBybitReadonlyKeys("bybit_key", "bybit_sec"); !errors.Is(err, ErrSecretsSymlink) {
		t.Fatalf("SaveBybitReadonlyKeys on dangling symlink = %v, want ErrSecretsSymlink", err)
	}
	if _, err := os.Stat(target); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("dangling symlink target should not be created, stat err=%v", err)
	}
}

func TestSaveReadonlyKeys_ConcurrentAtomicWritesAndPermissions(t *testing.T) {
	home := t.TempDir()
	t.Setenv("HOME", home)
	t.Setenv("USERPROFILE", home)

	secretsPath, err := SecretsFilePath()
	if err != nil {
		t.Fatal(err)
	}
	secretsDir := filepath.Dir(secretsPath)
	// Pre-create with permissive mode to verify 0o700 enforcement.
	if err := os.MkdirAll(secretsDir, 0o755); err != nil { //nolint:gosec // G301: intentionally creates permissive 0o755 dir to verify 0o700 enforcement
		t.Fatal(err)
	}
	if runtime.GOOS != "windows" {
		if err := os.Chmod(secretsDir, 0o755); err != nil { //nolint:gosec // G302: intentionally sets permissive 0o755 dir to verify 0o700 enforcement
			t.Fatal(err)
		}
	}

	const workers = 12
	var wg sync.WaitGroup
	errCh := make(chan error, workers*4)

	for i := 0; i < workers; i++ {
		i := i
		wg.Add(4)
		go func() {
			defer wg.Done()
			if err := SaveBybitReadonlyKeys(fmt.Sprintf("bybit_k_%d", i), fmt.Sprintf("bybit_s_%d", i)); err != nil {
				errCh <- err
			}
		}()
		go func() {
			defer wg.Done()
			if err := SaveBinanceReadonlyKeys(fmt.Sprintf("bin_k_%d", i), fmt.Sprintf("bin_s_%d", i)); err != nil {
				errCh <- err
			}
		}()
		go func() {
			defer wg.Done()
			if err := SaveOKXReadonlyKeys(fmt.Sprintf("okx_k_%d", i), fmt.Sprintf("okx_s_%d", i), fmt.Sprintf("okx_p_%d", i)); err != nil {
				errCh <- err
			}
		}()
		go func() {
			defer wg.Done()
			if err := SaveProxyURL(fmt.Sprintf("http://u%d:p%d@127.0.0.1:8080", i, i)); err != nil {
				errCh <- err
			}
		}()
	}
	wg.Wait()
	close(errCh)

	for err := range errCh {
		t.Fatalf("concurrent secrets write failed: %v", err)
	}

	if runtime.GOOS != "windows" {
		dirInfo, err := os.Stat(secretsDir)
		if err != nil {
			t.Fatal(err)
		}
		if perm := dirInfo.Mode().Perm(); perm != 0o700 {
			t.Fatalf("secrets dir perm = %04o, want 0700", perm)
		}
		fileInfo, err := os.Stat(secretsPath)
		if err != nil {
			t.Fatal(err)
		}
		if perm := fileInfo.Mode().Perm(); perm != 0o600 {
			t.Fatalf("secrets.env perm = %04o, want 0600", perm)
		}
	}

	// Verify no leftover temp files remain in secretsDir.
	entries, err := os.ReadDir(secretsDir)
	if err != nil {
		t.Fatal(err)
	}
	for _, ent := range entries {
		if strings.HasPrefix(ent.Name(), ".secrets.env.tmp-") {
			t.Fatalf("leftover temp file in secrets dir: %s", ent.Name())
		}
	}

	// Verify secrets.env is valid and contains all expected keys.
	kv := parseEnvFile(secretsPath)
	for _, reqKey := range []string{
		envBybitReadonlyKey,
		envBybitReadonlySecret,
		envBinanceReadonlyKey,
		envBinanceReadonlySecret,
		envOKXReadonlyKey,
		envOKXReadonlySecret,
		envOKXReadonlyPassphrase,
		envKairosProxy,
	} {
		if strings.TrimSpace(kv[reqKey]) == "" {
			t.Fatalf("missing or empty %s in secrets.env after concurrent writes: %+v", reqKey, kv)
		}
	}
}

func TestGetRedactedProxyURL_AndEnvPrecedence(t *testing.T) {
	defer func() { _ = SetProxyURL("") }()

	if err := SetProxyURL(""); err != nil {
		t.Fatal(err)
	}
	if got := GetRedactedProxyURL(); got != "" {
		t.Fatalf("GetRedactedProxyURL() when empty = %q, want empty", got)
	}

	if err := SetProxyURL("http://alice:supersecret@proxy.example.com:8080"); err != nil {
		t.Fatal(err)
	}
	if got := GetRedactedProxyURL(); got != "http://alice:xxxxx@proxy.example.com:8080" { //nolint:gosec // G101: dummy redacted proxy URL fixture
		t.Fatalf("GetRedactedProxyURL() = %q, want redacted URL", got)
	}
	if strings.Contains(GetRedactedProxyURL(), "supersecret") {
		t.Fatalf("GetRedactedProxyURL() leaked plaintext password: %q", GetRedactedProxyURL())
	}

	// KAIROS_PROXY env var must take highest precedence over configuredProxyURL at runtime.
	t.Setenv("KAIROS_PROXY", "socks5://envuser:envpass@127.0.0.1:1080")
	req, _ := http.NewRequest(http.MethodGet, "https://api.bybit.com/v5/market/time", nil)
	gotURL, err := proxyFromConfigOrEnv(req)
	if err != nil {
		t.Fatalf("proxyFromConfigOrEnv error: %v", err)
	}
	if gotURL == nil || gotURL.String() != "socks5://envuser:envpass@127.0.0.1:1080" {
		t.Fatalf("proxyFromConfigOrEnv = %v, want KAIROS_PROXY env override", gotURL)
	}
}
