package data

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"math"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"time"
)

const (
	envCoinGlassDecrypt     = "KAIROS_COINGLASS_DECRYPT"
	envCoinGlassPython      = "KAIROS_COINGLASS_PYTHON"
	envCoinGlassUsePy       = "KAIROS_COINGLASS_USE_PYTHON"
	envCoinGlassFetchScript = "KAIROS_COINGLASS_FETCH_SCRIPT"
)

var (
	kairosRootOnce sync.Once
	kairosRootVal  string

	decryptRootOnce sync.Once
	decryptRootVal  string

	fetchScriptOnce   sync.Once
	fetchScriptVal    string
	fetchScriptExists bool

	pythonPathOnce sync.Once
	pythonPathVal  string

	// findKairosRootFn is a test seam to observe root discovery invocations.
	findKairosRootFn = computeKairosRoot
)

// fetchCoinGlassViaPython calls scripts/coinglass_fetch.py (ArchdevilForge coinglass-decrypt)
// and decodes the unwrapped JSON payload into an untyped value.
func fetchCoinGlassViaPython(ctx context.Context, path string, params map[string]string, timeout time.Duration) (any, error) {
	raw, err := fetchCoinGlassViaPythonRaw(ctx, path, params, timeout)
	if err != nil {
		return nil, err
	}
	var payload any
	if err := json.Unmarshal(raw, &payload); err != nil {
		return nil, fmt.Errorf("coinglass python json: %w", err)
	}
	return payload, nil
}

// fetchCoinGlassViaPythonRaw calls scripts/coinglass_fetch.py (ArchdevilForge coinglass-decrypt)
// and returns the unwrapped JSON payload.
func fetchCoinGlassViaPythonRaw(ctx context.Context, path string, params map[string]string, timeout time.Duration) (json.RawMessage, error) {
	if !coinGlassUsePython() {
		return nil, fmt.Errorf("coinglass python disabled")
	}
	decryptRoot := resolveCoinGlassDecryptRoot()
	if decryptRoot == "" {
		return nil, fmt.Errorf("coinglass-decrypt path not found")
	}
	script, exists := resolveCoinGlassFetchScriptWithStatus()
	if !exists {
		return nil, fmt.Errorf("coinglass_fetch.py missing: %s", script)
	}

	reqCtx := ctx
	var cancel context.CancelFunc
	if timeout > 0 {
		reqCtx, cancel = context.WithTimeout(ctx, timeout)
		defer cancel()
	}

	timeoutSecs := 1
	if timeout > 0 {
		if s := int(math.Ceil(timeout.Seconds())); s > 1 {
			timeoutSecs = s
		}
	}

	python := resolveCoinGlassPython(decryptRoot)
	paramStr := encodeCoinGlassParams(params)
	cmd := exec.CommandContext(reqCtx, python, script, "--path", path, "--params", paramStr, "--timeout", fmt.Sprintf("%d", timeoutSecs))
	cmd.WaitDelay = 200 * time.Millisecond
	cmd.Env = buildCoinGlassPythonEnv(decryptRoot)

	var stderr bytes.Buffer
	cmd.Stderr = &stderr
	out, err := cmd.Output()
	if err != nil {
		msg := strings.TrimSpace(stderr.String())
		if msg == "" {
			msg = err.Error()
		}
		return nil, fmt.Errorf("coinglass python: %s", msg)
	}

	unwrapped, err := unwrapCoinGlassRaw(out)
	if err != nil {
		return nil, fmt.Errorf("coinglass python json: %w", err)
	}
	return unwrapped, nil
}

var coinGlassPythonEnvAllowlist = []string{
	"PATH",
	"HOME",
	"TMPDIR",
	"HTTP_PROXY",
	"HTTPS_PROXY",
	"NO_PROXY",
	"http_proxy",
	"https_proxy",
	"no_proxy",
	"SSL_CERT_FILE",
	"SSL_CERT_DIR",
}

func buildCoinGlassPythonEnv(decryptRoot string) []string {
	env := make([]string, 0, len(coinGlassPythonEnvAllowlist)+1)
	for _, key := range coinGlassPythonEnvAllowlist {
		if val, ok := os.LookupEnv(key); ok {
			env = append(env, key+"="+val)
		}
	}
	env = append(env, envCoinGlassDecrypt+"="+decryptRoot)
	return env
}

func coinGlassUsePython() bool {
	switch strings.ToLower(strings.TrimSpace(os.Getenv(envCoinGlassUsePy))) {
	case "1", "true", "yes", "on":
		return true
	default:
		return false
	}
}

func resolveCoinGlassDecryptRoot() string {
	if p := strings.TrimSpace(os.Getenv(envCoinGlassDecrypt)); p != "" {
		if st, err := os.Stat(filepath.Join(p, "decrypt.py")); err == nil && !st.IsDir() {
			return p
		}
		return ""
	}
	decryptRootOnce.Do(func() {
		for _, candidate := range coinGlassDecryptCandidates() {
			if st, err := os.Stat(filepath.Join(candidate, "decrypt.py")); err == nil && !st.IsDir() {
				decryptRootVal = candidate
				return
			}
		}
	})
	return decryptRootVal
}

func coinGlassDecryptCandidates() []string {
	root := findKairosRoot()
	// Sibling checkout: ../coinglass-decrypt (Xeron2000/coinglass-decrypt).
	sibling := filepath.Clean(filepath.Join(root, "..", "coinglass-decrypt"))
	return []string{sibling}
}

func findKairosRoot() string {
	kairosRootOnce.Do(func() {
		kairosRootVal = findKairosRootFn()
	})
	return kairosRootVal
}

func computeKairosRoot() string {
	wd, err := os.Getwd()
	if err != nil {
		return "."
	}
	dir := wd
	for i := 0; i < 8; i++ {
		if _, err := os.Stat(filepath.Join(dir, "go.mod")); err == nil {
			return dir
		}
		parent := filepath.Dir(dir)
		if parent == dir {
			break
		}
		dir = parent
	}
	return wd
}

func resolveCoinGlassFetchScript() string {
	script, _ := resolveCoinGlassFetchScriptWithStatus()
	return script
}

func resolveCoinGlassFetchScriptWithStatus() (string, bool) {
	if p := strings.TrimSpace(os.Getenv(envCoinGlassFetchScript)); p != "" {
		_, err := os.Stat(p)
		return p, err == nil
	}
	fetchScriptOnce.Do(func() {
		fetchScriptVal = filepath.Join(findKairosRoot(), "scripts", "coinglass_fetch.py")
		_, err := os.Stat(fetchScriptVal)
		fetchScriptExists = err == nil
	})
	return fetchScriptVal, fetchScriptExists
}

func resolveCoinGlassPython(decryptRoot string) string {
	if p := strings.TrimSpace(os.Getenv(envCoinGlassPython)); p != "" {
		return p
	}
	if decryptRoot == resolveCoinGlassDecryptRoot() {
		pythonPathOnce.Do(func() {
			pythonPathVal = computeCoinGlassPython(decryptRoot)
		})
		return pythonPathVal
	}
	return computeCoinGlassPython(decryptRoot)
}

func computeCoinGlassPython(decryptRoot string) string {
	venvPy := filepath.Join(decryptRoot, ".venv", "bin", "python")
	if st, err := os.Stat(venvPy); err == nil && !st.IsDir() {
		return venvPy
	}
	return "python3"
}

func encodeCoinGlassParams(params map[string]string) string {
	if len(params) == 0 {
		return ""
	}
	parts := make([]string, 0, len(params))
	for k, v := range params {
		parts = append(parts, k+"="+v)
	}
	return strings.Join(parts, ",")
}

func unwrapCoinGlassPayload(payload any) any {
	m, ok := payload.(map[string]any)
	if !ok {
		return payload
	}
	if d, has := m["data"]; has && len(m) <= 4 {
		return d
	}
	return payload
}

func unwrapCoinGlassRaw(raw []byte) (json.RawMessage, error) {
	trimmed := bytes.TrimSpace(raw)
	if !json.Valid(trimmed) {
		return nil, fmt.Errorf("invalid json payload")
	}
	var m map[string]json.RawMessage
	if err := json.Unmarshal(trimmed, &m); err == nil {
		if d, has := m["data"]; has && len(m) <= 4 {
			return d, nil
		}
	}
	return json.RawMessage(trimmed), nil
}
