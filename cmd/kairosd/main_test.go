package main

import (
	"testing"

	"github.com/ArchdevilForge/kairos/internal/types"
)

func TestParseChatID(t *testing.T) {
	id, err := parseChatID("-1001234567890")
	if err != nil || id != -1001234567890 {
		t.Fatalf("got (%d, %v)", id, err)
	}
	_, err = parseChatID("not-a-number")
	if err == nil {
		t.Fatal("expected error")
	}
}

func TestApplyDesktopDaemonProfile_PreservesStressThreshold(t *testing.T) {
	cfg := &types.Config{}
	cfg.MarketPulse.Stress.MinMedianReturnPct = 0.5
	applyDesktopDaemonProfile(cfg)
	if cfg.MarketPulse.Stress.MinMedianReturnPct != 0.5 {
		t.Fatalf("stress.minMedianReturnPct = %v, want 0.5 (must not clamp to 0.85)", cfg.MarketPulse.Stress.MinMedianReturnPct)
	}
}
