package data

import (
	"context"
	"os"
	"path/filepath"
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
