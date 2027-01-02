package utils_test

import (
	"encoding/json"
	"os"
	"path/filepath"
	"testing"

	"github.com/ArchdevilForge/kairos/internal/utils"
)

func TestNewBlacklist_LoadsFile(t *testing.T) {
	home := t.TempDir()
	cfgDir := filepath.Join(home, ".config", "kairos")
	if err := os.MkdirAll(cfgDir, 0o750); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(cfgDir, "blacklist.txt"), []byte(" btc/usdt:usdt \n\nDOGE/USDT:USDT\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	t.Setenv("HOME", home)

	b := utils.NewBlacklist()
	if !b.IsBlocked("BTC/USDT:USDT") || !b.IsBlocked("DOGE/USDT:USDT") {
		t.Fatal("expected blocked symbols from file")
	}
	if b.IsBlocked("ETH/USDT:USDT") {
		t.Fatal("unexpected block")
	}
}

func TestExtractLastPrice_NestedInfo(t *testing.T) {
	t.Parallel()
	ticker := map[string]any{
		"info": map[string]any{"markPx": "123.45"},
	}
	v := utils.ExtractLastPrice(ticker)
	if v == nil || *v != 123.45 {
		t.Fatalf("nested markPx: %v", v)
	}
}

func TestExtractQuoteVolume_BaseTimesPrice(t *testing.T) {
	t.Parallel()
	ticker := map[string]any{
		"baseVolume": 10.0,
		"last":       2.5,
	}
	if got := utils.ExtractQuoteVolume(ticker); got != 25.0 {
		t.Fatalf("base*price: got %v", got)
	}

	nested := map[string]any{
		"info": map[string]any{"volUsd24h": "1000"},
	}
	if utils.ExtractQuoteVolume(nested) != 1000 {
		t.Fatal("nested volUsd24h")
	}
}

func TestFirstFloat_JSONNumber(t *testing.T) {
	t.Parallel()
	m := map[string]any{"n": json.Number("9.5")}
	v := utils.FirstFloat(m, []string{"n"})
	if v == nil || *v != 9.5 {
		t.Fatalf("json.Number: %v", v)
	}
}

func TestLooksLikeUSDTPerpetual(t *testing.T) {
	t.Parallel()
	if !utils.LooksLikeUSDTPerpetual("BTC/USDT:USDT", nil) {
		t.Fatal("canonical symbol")
	}
	info := map[string]any{"info": map[string]any{"instType": "SWAP"}}
	if !utils.LooksLikeUSDTPerpetual("BTCUSDT", info) {
		t.Fatal("swap info")
	}
	perp := map[string]any{"info": map[string]any{"contractType": "PERPETUAL"}}
	if !utils.LooksLikeUSDTPerpetual("ETH", perp) {
		t.Fatal("perpetual contract")
	}
	if utils.LooksLikeUSDTPerpetual("ETH", map[string]any{}) {
		t.Fatal("no info should be false")
	}
}
