package engine

import (
	"context"
	"errors"
	"time"

	"github.com/ArchdevilForge/kairos/internal/data"
)

const (
	defaultMarketCapSyncTimeout = 5 * time.Second
	defaultMarketCapBgTimeout   = 30 * time.Second
)

func (p *Pipeline) marketCapSyncBudget() time.Duration {
	if p.marketCapSyncTimeout > 0 {
		return p.marketCapSyncTimeout
	}
	return defaultMarketCapSyncTimeout
}

func (p *Pipeline) marketCapBgBudget() time.Duration {
	if p.marketCapBgTimeout > 0 {
		return p.marketCapBgTimeout
	}
	return defaultMarketCapBgTimeout
}

// loadMarketCapsBounded runs market-cap loading synchronously within a short
// startup/refresh budget. If the initial attempt times out while the pipeline
// context is still active, it triggers a non-blocking background refresh.
func (p *Pipeline) loadMarketCapsBounded(ctx context.Context) {
	if p.loadMarketCaps(ctx) && ctx.Err() == nil {
		p.triggerBackgroundMarketCapRefresh(ctx)
	}
}

func (p *Pipeline) triggerBackgroundMarketCapRefresh(ctx context.Context) {
	if !p.marketCapBgRunning.CompareAndSwap(false, true) {
		return
	}
	go func() {
		defer p.marketCapBgRunning.Store(false)
		_ = p.fetchAndStoreMarketCaps(ctx, p.marketCapBgBudget())
	}()
}

// loadMarketCaps fetches market-cap ranks once within the configured sync
// budget. Returns true if the fetch timed out.
func (p *Pipeline) loadMarketCaps(ctx context.Context) bool {
	if !p.cfg.AlertPolicy.LiquidityWeight.Enabled {
		return false
	}
	if ctx.Err() != nil {
		return false
	}
	return p.fetchAndStoreMarketCaps(ctx, p.marketCapSyncBudget())
}

func (p *Pipeline) fetchAndStoreMarketCaps(ctx context.Context, timeout time.Duration) bool {
	if !p.cfg.AlertPolicy.LiquidityWeight.Enabled || ctx.Err() != nil {
		return false
	}

	reqCtx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()

	entries, err := data.FetchMarketCapRankEntries(reqCtx, timeout)
	if err != nil || len(entries) == 0 {
		timedOut := errors.Is(err, context.DeadlineExceeded) || errors.Is(reqCtx.Err(), context.DeadlineExceeded)
		p.log.Warn("market cap fetch failed", "error", err, "timed_out", timedOut)
		return timedOut
	}

	caps := make(map[string]float64, len(entries))
	for k, e := range entries {
		if e.CapUSD > 0 {
			caps[k] = e.CapUSD
		}
	}

	refCap, universeMax := marketCapReference(caps, p.allSymbolsSnapshot())
	if refCap <= 0 && len(entries) == 0 {
		p.log.Warn("market cap reference unavailable; liquidity weight disabled until next refresh")
		return false
	}

	p.liqMu.Lock()
	if len(entries) > 0 {
		p.marketCapEntries = entries
	}
	if refCap > 0 {
		p.marketCapByCoin = caps
		p.marketCapRefUSD = refCap
	} else {
		p.log.Warn("market cap reference unavailable; liquidity weight disabled until next refresh")
	}
	p.liqMu.Unlock()

	p.log.Info("market caps loaded",
		"coins", len(caps),
		"entries", len(entries),
		"reference_usd", refCap,
		"universe_max_usd", universeMax,
	)
	return false
}
