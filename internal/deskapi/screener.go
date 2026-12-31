package deskapi

import (
	"context"
	"net/http"
	"sync"
	"time"

	"github.com/ArchdevilForge/kairos/internal/cache"
	"github.com/ArchdevilForge/kairos/internal/detector"
	"github.com/ArchdevilForge/kairos/internal/exchange"
	"github.com/ArchdevilForge/kairos/internal/types"
)

const (
	watchlistCacheTTL      = 30 * time.Second
	screenerRequestTimeout = 45 * time.Second
	deribitRequestTimeout  = 12 * time.Second
)

func (s *Server) newScreenerEngine() *detector.ScreenerEngine {
	return detector.NewScreenerEngine(detector.ScreenerDeps{
		FetchOIHistory: func(ctx context.Context, exName, symbol string, limit int) ([]detector.ScreenerOIPoint, error) {
			pts, err := exchange.FetchOIHistory1h(ctx, exName, symbol, limit)
			if err != nil {
				return nil, err
			}
			out := make([]detector.ScreenerOIPoint, len(pts))
			for i, p := range pts {
				out[i] = detector.ScreenerOIPoint{
					TimestampSec: p.TimestampSec,
					OI:           p.OI,
				}
			}
			return out, nil
		},
		FetchCryptoAllowlist: func(ctx context.Context, exName string) (map[string]bool, error) {
			_, allow, err := exchange.FetchCryptoPerpSymbols(ctx, exName)
			return allow, err
		},
		GetWatchlist: func(ctx context.Context) map[string]bool {
			return s.watchlistSymbolSet(ctx)
		},
		GetPulseState: func() types.MarketState {
			if s.pipeline == nil {
				return types.MarketStateQuiet
			}
			return s.pipeline.MarketPulseState()
		},
	})
}

func (s *Server) watchlistSymbolSet(ctx context.Context) map[string]bool {
	if s == nil || s.cache == nil {
		return map[string]bool{}
	}
	s.watchlistMu.RLock()
	if s.watchlistSet != nil && time.Since(s.watchlistAt) < watchlistCacheTTL {
		cp := make(map[string]bool, len(s.watchlistSet))
		for k, v := range s.watchlistSet {
			cp[k] = v
		}
		s.watchlistMu.RUnlock()
		return cp
	}
	s.watchlistMu.RUnlock()

	set, err := s.cache.WatchlistSymbolSet(ctx)
	if err != nil {
		s.watchlistMu.RLock()
		cp := make(map[string]bool, len(s.watchlistSet))
		for k, v := range s.watchlistSet {
			cp[k] = v
		}
		s.watchlistMu.RUnlock()
		return cp
	}

	s.watchlistMu.Lock()
	s.watchlistSet = set
	s.watchlistAt = time.Now()
	s.watchlistMu.Unlock()

	cp := make(map[string]bool, len(set))
	for k, v := range set {
		cp[k] = v
	}
	return cp
}

func (s *Server) invalidateWatchlistCache() {
	if s == nil {
		return
	}
	s.watchlistMu.Lock()
	s.watchlistSet = nil
	s.watchlistAt = time.Time{}
	s.watchlistMu.Unlock()
}

func (s *Server) isWatchlisted(symbol string) bool {
	sym := canonicalSymbol(symbol)
	if sym == "" || s == nil || s.cache == nil {
		return false
	}
	s.watchlistMu.RLock()
	cached := s.watchlistSet
	fresh := cached != nil && time.Since(s.watchlistAt) < watchlistCacheTTL
	val := cached[sym]
	s.watchlistMu.RUnlock()
	if fresh {
		return val
	}
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	return s.watchlistSymbolSet(ctx)[sym]
}

func (s *Server) warmDeribitOptionsAsync() {
	if s == nil || s.bgCtx.Err() != nil {
		return
	}
	s.optionsWarmMu.Lock()
	if s.optionsWarming || s.bgCtx.Err() != nil {
		s.optionsWarmMu.Unlock()
		return
	}
	s.optionsWarming = true
	s.bgWG.Add(1)
	s.optionsWarmMu.Unlock()

	go func() {
		defer func() {
			s.optionsWarmMu.Lock()
			s.optionsWarming = false
			s.optionsWarmMu.Unlock()
			s.bgWG.Done()
		}()
		ctx, cancel := context.WithTimeout(s.bgCtx, deribitRequestTimeout)
		defer cancel()
		_ = exchange.FetchDeribitOptionsAll(ctx)
	}()
}

// -----------------------------------------------------------------------------
// Screener & Watchlist handlers
// -----------------------------------------------------------------------------

func (s *Server) handleScreener(w http.ResponseWriter, r *http.Request) {
	refreshParam := r.URL.Query().Get("refresh")
	refresh := refreshParam == "1" || refreshParam == "true"

	ex := s.ohlcvFetcher()
	var (
		snap    detector.ScreenerSnapshot
		options map[string]exchange.DeribitOptionsPulse
	)

	if refresh {
		var wg sync.WaitGroup
		wg.Add(2)
		go func() {
			defer wg.Done()
			scanCtx, cancel := context.WithTimeout(r.Context(), screenerRequestTimeout)
			defer cancel()
			snap = s.screener.Get(scanCtx, ex, true)
		}()
		go func() {
			defer wg.Done()
			optCtx, cancel := context.WithTimeout(r.Context(), deribitRequestTimeout)
			defer cancel()
			options = exchange.FetchDeribitOptionsAll(optCtx)
		}()
		wg.Wait()
	} else {
		snap = s.screener.Get(r.Context(), ex, false)
		var optFresh bool
		options, optFresh = exchange.CachedDeribitOptionsAll()
		if !optFresh {
			s.warmDeribitOptionsAsync()
		}
	}

	optionsList := make([]exchange.DeribitOptionsPulse, 0, len(options))
	for _, cur := range []string{"BTC", "ETH"} {
		if opt, ok := options[cur]; ok {
			optionsList = append(optionsList, opt)
		}
	}
	if snap.Items == nil {
		snap.Items = []detector.ScreenerItem{}
	}

	writeJSON(w, http.StatusOK, ScreenerResponse{
		Exchange:         snap.Exchange,
		UpdatedAt:        snap.UpdatedAt,
		Stale:            snap.Stale,
		Refreshing:       snap.Refreshing,
		BTCChange24hPct:  snap.BTCChange24hPct,
		MarketPulseState: snap.MarketPulseState,
		Options:          optionsList,
		Items:            snap.Items,
		Error:            snap.Error,
	})
}

func (s *Server) handleListWatchlist(w http.ResponseWriter, r *http.Request) {
	if s.cache == nil {
		writeJSON(w, http.StatusOK, WatchlistListResponse{Items: []cache.WatchlistItem{}})
		return
	}
	items, err := s.cache.ListWatchlist(r.Context())
	if err != nil {
		writeError(w, http.StatusInternalServerError, err.Error(), "CACHE_ERROR")
		return
	}
	if items == nil {
		items = []cache.WatchlistItem{}
	}
	writeJSON(w, http.StatusOK, WatchlistListResponse{Items: items})
}

func (s *Server) handleUpsertWatchlist(w http.ResponseWriter, r *http.Request) {
	if s.cache == nil {
		writeError(w, http.StatusServiceUnavailable, "cache store unavailable", "CACHE_UNAVAILABLE")
		return
	}
	var req UpsertWatchlistRequest
	if err := decodeJSON(w, r, &req); err != nil {
		writeError(w, http.StatusBadRequest, err.Error(), "INVALID_JSON")
		return
	}
	sym := canonicalSymbol(req.Symbol)
	if sym == "" {
		writeError(w, http.StatusBadRequest, "symbol is required", "INVALID_SYMBOL")
		return
	}
	tier := req.Tier
	if tier <= 0 {
		tier = 1
	}
	item, err := s.cache.UpsertWatchlistItem(r.Context(), cache.WatchlistItem{
		Symbol: sym,
		Tier:   tier,
		Note:   req.Note,
	})
	if err != nil {
		writeError(w, http.StatusInternalServerError, err.Error(), "CACHE_ERROR")
		return
	}
	s.invalidateWatchlistCache()
	writeJSON(w, http.StatusOK, WatchlistItemResponse{Item: item})
}

func (s *Server) handleDeleteWatchlist(w http.ResponseWriter, r *http.Request) {
	sym := canonicalSymbol(r.URL.Query().Get("symbol"))
	if sym == "" {
		writeError(w, http.StatusBadRequest, "symbol query param required", "INVALID_SYMBOL")
		return
	}
	if s.cache != nil {
		if err := s.cache.DeleteWatchlistItem(r.Context(), sym); err != nil {
			writeError(w, http.StatusInternalServerError, err.Error(), "CACHE_ERROR")
			return
		}
		s.invalidateWatchlistCache()
	}
	writeJSON(w, http.StatusOK, map[string]bool{"ok": true})
}
