package main

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/ArchdevilForge/kairos/internal/types"
)

// fakePipeline drives run() without a real engine.
type fakePipeline struct {
	startedCh chan struct{} // closed when Start begins blocking
	startCh   chan error    // Start blocks until it can read a result or ctx ends
	stopped   atomic.Int32
	closed    atomic.Int32
	stopFunc  func(*fakePipeline)
}

func (f *fakePipeline) Start(ctx context.Context) error {
	if f.startedCh != nil {
		close(f.startedCh)
	}
	select {
	case err := <-f.startCh:
		return err
	case <-ctx.Done():
		return ctx.Err()
	}
}

func (f *fakePipeline) Stop() {
	f.stopped.Add(1)
	if f.stopFunc != nil {
		f.stopFunc(f)
	}
}

func (f *fakePipeline) Close() { f.closed.Add(1) }

func TestRun_PipelineEarlyErrorExitsNonNil(t *testing.T) {
	t.Parallel()
	f := &fakePipeline{startCh: make(chan error, 1)}
	wantErr := errors.New("ws feed dead")
	f.startCh <- wantErr

	err := run(context.Background(), f)
	if !errors.Is(err, wantErr) {
		t.Fatalf("run must surface early pipeline error, got %v", err)
	}
	if f.stopped.Load() == 0 || f.closed.Load() == 0 {
		t.Fatalf("stop/close not called: stopped=%d closed=%d", f.stopped.Load(), f.closed.Load())
	}
}

func TestRun_PipelineNilReturnIsStillFatal(t *testing.T) {
	t.Parallel()
	f := &fakePipeline{startCh: make(chan error, 1)}
	f.startCh <- nil // pipeline "finished" cleanly while daemon should run forever

	err := run(context.Background(), f)
	if !errors.Is(err, errPipelineExited) {
		t.Fatalf("clean early exit must still be fatal for the daemon, got %v", err)
	}
}

func TestRun_SignalShutdownIsClean(t *testing.T) {
	t.Parallel()
	f := &fakePipeline{
		startedCh: make(chan struct{}),
		startCh:   make(chan error),
	}
	ctx, cancel := context.WithCancel(context.Background())

	done := make(chan error, 1)
	go func() { done <- run(ctx, f) }()

	<-f.startedCh // deterministic: Start is now blocked
	cancel()      // simulated SIGTERM

	select {
	case err := <-done:
		if err != nil {
			t.Fatalf("signal shutdown must be clean, got %v", err)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("run did not return after cancellation")
	}
	if f.stopped.Load() == 0 || f.closed.Load() == 0 {
		t.Fatalf("stop/close not called: stopped=%d closed=%d", f.stopped.Load(), f.closed.Load())
	}
}

func TestRun_StopOrderIsStopWaitClose(t *testing.T) {
	t.Parallel()
	// Close must not run before Start has returned (exchanges are still in
	// use until then).
	stopCalled := make(chan struct{})
	f := &fakePipeline{
		startedCh: make(chan struct{}),
		startCh:   make(chan error, 1),
	}
	f.stopFunc = func(fp *fakePipeline) {
		close(stopCalled)
		// Verify Close has not run yet when Stop is called.
		if fp.closed.Load() != 0 {
			t.Errorf("Close called before Start returned")
		}
		fp.startCh <- context.Canceled
	}
	ctx, cancel := context.WithCancel(context.Background())

	done := make(chan error, 1)
	go func() { done <- run(ctx, f) }()

	<-f.startedCh
	cancel()
	<-stopCalled

	select {
	case err := <-done:
		if err != nil {
			t.Fatalf("expected clean shutdown, got %v", err)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("run hung")
	}
	if f.closed.Load() != 1 {
		t.Fatalf("close count: %d", f.closed.Load())
	}
}

func TestDaemonConfigAndHelpers(t *testing.T) {
	t.Parallel()

	// parseChatID
	id, err := parseChatID("123456789")
	if err != nil || id != 123456789 {
		t.Fatalf("parseChatID(123456789) = %d err=%v", id, err)
	}
	if _, err := parseChatID("not-a-number"); err == nil {
		t.Fatal("expected error for non-numeric chat ID")
	}

	// randomHexToken
	tok, err := randomHexToken(16)
	if err != nil || len(tok) != 32 {
		t.Fatalf("randomHexToken(16) = %q (len %d) err=%v", tok, len(tok), err)
	}

	// normalizeBoundAddr
	if got := normalizeBoundAddr("127.0.0.1:8080"); got != "127.0.0.1:8080" {
		t.Fatalf("normalizeBoundAddr(127.0.0.1:8080) = %q", got)
	}
	if got := normalizeBoundAddr("[::]:9090"); !strings.HasSuffix(got, ":9090") {
		t.Fatalf("normalizeBoundAddr([::]:9090) = %q", got)
	}
	if got := normalizeBoundAddr("invalid-addr"); got != "invalid-addr" {
		t.Fatalf("normalizeBoundAddr(invalid-addr) = %q", got)
	}

	// applyDesktopDaemonProfile & nil guard
	applyDesktopDaemonProfile(nil)
	cfg := &types.Config{}
	applyDesktopDaemonProfile(cfg)
	if !cfg.MarketPulse.Enabled || cfg.MarketPulse.ShadowMode || !cfg.MarketPulse.GateIndividualAlertsWhenQuiet ||
		cfg.MarketPulse.Stress.MinMedianReturnPct < 0.85 || cfg.MarketPulse.Leaders.Limit != 3 ||
		!cfg.InPlay.Enabled || !cfg.Opportunity.Enabled || !cfg.Notice.Enabled {
		t.Fatalf("unexpected desktop daemon profile: %+v", cfg)
	}

	// detectExplicitDesktopKeys + loadDaemonConfig
	dir := t.TempDir()
	missingPath := filepath.Join(dir, "missing.yaml")
	if gq, ip := detectExplicitDesktopKeys(missingPath); gq || ip {
		t.Fatalf("missing config should return false, false; got %v, %v", gq, ip)
	}

	// deskFallback=true loads defaults even when file does not exist.
	fallbackCfg, err := loadDaemonConfig(missingPath, true)
	if err != nil || !fallbackCfg.MarketPulse.Enabled || !fallbackCfg.InPlay.Enabled {
		t.Fatalf("loadDaemonConfig(fallback=true) = %+v err=%v", fallbackCfg, err)
	}

	// deskFallback=false fails on missing config file.
	if _, err := loadDaemonConfig(missingPath, false); err == nil {
		t.Fatal("expected error when deskFallback=false and config missing")
	}

	// Explicit false keys are preserved by applyDesktopDaemonProfileWithExplicit.
	yamlPath := filepath.Join(dir, "config.yaml")
	yamlBody := "marketPulse:\n  gateIndividualAlertsWhenQuiet: false\ninPlay:\n  enabled: false\n"
	if err := os.WriteFile(yamlPath, []byte(yamlBody), 0o600); err != nil {
		t.Fatal(err)
	}
	gq, ip := detectExplicitDesktopKeys(yamlPath)
	if !gq || !ip {
		t.Fatalf("expected explicit keys true, true; got %v, %v", gq, ip)
	}
	loadedCfg, err := loadDaemonConfig(yamlPath, true)
	if err != nil {
		t.Fatalf("loadDaemonConfig(existing): %v", err)
	}
	if loadedCfg.MarketPulse.GateIndividualAlertsWhenQuiet || loadedCfg.InPlay.Enabled {
		t.Fatalf("explicit false keys should be preserved: gateQuiet=%v inPlay=%v",
			loadedCfg.MarketPulse.GateIndividualAlertsWhenQuiet, loadedCfg.InPlay.Enabled)
	}

	// Invalid YAML returns false, false from detectExplicitDesktopKeys.
	badPath := filepath.Join(dir, "bad.yaml")
	if err := os.WriteFile(badPath, []byte(":::bad"), 0o600); err != nil {
		t.Fatal(err)
	}
	if gq2, ip2 := detectExplicitDesktopKeys(badPath); gq2 || ip2 {
		t.Fatalf("bad yaml should return false, false; got %v, %v", gq2, ip2)
	}

	// runMain returns error when config file is missing and deskListen is empty.
	if err := runMain(missingPath, "", false, ""); err == nil {
		t.Fatal("expected runMain error on missing config")
	}
}
