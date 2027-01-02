package exchange

import (
	"context"
	"sync"
	"time"
)

type tradableFetchCall struct {
	done    chan struct{}
	catalog []TradableInstrument
	allow   map[string]bool
	err     error
}

// tradableCatalogCache caches an exchange's tradable perpetual catalog with
// single-flight refresh, generation-based invalidation, stale-while-revalidate
// TTL semantics, and non-blocking symbol resolution.
type tradableCatalogCache struct {
	mu           sync.Mutex
	gen          uint64
	fetchedAt    time.Time
	allow        map[string]bool
	catalog      []TradableInstrument
	inFlight     *tradableFetchCall
	ttl          time.Duration
	fetchTimeout time.Duration
	prepareFetch func() func(ctx context.Context) ([]TradableInstrument, map[string]bool, error)
	fetch        func(ctx context.Context) ([]TradableInstrument, map[string]bool, error)
}

func cloneTradableCatalogResult(catalog []TradableInstrument, allow map[string]bool) ([]TradableInstrument, map[string]bool) {
	allowCopy := make(map[string]bool, len(allow))
	for k, v := range allow {
		allowCopy[k] = v
	}
	return append([]TradableInstrument(nil), catalog...), allowCopy
}

func (c *tradableCatalogCache) effectiveTTL() time.Duration {
	if c.ttl > 0 {
		return c.ttl
	}
	return cryptoCacheTTL
}

func (c *tradableCatalogCache) effectiveFetchTimeout() time.Duration {
	if c.fetchTimeout > 0 {
		return c.fetchTimeout
	}
	return 15 * time.Second
}

func (c *tradableCatalogCache) reset() {
	c.mu.Lock()
	c.gen++
	c.fetchedAt = time.Time{}
	c.allow = nil
	c.catalog = nil
	c.inFlight = nil
	c.mu.Unlock()
}

func (c *tradableCatalogCache) tryGet() ([]TradableInstrument, map[string]bool, bool) {
	c.mu.Lock()
	if len(c.allow) == 0 {
		c.mu.Unlock()
		return nil, nil, false
	}
	catalogCopy, allowCopy := cloneTradableCatalogResult(c.catalog, c.allow)
	if time.Since(c.fetchedAt) >= c.effectiveTTL() {
		_ = c.startFetchLocked()
	}
	c.mu.Unlock()
	return catalogCopy, allowCopy, true
}

func (c *tradableCatalogCache) resolveNonBlocking(sym string) (string, bool, bool) {
	c.mu.Lock()
	if len(c.allow) == 0 {
		c.mu.Unlock()
		return sym, false, false
	}
	allowed := c.allow[sym]
	resolved := sym
	if !allowed {
		if r, ok := ResolveTradableSymbol(c.catalog, sym); ok && c.allow[r] {
			resolved = r
			allowed = true
		}
	}
	if time.Since(c.fetchedAt) >= c.effectiveTTL() {
		_ = c.startFetchLocked()
	}
	c.mu.Unlock()
	return resolved, true, allowed
}

func (c *tradableCatalogCache) resolveCached(ctx context.Context, sym string) (string, bool, bool) {
	if resolved, allowKnown, allowed := c.resolveNonBlocking(sym); allowKnown {
		return resolved, true, allowed
	}

	catalog, allow, err := c.fetchCatalog(ctx)
	if err != nil || len(allow) == 0 {
		return sym, false, false
	}
	if allow[sym] {
		return sym, true, true
	}
	if resolved, ok := ResolveTradableSymbol(catalog, sym); ok && allow[resolved] {
		return resolved, true, true
	}
	return sym, true, false
}

func (c *tradableCatalogCache) startFetchLocked() *tradableFetchCall {
	call := c.inFlight
	if call != nil {
		return call
	}
	gen := c.gen
	call = &tradableFetchCall{done: make(chan struct{})}
	c.inFlight = call

	fetchFn := c.fetch
	if c.prepareFetch != nil {
		fetchFn = c.prepareFetch()
	}
	timeout := c.effectiveFetchTimeout()

	go func() {
		fetchCtx, cancel := context.WithTimeout(context.Background(), timeout)
		defer cancel()

		catalog, allow, err := fetchFn(fetchCtx)

		c.mu.Lock()
		if err == nil && c.gen == gen {
			c.allow = allow
			c.catalog = catalog
			c.fetchedAt = time.Now()
		}
		if c.inFlight == call {
			c.inFlight = nil
		}
		call.catalog = catalog
		call.allow = allow
		call.err = err
		close(call.done)
		c.mu.Unlock()
	}()
	return call
}

func (c *tradableCatalogCache) fetchCatalog(ctx context.Context) ([]TradableInstrument, map[string]bool, error) {
	if ctx == nil {
		ctx = context.Background()
	}

	c.mu.Lock()
	if len(c.allow) > 0 {
		catalogCopy, allowCopy := cloneTradableCatalogResult(c.catalog, c.allow)
		if time.Since(c.fetchedAt) >= c.effectiveTTL() {
			_ = c.startFetchLocked()
		}
		c.mu.Unlock()
		return catalogCopy, allowCopy, nil
	}
	call := c.startFetchLocked()
	c.mu.Unlock()

	select {
	case <-call.done:
		if call.err != nil {
			return nil, nil, call.err
		}
		catalogCopy, allowCopy := cloneTradableCatalogResult(call.catalog, call.allow)
		return catalogCopy, allowCopy, nil
	case <-ctx.Done():
		return nil, nil, ctx.Err()
	}
}
