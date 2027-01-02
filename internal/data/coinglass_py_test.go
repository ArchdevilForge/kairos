package data

import (
	"context"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

func TestCoinGlassUsePython_Disabled(t *testing.T) {
	t.Setenv(envCoinGlassUsePy, "0")
	if coinGlassUsePython() {
		t.Fatal("expected disabled")
	}
}

func TestCoinGlassUsePython_DefaultOffWithSiblingDecrypt(t *testing.T) {
	workspace := t.TempDir()
	kairosDir := filepath.Join(workspace, "kairos")
	siblingDir := filepath.Join(workspace, "coinglass-decrypt")
	if err := os.MkdirAll(kairosDir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(siblingDir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(kairosDir, "go.mod"), []byte("module example.com/kairos\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(siblingDir, "decrypt.py"), []byte("# stub\n"), 0o644); err != nil {
		t.Fatal(err)
	}

	origRootVal := kairosRootVal
	origDecryptVal := decryptRootVal
	t.Cleanup(func() {
		kairosRootOnce = sync.Once{}
		kairosRootVal = origRootVal
		decryptRootOnce = sync.Once{}
		decryptRootVal = origDecryptVal
	})
	kairosRootOnce = sync.Once{}
	decryptRootOnce = sync.Once{}

	t.Chdir(kairosDir)
	t.Setenv(envCoinGlassDecrypt, "")
	t.Setenv(envCoinGlassUsePy, "")

	// Sibling decrypt.py is still discoverable, but Python fallback must stay off by default.
	if got := resolveCoinGlassDecryptRoot(); got != siblingDir {
		t.Fatalf("resolveCoinGlassDecryptRoot() = %q, want %q", got, siblingDir)
	}
	if coinGlassUsePython() {
		t.Fatal("expected coinGlassUsePython() to be false when KAIROS_COINGLASS_USE_PYTHON is unset")
	}

	for _, truthy := range []string{"1", "true", "TRUE", "yes", "on"} {
		t.Setenv(envCoinGlassUsePy, truthy)
		if !coinGlassUsePython() {
			t.Fatalf("expected coinGlassUsePython() to be true for %q", truthy)
		}
	}
}

func TestBuildCoinGlassPythonEnv_StripsSecrets(t *testing.T) {
	t.Setenv("TELEGRAM_BOT_TOKEN", "secret-telegram-token")
	t.Setenv("BINANCE_API_SECRET", "secret-binance-key")
	t.Setenv("HTTPS_PROXY", "http://proxy.internal:8080")
	t.Setenv("no_proxy", "localhost,127.0.0.1")

	envList := buildCoinGlassPythonEnv("/tmp/coinglass-decrypt")
	envMap := make(map[string]string, len(envList))
	for _, entry := range envList {
		k, v, ok := strings.Cut(entry, "=")
		if !ok {
			t.Fatalf("invalid env entry %q", entry)
		}
		envMap[k] = v
	}

	if _, ok := envMap["TELEGRAM_BOT_TOKEN"]; ok {
		t.Fatal("TELEGRAM_BOT_TOKEN should not be forwarded")
	}
	if _, ok := envMap["BINANCE_API_SECRET"]; ok {
		t.Fatal("BINANCE_API_SECRET should not be forwarded")
	}
	if envMap[envCoinGlassDecrypt] != "/tmp/coinglass-decrypt" {
		t.Fatalf("KAIROS_COINGLASS_DECRYPT = %q, want /tmp/coinglass-decrypt", envMap[envCoinGlassDecrypt])
	}
	if envMap["HTTPS_PROXY"] != "http://proxy.internal:8080" {
		t.Fatalf("HTTPS_PROXY = %q, want http://proxy.internal:8080", envMap["HTTPS_PROXY"])
	}
	if envMap["no_proxy"] != "localhost,127.0.0.1" {
		t.Fatalf("no_proxy = %q, want localhost,127.0.0.1", envMap["no_proxy"])
	}
}

func TestFetchCoinGlassViaPython_StripsSecretEnvInSubprocess(t *testing.T) {
	if _, err := exec.LookPath("python3"); err != nil {
		t.Skip("python3 not found in PATH")
	}

	decryptRoot := t.TempDir()
	if err := os.WriteFile(filepath.Join(decryptRoot, "decrypt.py"), []byte("# stub\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	scriptPath := filepath.Join(t.TempDir(), "dump_env.py")
	scriptBody := "import json, os\nprint(json.dumps({'data': dict(os.environ)}))\n"
	if err := os.WriteFile(scriptPath, []byte(scriptBody), 0o755); err != nil {
		t.Fatal(err)
	}

	t.Setenv(envCoinGlassUsePy, "1")
	t.Setenv(envCoinGlassDecrypt, decryptRoot)
	t.Setenv("KAIROS_COINGLASS_FETCH_SCRIPT", scriptPath)
	t.Setenv(envCoinGlassPython, "python3")
	t.Setenv("TELEGRAM_BOT_TOKEN", "top-secret-token")
	t.Setenv("EXCHANGE_API_SECRET", "top-secret-exchange")
	t.Setenv("HTTPS_PROXY", "http://127.0.0.1:8888")

	got, err := fetchCoinGlassViaPython(context.Background(), "/api/test", nil, 5*time.Second)
	if err != nil {
		t.Fatalf("fetchCoinGlassViaPython: %v", err)
	}
	envMap, ok := got.(map[string]any)
	if !ok {
		t.Fatalf("expected map[string]any, got %T", got)
	}
	if _, leaked := envMap["TELEGRAM_BOT_TOKEN"]; leaked {
		t.Fatal("TELEGRAM_BOT_TOKEN leaked into Python subprocess")
	}
	if _, leaked := envMap["EXCHANGE_API_SECRET"]; leaked {
		t.Fatal("EXCHANGE_API_SECRET leaked into Python subprocess")
	}
	if envMap[envCoinGlassDecrypt] != decryptRoot {
		t.Fatalf("KAIROS_COINGLASS_DECRYPT = %v, want %q", envMap[envCoinGlassDecrypt], decryptRoot)
	}
	if envMap["HTTPS_PROXY"] != "http://127.0.0.1:8888" {
		t.Fatalf("HTTPS_PROXY = %v, want http://127.0.0.1:8888", envMap["HTTPS_PROXY"])
	}
}

func TestResolveCoinGlassDecryptRoot_FromEnv(t *testing.T) {
	root := t.TempDir()
	if err := os.WriteFile(filepath.Join(root, "decrypt.py"), []byte("# stub\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	t.Setenv(envCoinGlassDecrypt, root)
	got := resolveCoinGlassDecryptRoot()
	if got != root {
		t.Fatalf("got %q want %q", got, root)
	}
}

func TestFetchMarketCapMap_LivePython(t *testing.T) {
	if os.Getenv("KAIROS_LIVE") == "" {
		t.Skip("set KAIROS_LIVE=1 to run")
	}
	decrypt := os.Getenv(envCoinGlassDecrypt)
	if decrypt == "" {
		decrypt = filepath.Clean(filepath.Join(findKairosRoot(), "..", "coinglass-decrypt"))
	}
	if _, err := os.Stat(filepath.Join(decrypt, "decrypt.py")); err != nil {
		t.Skip("coinglass-decrypt not available; set KAIROS_COINGLASS_DECRYPT")
	}
	t.Setenv(envCoinGlassDecrypt, decrypt)
	t.Setenv(envCoinGlassUsePy, "1")

	m, err := FetchMarketCapMap(context.Background(), 20*time.Second)
	if err != nil {
		t.Fatal(err)
	}
	if m["BTC"] <= 0 {
		t.Fatalf("BTC market cap missing: %v", m["BTC"])
	}
}

func TestFindKairosRoot_CachedOnce(t *testing.T) {
	origFn := findKairosRootFn
	origRootVal := kairosRootVal
	origDecryptVal := decryptRootVal
	origScriptVal := fetchScriptVal
	origScriptExists := fetchScriptExists
	origPythonVal := pythonPathVal
	t.Cleanup(func() {
		findKairosRootFn = origFn
		kairosRootOnce = sync.Once{}
		kairosRootVal = origRootVal
		decryptRootOnce = sync.Once{}
		decryptRootVal = origDecryptVal
		fetchScriptOnce = sync.Once{}
		fetchScriptVal = origScriptVal
		fetchScriptExists = origScriptExists
		pythonPathOnce = sync.Once{}
		pythonPathVal = origPythonVal
	})

	t.Setenv(envCoinGlassUsePy, "")
	t.Setenv(envCoinGlassDecrypt, "")
	t.Setenv(envCoinGlassFetchScript, "")
	t.Setenv(envCoinGlassPython, "")

	kairosRootOnce = sync.Once{}
	decryptRootOnce = sync.Once{}
	fetchScriptOnce = sync.Once{}
	pythonPathOnce = sync.Once{}

	var calls atomic.Int32
	tmpRoot := t.TempDir()
	findKairosRootFn = func() string {
		calls.Add(1)
		return tmpRoot
	}

	for i := 0; i < 10; i++ {
		if got := findKairosRoot(); got != tmpRoot {
			t.Fatalf("findKairosRoot = %q, want %q", got, tmpRoot)
		}
		_ = resolveCoinGlassDecryptRoot()
		_ = resolveCoinGlassFetchScript()
		_ = resolveCoinGlassPython(resolveCoinGlassDecryptRoot())
		_ = coinGlassUsePython()
	}

	if got := calls.Load(); got != 1 {
		t.Fatalf("findKairosRootFn called %d times, want 1", got)
	}
}
