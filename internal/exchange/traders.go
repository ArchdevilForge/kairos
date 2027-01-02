package exchange

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"math"
	"net/http"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"

	"golang.org/x/sync/singleflight"
)

const (
	binanceCopyQueryURL    = "https://www.binance.com/bapi/futures/v1/friendly/future/copy-trade/home-page/query-list"
	binanceCopyPosHistURL  = "https://www.binance.com/bapi/futures/v1/friendly/future/copy-trade/lead-portfolio/position-history"
	binanceCopyLivePosURL  = "https://www.binance.com/bapi/futures/v1/friendly/future/copy-trade/lead-data/positions"
	okxCopyLeadTradersURL  = "https://www.okx.com/api/v5/copytrading/public-lead-traders"
	okxCopyPosHistURL      = "https://www.okx.com/api/v5/copytrading/public-subpositions-history"
	okxCopyLivePosURL      = "https://www.okx.com/api/v5/copytrading/public-current-subpositions"
	hyperliquidLeaderURL   = "https://stats-data.hyperliquid.xyz/Mainnet/leaderboard"
	hyperliquidInfoURL     = "https://api.hyperliquid.xyz/info"
	traderBrowserUA        = "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"
	traderListCacheTTL     = 10 * time.Minute
	hlLeaderboardCacheTTL  = 30 * time.Minute
	traderRecordsCacheTTL  = 3 * time.Minute
	maxTraderRecordsCached = 96
	defaultHLScanLimit     = 1600
	defaultHLCollectTarget = 120
	maxTraderHTTPBodyBytes = 8 * 1024 * 1024
)

// TraderProfile summarizes a public perpetual lead trader from Binance, OKX, or Hyperliquid,
// or an embedded historical snapshot.
type TraderProfile struct {
	ID            string  `json:"id"`
	Source        string  `json:"source"`
	ExternalID    string  `json:"external_id"`
	Nickname      string  `json:"nickname"`
	ROI30d        float64 `json:"roi_30d"`
	PnL30d        float64 `json:"pnl_30d"`
	WinRate       float64 `json:"win_rate"`
	AUM           float64 `json:"aum"`
	MDD           float64 `json:"mdd"`
	AccountValue  float64 `json:"account_value,omitempty"`
	LeadDays      int     `json:"lead_days"`
	Followers     int     `json:"followers"`
	Snapshot      bool    `json:"snapshot,omitempty"`
	Pinned        bool    `json:"pinned,omitempty"`
	Venue         string  `json:"venue,omitempty"`
	SourceURL     string  `json:"source_url,omitempty"`
	DataAsOf      string  `json:"data_as_of,omitempty"`
	DeliveryCount int     `json:"delivery_count,omitempty"`
	Disclaimer    string  `json:"disclaimer,omitempty"`
}

// TraderDelivery represents a completed or partially closed perpetual delivery order.
type TraderDelivery struct {
	ID          string  `json:"id"`
	TraderID    string  `json:"trader_id"`
	TraderName  string  `json:"trader_name"`
	Source      string  `json:"source"`
	Symbol      string  `json:"symbol"`
	Side        string  `json:"side"`
	OpenTime    int64   `json:"open_time"`
	CloseTime   int64   `json:"close_time"`
	EntryPrice  float64 `json:"entry_price"`
	ExitPrice   float64 `json:"exit_price"`
	Leverage    float64 `json:"leverage"`
	Size        float64 `json:"size"`
	Margin      float64 `json:"margin"`
	RealizedPnL float64 `json:"realized_pnl"`
	ROIPct      float64 `json:"roi_pct"`
	Status      string  `json:"status"`
}

// TraderLivePosition describes a currently open perpetual position of a public trader.
type TraderLivePosition struct {
	TraderID      string  `json:"trader_id"`
	TraderName    string  `json:"trader_name"`
	Source        string  `json:"source"`
	Symbol        string  `json:"symbol"`
	Side          string  `json:"side"`
	EntryPrice    float64 `json:"entry_price"`
	MarkPrice     float64 `json:"mark_price"`
	Leverage      float64 `json:"leverage"`
	Size          float64 `json:"size"`
	UnrealizedPnL float64 `json:"unrealized_pnl"`
	ROIPct        float64 `json:"roi_pct"`
	OpenTime      int64   `json:"open_time,omitempty"`
}

// TraderListResult is returned by FetchPublicTraders.
type TraderListResult struct {
	Traders   []TraderProfile `json:"traders"`
	Total     int             `json:"total"`
	Source    string          `json:"source"`
	Warnings  []string        `json:"warnings,omitempty"`
	FetchedAt int64           `json:"fetched_at"`
	Cached    bool            `json:"cached,omitempty"`
	Stale     bool            `json:"stale,omitempty"`
}

// TraderRecordsResult is returned by FetchPublicTraderRecords.
type TraderRecordsResult struct {
	TraderID   string               `json:"trader_id"`
	Source     string               `json:"source"`
	ExternalID string               `json:"external_id"`
	Deliveries []TraderDelivery     `json:"deliveries"`
	Positions  []TraderLivePosition `json:"positions"`
	Hidden     bool                 `json:"hidden"`
	FetchedAt  int64                `json:"fetched_at"`
	Cached     bool                 `json:"cached,omitempty"`
	Stale      bool                 `json:"stale,omitempty"`
}

var (
	traderListCacheMu sync.Mutex
	traderListCache   = make(map[string]cachedTraderList)
	traderListSF      singleflight.Group

	hlLeaderMu        sync.Mutex
	hlLeaderRows      []TraderProfile
	hlLeaderFetchedAt time.Time
	hlLeaderSF        singleflight.Group

	traderRecordsMu    sync.Mutex
	traderRecordsCache = make(map[string]cachedTraderRecords)

	traderHTTPClientMu       sync.RWMutex
	traderHTTPClientOverride *http.Client
)

func traderHTTPClient() *http.Client {
	traderHTTPClientMu.RLock()
	cli := traderHTTPClientOverride
	traderHTTPClientMu.RUnlock()
	if cli != nil {
		return cli
	}
	return newHTTPClient()
}

func cloneTraderListResult(res TraderListResult) TraderListResult {
	out := res
	if res.Traders != nil {
		out.Traders = append([]TraderProfile(nil), res.Traders...)
	}
	if res.Warnings != nil {
		out.Warnings = append([]string(nil), res.Warnings...)
	}
	return out
}

type cachedTraderList struct {
	res       TraderListResult
	fetchedAt time.Time
}

type cachedTraderRecords struct {
	res       TraderRecordsResult
	fetchedAt time.Time
}

// FetchPublicTraders aggregates lead traders across Binance, OKX, and Hyperliquid public APIs.
func FetchPublicTraders(
	ctx context.Context,
	source string,
	sortBy string,
	query string,
	page int,
	limit int,
) (TraderListResult, error) {
	return fetchPublicTraders(ctx, source, sortBy, query, page, limit, false)
}

// FetchPublicTradersFresh bypasses the in-memory trader list cache and fetches live public data.
func FetchPublicTradersFresh(
	ctx context.Context,
	source string,
	sortBy string,
	query string,
	page int,
	limit int,
) (TraderListResult, error) {
	return fetchPublicTraders(ctx, source, sortBy, query, page, limit, true)
}

func fetchPublicTraders(
	ctx context.Context,
	source string,
	sortBy string,
	query string,
	page int,
	limit int,
	forceRefresh bool,
) (TraderListResult, error) {
	if ctx == nil {
		ctx = context.Background()
	}
	normSrc := normalizeTraderSource(source)
	if normSrc == "" {
		normSrc = "all"
	}
	normSort := strings.ToLower(strings.TrimSpace(sortBy))
	if normSort == "" {
		normSort = "roi"
	}
	cleanQuery := strings.TrimSpace(query)
	if page <= 0 {
		page = 1
	}
	if limit <= 0 || limit > 200 {
		limit = 60
	}

	cacheKey := fmt.Sprintf("%s|%s|%s|%d|%d", normSrc, normSort, strings.ToLower(cleanQuery), page, limit)
	if !forceRefresh {
		traderListCacheMu.Lock()
		if ent, ok := traderListCache[cacheKey]; ok && time.Since(ent.fetchedAt) < traderListCacheTTL {
			res := cloneTraderListResult(ent.res)
			traderListCacheMu.Unlock()
			return res, nil
		}
		traderListCacheMu.Unlock()
	}

	sfKey := cacheKey
	if forceRefresh {
		sfKey = "fresh|" + cacheKey
	}

	ch := traderListSF.DoChan(sfKey, func() (any, error) {
		if !forceRefresh {
			traderListCacheMu.Lock()
			if ent, ok := traderListCache[cacheKey]; ok && time.Since(ent.fetchedAt) < traderListCacheTTL {
				res := cloneTraderListResult(ent.res)
				traderListCacheMu.Unlock()
				return res, nil
			}
			traderListCacheMu.Unlock()
		}

		// Detach shared fetch from any single caller's cancellation.
		fetchCtx, cancel := context.WithTimeout(context.Background(), 16*time.Second)
		defer cancel()

		var (
			allTraders []TraderProfile
			warnings   []string
			mu         sync.Mutex
			wg         sync.WaitGroup
		)

		addSource := func(srcName string, fn func() ([]TraderProfile, error)) {
			wg.Add(1)
			go func() {
				defer wg.Done()
				list, err := fn()
				mu.Lock()
				defer mu.Unlock()
				if err != nil {
					warnings = append(warnings, fmt.Sprintf("%s: %v", srcName, err))
					return
				}
				allTraders = append(allTraders, list...)
			}()
		}

		if normSrc == "all" || normSrc == "binance" {
			addSource("binance", func() ([]TraderProfile, error) {
				c, cCancel := context.WithTimeout(fetchCtx, 10*time.Second)
				defer cCancel()
				return fetchBinanceTraders(c, normSort, cleanQuery, page)
			})
		}
		if normSrc == "all" || normSrc == "okx" {
			addSource("okx", func() ([]TraderProfile, error) {
				c, cCancel := context.WithTimeout(fetchCtx, 10*time.Second)
				defer cCancel()
				return fetchOKXTraders(c, normSort, page)
			})
		}
		if normSrc == "all" || normSrc == "hyperliquid" {
			addSource("hyperliquid", func() ([]TraderProfile, error) {
				c, cCancel := context.WithTimeout(fetchCtx, 14*time.Second)
				defer cCancel()
				return fetchHyperliquidTraders(c)
			})
		}
		wg.Wait()

		if cleanQuery != "" {
			lq := strings.ToLower(cleanQuery)
			filtered := make([]TraderProfile, 0, len(allTraders))
			for _, t := range allTraders {
				if strings.Contains(strings.ToLower(t.Nickname), lq) ||
					strings.Contains(strings.ToLower(t.ExternalID), lq) {
					filtered = append(filtered, t)
				}
			}
			allTraders = filtered
		}

		SortTraderProfiles(allTraders, normSort)
		total := len(allTraders)
		if len(allTraders) > limit {
			allTraders = allTraders[:limit]
		}

		res := TraderListResult{
			Traders:   allTraders,
			Total:     total,
			Source:    normSrc,
			Warnings:  warnings,
			FetchedAt: time.Now().Unix(),
		}

		if len(res.Traders) > 0 {
			traderListCacheMu.Lock()
			if len(traderListCache) > 32 {
				clear(traderListCache)
			}
			traderListCache[cacheKey] = cachedTraderList{res: cloneTraderListResult(res), fetchedAt: time.Now()}
			traderListCacheMu.Unlock()
		}

		if len(res.Traders) == 0 && len(warnings) > 0 && cleanQuery == "" {
			return res, fmt.Errorf("%s", strings.Join(warnings, "; "))
		}
		return res, nil
	})

	select {
	case <-ctx.Done():
		return TraderListResult{}, ctx.Err()
	case r := <-ch:
		var out TraderListResult
		if val, ok := r.Val.(TraderListResult); ok {
			out = cloneTraderListResult(val)
		}
		return out, r.Err
	}
}

// FetchPublicTraderRecords loads closed/partial delivery orders and live positions for one public trader.
func FetchPublicTraderRecords(
	ctx context.Context,
	source string,
	externalID string,
	traderName string,
	symbolFilter string,
	limit int,
	forceRefresh bool,
) (TraderRecordsResult, error) {
	normSrc := normalizeTraderSource(source)
	cleanID := strings.TrimSpace(externalID)
	if normSrc == "" || cleanID == "" {
		return TraderRecordsResult{}, fmt.Errorf("trader source and id required")
	}
	if strings.TrimSpace(traderName) == "" {
		traderName = shortTraderName(cleanID)
	}
	if limit <= 0 || limit > 120 {
		limit = 80
	}

	cacheKey := fmt.Sprintf("%s:%s", normSrc, strings.ToLower(cleanID))
	var base TraderRecordsResult
	haveCache := false

	if !forceRefresh {
		traderRecordsMu.Lock()
		if ent, ok := traderRecordsCache[cacheKey]; ok && time.Since(ent.fetchedAt) < traderRecordsCacheTTL {
			base = ent.res
			haveCache = true
		}
		traderRecordsMu.Unlock()
	}

	if !haveCache {
		fetchCtx, cancel := context.WithTimeout(ctx, 12*time.Second)
		defer cancel()

		var err error
		switch normSrc {
		case "binance":
			base, err = fetchBinanceTraderRecords(fetchCtx, cleanID, traderName)
		case "okx":
			base, err = fetchOKXTraderRecords(fetchCtx, cleanID, traderName)
		case "hyperliquid":
			base, err = fetchHyperliquidTraderRecords(fetchCtx, cleanID, traderName)
		default:
			err = fmt.Errorf("unsupported trader source %q", source)
		}
		if err != nil {
			return TraderRecordsResult{}, err
		}

		traderRecordsMu.Lock()
		if len(traderRecordsCache) >= maxTraderRecordsCached {
			clear(traderRecordsCache)
		}
		traderRecordsCache[cacheKey] = cachedTraderRecords{res: base, fetchedAt: time.Now()}
		traderRecordsMu.Unlock()
	}

	// Copy and apply optional symbol filter + limit
	normSym := NormalizeSwapSymbol(symbolFilter)
	out := TraderRecordsResult{
		TraderID:   base.TraderID,
		Source:     base.Source,
		ExternalID: base.ExternalID,
		Deliveries: make([]TraderDelivery, 0, len(base.Deliveries)),
		Positions:  make([]TraderLivePosition, 0, len(base.Positions)),
		Hidden:     base.Hidden,
		FetchedAt:  base.FetchedAt,
	}
	for _, d := range base.Deliveries {
		if normSym != "" && d.Symbol != normSym {
			continue
		}
		out.Deliveries = append(out.Deliveries, d)
		if len(out.Deliveries) >= limit {
			break
		}
	}
	for _, p := range base.Positions {
		if normSym != "" && p.Symbol != normSym {
			continue
		}
		out.Positions = append(out.Positions, p)
	}
	return out, nil
}

func normalizeTraderSource(raw string) string {
	switch strings.ToLower(strings.TrimSpace(raw)) {
	case "all":
		return "all"
	case "snapshot":
		return "snapshot"
	case "binance", "bn":
		return "binance"
	case "okx", "okex":
		return "okx"
	case "hyperliquid", "hl":
		return "hyperliquid"
	default:
		return ""
	}
}

// SortTraderProfiles sorts trader profiles in place by roi, pnl, winrate, or aum descending.
func SortTraderProfiles(list []TraderProfile, sortBy string) {
	sort.SliceStable(list, func(i, j int) bool {
		a, b := list[i], list[j]
		switch sortBy {
		case "pnl":
			return a.PnL30d > b.PnL30d
		case "winrate":
			if a.WinRate != b.WinRate {
				return a.WinRate > b.WinRate
			}
			return a.PnL30d > b.PnL30d
		case "aum":
			return a.AUM > b.AUM
		default:
			return a.ROI30d > b.ROI30d
		}
	})
}

// NormalizeSwapSymbol normalizes exchange perpetual symbol strings to BASE/USDT:USDT.
func NormalizeSwapSymbol(raw string) string {
	s := strings.ToUpper(strings.TrimSpace(raw))
	if s == "" || s == "MARKET" {
		return ""
	}
	if strings.HasSuffix(s, "/USDT:USDT") {
		return s
	}
	s = strings.TrimSuffix(s, ":USDT")
	s = strings.TrimSuffix(s, "-SWAP")
	s = strings.ReplaceAll(s, "-", "/")
	if strings.Contains(s, "/") {
		base := strings.SplitN(s, "/", 2)[0]
		if base == "" {
			return ""
		}
		return base + "/USDT:USDT"
	}
	s = strings.TrimSuffix(s, "USDT")
	s = strings.TrimSuffix(s, "USDC")
	if s == "" {
		return ""
	}
	return s + "/USDT:USDT"
}

func normalizeHyperliquidCoin(coin string) string {
	c := strings.TrimSpace(coin)
	if c == "" {
		return ""
	}
	if strings.HasPrefix(c, "k") && len(c) > 1 {
		c = "1000" + strings.ToUpper(c[1:])
	} else {
		c = strings.ToUpper(c)
	}
	return c + "/USDT:USDT"
}

func shortTraderName(id string) string {
	if strings.HasPrefix(id, "0x") && len(id) > 12 {
		return id[:6] + "..." + id[len(id)-4:]
	}
	if len(id) > 12 {
		return id[:6] + "..." + id[len(id)-4:]
	}
	return id
}

func parseFlexFloat(raw any) float64 {
	switch v := raw.(type) {
	case float64:
		if math.IsNaN(v) || math.IsInf(v, 0) {
			return 0
		}
		return v
	case int64:
		return float64(v)
	case string:
		f, err := strconv.ParseFloat(strings.TrimSpace(v), 64)
		if err != nil || math.IsNaN(f) || math.IsInf(f, 0) {
			return 0
		}
		return f
	case json.Number:
		f, err := v.Float64()
		if err != nil || math.IsNaN(f) || math.IsInf(f, 0) {
			return 0
		}
		return f
	default:
		return 0
	}
}

func normalizeEpochSec(ts int64) int64 {
	if ts <= 0 {
		return 0
	}
	if ts > 1e12 {
		return ts / 1000
	}
	return ts
}

func doTraderHTTP(ctx context.Context, method, url string, body any) ([]byte, error) {
	var reader io.Reader
	if body != nil {
		raw, err := json.Marshal(body)
		if err != nil {
			return nil, err
		}
		reader = bytes.NewReader(raw)
	}
	req, err := http.NewRequestWithContext(ctx, method, url, reader)
	if err != nil {
		return nil, err
	}
	req.Header.Set("User-Agent", traderBrowserUA)
	req.Header.Set("Accept", "application/json")
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	cli := traderHTTPClient()
	resp, err := cli.Do(req)
	if err != nil {
		return nil, err
	}
	defer func() { _ = resp.Body.Close() }()
	if resp.StatusCode >= 300 && resp.StatusCode < 400 {
		return nil, fmt.Errorf("http %d: unexpected redirect", resp.StatusCode)
	}
	data, err := readBoundedBody(resp.Body, maxTraderHTTPBodyBytes)
	if err != nil {
		return nil, err
	}
	if resp.StatusCode >= 400 {
		return nil, fmt.Errorf("http %d: %s", resp.StatusCode, truncateErrorSnippet(string(data)))
	}
	return data, nil
}

// --- Binance Public Futures Copy-Trade ---

func fetchBinanceTraders(ctx context.Context, sortBy, query string, page int) ([]TraderProfile, error) {
	dataType := "ROI"
	switch sortBy {
	case "pnl":
		dataType = "PNL"
	case "aum":
		dataType = "AUM"
	}

	pages := []int{page}
	if query == "" && page == 1 {
		pages = []int{1, 2}
	}

	type pageRes struct {
		list []TraderProfile
		err  error
	}
	results := make([]pageRes, len(pages))
	var wg sync.WaitGroup
	for idx, p := range pages {
		wg.Add(1)
		go func(i, pageNum int) {
			defer wg.Done()
			reqBody := map[string]any{
				"pageNumber":    pageNum,
				"pageSize":      20,
				"timeRange":     "30D",
				"dataType":      dataType,
				"favoriteOnly":  false,
				"hideFull":      false,
				"nickname":      query,
				"order":         "DESC",
				"userAsset":     0,
				"portfolioType": "ALL",
			}
			raw, err := doTraderHTTP(ctx, http.MethodPost, binanceCopyQueryURL, reqBody)
			if err != nil {
				results[i] = pageRes{err: err}
				return
			}
			var parsed struct {
				Code string `json:"code"`
				Data struct {
					List []struct {
						LeadPortfolioID string  `json:"leadPortfolioId"`
						Nickname        string  `json:"nickname"`
						ROI             float64 `json:"roi"`
						PnL             float64 `json:"pnl"`
						AUM             float64 `json:"aum"`
						CopyAUM         float64 `json:"copyAum"`
						MDD             float64 `json:"mdd"`
						WinRate         float64 `json:"winRate"`
						CurrentCopy     int     `json:"currentCopyCount"`
						StartTime       int64   `json:"startTime"`
					} `json:"list"`
				} `json:"data"`
			}
			if err := json.Unmarshal(raw, &parsed); err != nil {
				results[i] = pageRes{err: err}
				return
			}
			if parsed.Code != "000000" {
				results[i] = pageRes{err: fmt.Errorf("binance code %s", parsed.Code)}
				return
			}
			out := make([]TraderProfile, 0, len(parsed.Data.List))
			nowSec := time.Now().Unix()
			for _, item := range parsed.Data.List {
				if item.LeadPortfolioID == "" {
					continue
				}
				leadDays := 0
				if item.StartTime > 0 {
					startSec := normalizeEpochSec(item.StartTime)
					if nowSec > startSec {
						leadDays = int((nowSec - startSec) / 86400)
					}
				}
				aum := item.AUM
				if aum <= 0 {
					aum = item.CopyAUM
				}
				nick := strings.TrimSpace(item.Nickname)
				if nick == "" {
					nick = shortTraderName(item.LeadPortfolioID)
				}
				out = append(out, TraderProfile{
					ID:         "binance:" + item.LeadPortfolioID,
					Source:     "binance",
					ExternalID: item.LeadPortfolioID,
					Nickname:   nick,
					ROI30d:     item.ROI,
					PnL30d:     item.PnL,
					WinRate:    item.WinRate,
					AUM:        aum,
					MDD:        item.MDD,
					LeadDays:   leadDays,
					Followers:  item.CurrentCopy,
				})
			}
			results[i] = pageRes{list: out}
		}(idx, p)
	}
	wg.Wait()

	seen := make(map[string]struct{})
	var merged []TraderProfile
	var firstErr error
	for _, r := range results {
		if r.err != nil && firstErr == nil {
			firstErr = r.err
			continue
		}
		for _, item := range r.list {
			if _, dup := seen[item.ID]; dup {
				continue
			}
			seen[item.ID] = struct{}{}
			merged = append(merged, item)
		}
	}
	if len(merged) == 0 && firstErr != nil {
		return nil, firstErr
	}
	return merged, nil
}

func fetchBinanceTraderRecords(ctx context.Context, portfolioID, traderName string) (TraderRecordsResult, error) {
	var (
		histRaw []byte
		posRaw  []byte
		histErr error
		posErr  error
		wg      sync.WaitGroup
	)
	wg.Add(2)
	go func() {
		defer wg.Done()
		histRaw, histErr = doTraderHTTP(ctx, http.MethodPost, binanceCopyPosHistURL, map[string]any{
			"portfolioId": portfolioID,
			"pageNumber":  1,
			"pageSize":    50,
		})
	}()
	go func() {
		defer wg.Done()
		u := fmt.Sprintf("%s?portfolioId=%s", binanceCopyLivePosURL, portfolioID)
		posRaw, posErr = doTraderHTTP(ctx, http.MethodGet, u, nil)
	}()
	wg.Wait()

	if histErr != nil && posErr != nil {
		return TraderRecordsResult{}, histErr
	}

	traderID := "binance:" + portfolioID
	deliveries := make([]TraderDelivery, 0, 50)
	if histErr == nil && len(histRaw) > 0 {
		var hist struct {
			Code string `json:"code"`
			Data struct {
				List []struct {
					PositionID      string  `json:"positionId"`
					Symbol          string  `json:"symbol"`
					Opened          int64   `json:"opened"`
					Closed          int64   `json:"closed"`
					AvgCost         float64 `json:"avgCost"`
					AvgClosePrice   float64 `json:"avgClosePrice"`
					ClosingPnl      float64 `json:"closingPnl"`
					MaxOpenInterest float64 `json:"maxOpenInterest"`
					ClosedVolume    float64 `json:"closedVolume"`
					Side            string  `json:"side"`
					Status          string  `json:"status"`
					Leverage        any     `json:"leverage"`
					ROI             any     `json:"roi"`
				} `json:"list"`
			} `json:"data"`
		}
		if json.Unmarshal(histRaw, &hist) == nil && hist.Code == "000000" {
			for _, it := range hist.Data.List {
				sym := NormalizeSwapSymbol(it.Symbol)
				if sym == "" || it.Opened <= 0 {
					continue
				}
				side := "long"
				if strings.EqualFold(it.Side, "short") {
					side = "short"
				}
				status := "closed"
				if strings.Contains(strings.ToLower(it.Status), "partial") {
					status = "partial"
				} else if it.Closed <= 0 {
					status = "open"
				}
				size := it.ClosedVolume
				if size <= 0 {
					size = it.MaxOpenInterest
				}
				lev := parseFlexFloat(it.Leverage)
				margin := 0.0
				if lev > 0 && it.AvgCost > 0 && size > 0 {
					margin = (size * it.AvgCost) / lev
				}
				deliveries = append(deliveries, TraderDelivery{
					ID:          "bn-" + it.PositionID,
					TraderID:    traderID,
					TraderName:  traderName,
					Source:      "binance",
					Symbol:      sym,
					Side:        side,
					OpenTime:    normalizeEpochSec(it.Opened),
					CloseTime:   normalizeEpochSec(it.Closed),
					EntryPrice:  it.AvgCost,
					ExitPrice:   it.AvgClosePrice,
					Leverage:    lev,
					Size:        size,
					Margin:      margin,
					RealizedPnL: it.ClosingPnl,
					ROIPct:      parseFlexFloat(it.ROI) * 100.0,
					Status:      status,
				})
			}
		}
	}

	positions := make([]TraderLivePosition, 0, 8)
	if posErr == nil && len(posRaw) > 0 {
		var posResp struct {
			Code string `json:"code"`
			Data []struct {
				Symbol           string `json:"symbol"`
				PositionSide     string `json:"positionSide"`
				PositionAmount   any    `json:"positionAmount"`
				EntryPrice       any    `json:"entryPrice"`
				MarkPrice        any    `json:"markPrice"`
				UnrealizedProfit any    `json:"unrealizedProfit"`
				Leverage         any    `json:"leverage"`
				UpdateTime       int64  `json:"updateTime"`
			} `json:"data"`
		}
		if json.Unmarshal(posRaw, &posResp) == nil && posResp.Code == "000000" {
			for _, p := range posResp.Data {
				amt := parseFlexFloat(p.PositionAmount)
				entry := parseFlexFloat(p.EntryPrice)
				if amt == 0 || entry <= 0 {
					continue
				}
				sym := NormalizeSwapSymbol(p.Symbol)
				if sym == "" {
					continue
				}
				side := "long"
				if strings.EqualFold(p.PositionSide, "SHORT") || (strings.EqualFold(p.PositionSide, "BOTH") && amt < 0) {
					side = "short"
				}
				lev := parseFlexFloat(p.Leverage)
				upl := parseFlexFloat(p.UnrealizedProfit)
				absAmt := math.Abs(amt)
				roiPct := 0.0
				if lev > 0 {
					if margin := (absAmt * entry) / lev; margin > 0 {
						roiPct = (upl / margin) * 100.0
					}
				}
				positions = append(positions, TraderLivePosition{
					TraderID:      traderID,
					TraderName:    traderName,
					Source:        "binance",
					Symbol:        sym,
					Side:          side,
					EntryPrice:    entry,
					MarkPrice:     parseFlexFloat(p.MarkPrice),
					Leverage:      lev,
					Size:          absAmt,
					UnrealizedPnL: upl,
					ROIPct:        roiPct,
					OpenTime:      normalizeEpochSec(p.UpdateTime),
				})
			}
		}
	}

	return TraderRecordsResult{
		TraderID:   traderID,
		Source:     "binance",
		ExternalID: portfolioID,
		Deliveries: deliveries,
		Positions:  positions,
		Hidden:     len(deliveries) == 0 && len(positions) == 0,
		FetchedAt:  time.Now().Unix(),
	}, nil
}

// --- OKX V5 Public SWAP Copy-Trading ---

func fetchOKXTraders(ctx context.Context, sortBy string, page int) ([]TraderProfile, error) {
	okxSort := "pnl_ratio"
	switch sortBy {
	case "pnl":
		okxSort = "pnl"
	case "winrate":
		okxSort = "win_ratio"
	case "aum":
		okxSort = "aum"
	}

	pages := []int{page}
	if page == 1 {
		pages = []int{1, 2, 3}
	}

	type pageRes struct {
		list []TraderProfile
		err  error
	}
	results := make([]pageRes, len(pages))
	var wg sync.WaitGroup
	for idx, p := range pages {
		wg.Add(1)
		go func(i, pageNum int) {
			defer wg.Done()
			u := fmt.Sprintf("%s?instType=SWAP&sortType=%s&limit=20&page=%d", okxCopyLeadTradersURL, okxSort, pageNum)
			raw, err := doTraderHTTP(ctx, http.MethodGet, u, nil)
			if err != nil {
				results[i] = pageRes{err: err}
				return
			}
			var parsed struct {
				Code string `json:"code"`
				Data []struct {
					Ranks []struct {
						UniqueCode   string `json:"uniqueCode"`
						NickName     string `json:"nickName"`
						PnLRatio     any    `json:"pnlRatio"`
						PnL          any    `json:"pnl"`
						WinRatio     any    `json:"winRatio"`
						AUM          any    `json:"aum"`
						LeadDays     any    `json:"leadDays"`
						CopyTraderNo any    `json:"copyTraderNum"`
					} `json:"ranks"`
				} `json:"data"`
			}
			if err := json.Unmarshal(raw, &parsed); err != nil {
				results[i] = pageRes{err: err}
				return
			}
			if parsed.Code != "0" || len(parsed.Data) == 0 {
				results[i] = pageRes{err: fmt.Errorf("okx code %s", parsed.Code)}
				return
			}
			var out []TraderProfile
			for _, r := range parsed.Data[0].Ranks {
				if r.UniqueCode == "" {
					continue
				}
				nick := strings.TrimSpace(r.NickName)
				if nick == "" {
					nick = shortTraderName(r.UniqueCode)
				}
				out = append(out, TraderProfile{
					ID:         "okx:" + r.UniqueCode,
					Source:     "okx",
					ExternalID: r.UniqueCode,
					Nickname:   nick,
					ROI30d:     parseFlexFloat(r.PnLRatio) * 100.0,
					PnL30d:     parseFlexFloat(r.PnL),
					WinRate:    parseFlexFloat(r.WinRatio) * 100.0,
					AUM:        parseFlexFloat(r.AUM),
					LeadDays:   int(parseFlexFloat(r.LeadDays)),
					Followers:  int(parseFlexFloat(r.CopyTraderNo)),
				})
			}
			results[i] = pageRes{list: out}
		}(idx, p)
	}
	wg.Wait()

	seen := make(map[string]struct{})
	var merged []TraderProfile
	var firstErr error
	for _, r := range results {
		if r.err != nil && firstErr == nil {
			firstErr = r.err
			continue
		}
		for _, item := range r.list {
			if _, dup := seen[item.ID]; dup {
				continue
			}
			seen[item.ID] = struct{}{}
			merged = append(merged, item)
		}
	}
	if len(merged) == 0 && firstErr != nil {
		return nil, firstErr
	}
	return merged, nil
}

func fetchOKXTraderRecords(ctx context.Context, uniqueCode, traderName string) (TraderRecordsResult, error) {
	var (
		histRaw []byte
		posRaw  []byte
		histErr error
		posErr  error
		wg      sync.WaitGroup
	)
	wg.Add(2)
	go func() {
		defer wg.Done()
		u := fmt.Sprintf("%s?instType=SWAP&uniqueCode=%s&limit=100", okxCopyPosHistURL, uniqueCode)
		histRaw, histErr = doTraderHTTP(ctx, http.MethodGet, u, nil)
	}()
	go func() {
		defer wg.Done()
		u := fmt.Sprintf("%s?instType=SWAP&uniqueCode=%s", okxCopyLivePosURL, uniqueCode)
		posRaw, posErr = doTraderHTTP(ctx, http.MethodGet, u, nil)
	}()
	wg.Wait()

	if histErr != nil && posErr != nil {
		return TraderRecordsResult{}, histErr
	}

	traderID := "okx:" + uniqueCode
	deliveries := make([]TraderDelivery, 0, 100)
	if histErr == nil && len(histRaw) > 0 {
		var hist struct {
			Code string `json:"code"`
			Data []struct {
				SubPosID   string `json:"subPosId"`
				InstID     string `json:"instId"`
				PosSide    string `json:"posSide"`
				OpenTime   any    `json:"openTime"`
				CloseTime  any    `json:"closeTime"`
				OpenAvgPx  any    `json:"openAvgPx"`
				CloseAvgPx any    `json:"closeAvgPx"`
				Lever      any    `json:"lever"`
				Margin     any    `json:"margin"`
				SubPos     any    `json:"subPos"`
				PnL        any    `json:"pnl"`
				PnLRatio   any    `json:"pnlRatio"`
			} `json:"data"`
		}
		if json.Unmarshal(histRaw, &hist) == nil && hist.Code == "0" {
			for _, it := range hist.Data {
				sym := NormalizeSwapSymbol(it.InstID)
				openMs := int64(parseFlexFloat(it.OpenTime))
				if sym == "" || openMs <= 0 {
					continue
				}
				closeMs := int64(parseFlexFloat(it.CloseTime))
				status := "closed"
				if closeMs <= 0 {
					status = "open"
				}
				side := "long"
				if strings.EqualFold(it.PosSide, "short") {
					side = "short"
				}
				deliveries = append(deliveries, TraderDelivery{
					ID:          "okx-" + it.SubPosID,
					TraderID:    traderID,
					TraderName:  traderName,
					Source:      "okx",
					Symbol:      sym,
					Side:        side,
					OpenTime:    normalizeEpochSec(openMs),
					CloseTime:   normalizeEpochSec(closeMs),
					EntryPrice:  parseFlexFloat(it.OpenAvgPx),
					ExitPrice:   parseFlexFloat(it.CloseAvgPx),
					Leverage:    parseFlexFloat(it.Lever),
					Size:        parseFlexFloat(it.SubPos),
					Margin:      parseFlexFloat(it.Margin),
					RealizedPnL: parseFlexFloat(it.PnL),
					ROIPct:      parseFlexFloat(it.PnLRatio) * 100.0,
					Status:      status,
				})
			}
		}
	}

	positions := make([]TraderLivePosition, 0, 8)
	if posErr == nil && len(posRaw) > 0 {
		var posResp struct {
			Code string `json:"code"`
			Data []struct {
				InstID    string `json:"instId"`
				PosSide   string `json:"posSide"`
				OpenAvgPx any    `json:"openAvgPx"`
				MarkPx    any    `json:"markPx"`
				Lever     any    `json:"lever"`
				SubPos    any    `json:"subPos"`
				UPL       any    `json:"upl"`
				UPLRatio  any    `json:"uplRatio"`
				OpenTime  any    `json:"openTime"`
			} `json:"data"`
		}
		if json.Unmarshal(posRaw, &posResp) == nil && posResp.Code == "0" {
			for _, p := range posResp.Data {
				sym := NormalizeSwapSymbol(p.InstID)
				entry := parseFlexFloat(p.OpenAvgPx)
				if sym == "" || entry <= 0 {
					continue
				}
				side := "long"
				if strings.EqualFold(p.PosSide, "short") {
					side = "short"
				}
				positions = append(positions, TraderLivePosition{
					TraderID:      traderID,
					TraderName:    traderName,
					Source:        "okx",
					Symbol:        sym,
					Side:          side,
					EntryPrice:    entry,
					MarkPrice:     parseFlexFloat(p.MarkPx),
					Leverage:      parseFlexFloat(p.Lever),
					Size:          parseFlexFloat(p.SubPos),
					UnrealizedPnL: parseFlexFloat(p.UPL),
					ROIPct:        parseFlexFloat(p.UPLRatio) * 100.0,
					OpenTime:      normalizeEpochSec(int64(parseFlexFloat(p.OpenTime))),
				})
			}
		}
	}

	return TraderRecordsResult{
		TraderID:   traderID,
		Source:     "okx",
		ExternalID: uniqueCode,
		Deliveries: deliveries,
		Positions:  positions,
		Hidden:     len(deliveries) == 0 && len(positions) == 0,
		FetchedAt:  time.Now().Unix(),
	}, nil
}

// --- Hyperliquid On-Chain Perpetuals ---

func fetchHyperliquidTraders(ctx context.Context) ([]TraderProfile, error) {
	if ctx == nil {
		ctx = context.Background()
	}
	hlLeaderMu.Lock()
	if len(hlLeaderRows) > 0 && time.Since(hlLeaderFetchedAt) < hlLeaderboardCacheTTL {
		out := append([]TraderProfile(nil), hlLeaderRows...)
		hlLeaderMu.Unlock()
		return out, nil
	}
	hlLeaderMu.Unlock()

	ch := hlLeaderSF.DoChan("hyperliquid_leaderboard", func() (any, error) {
		hlLeaderMu.Lock()
		if len(hlLeaderRows) > 0 && time.Since(hlLeaderFetchedAt) < hlLeaderboardCacheTTL {
			out := append([]TraderProfile(nil), hlLeaderRows...)
			hlLeaderMu.Unlock()
			return out, nil
		}
		hlLeaderMu.Unlock()

		// Detach shared leaderboard stream from any single caller's cancellation.
		fetchCtx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
		defer cancel()

		req, err := http.NewRequestWithContext(fetchCtx, http.MethodGet, hyperliquidLeaderURL, nil)
		if err != nil {
			return nil, err
		}
		req.Header.Set("User-Agent", traderBrowserUA)
		cli := traderHTTPClient()
		resp, err := cli.Do(req)
		if err != nil {
			return nil, err
		}
		defer func() { _ = resp.Body.Close() }()
		if resp.StatusCode >= 300 && resp.StatusCode < 400 {
			return nil, fmt.Errorf("hyperliquid leaderboard http %d: unexpected redirect", resp.StatusCode)
		}
		if resp.StatusCode >= 400 {
			return nil, fmt.Errorf("hyperliquid leaderboard http %d", resp.StatusCode)
		}

		// Stream leaderboardRows array lazily; closing after defaultHLCollectTarget avoids buffering 38MB+.
		dec := json.NewDecoder(resp.Body)
		tok, err := dec.Token()
		if err != nil || tok != json.Delim('{') {
			return nil, fmt.Errorf("hyperliquid leaderboard malformed root")
		}

		foundArray := false
		for dec.More() {
			kTok, err := dec.Token()
			if err != nil {
				return nil, err
			}
			key, _ := kTok.(string)
			if key == "leaderboardRows" {
				openBracket, err := dec.Token()
				if err != nil || openBracket != json.Delim('[') {
					return nil, fmt.Errorf("hyperliquid leaderboardRows not array")
				}
				foundArray = true
				break
			}
			var skip any
			if err := dec.Decode(&skip); err != nil {
				return nil, err
			}
		}
		if !foundArray {
			return nil, fmt.Errorf("hyperliquid leaderboardRows missing")
		}

		type rawHLRow struct {
			EthAddress   string          `json:"ethAddress"`
			DisplayName  string          `json:"displayName"`
			AccountValue any             `json:"accountValue"`
			Windows      json.RawMessage `json:"windowPerformances"`
		}

		collected := make([]TraderProfile, 0, defaultHLCollectTarget)
		scanned := 0
		for dec.More() && len(collected) < defaultHLCollectTarget && scanned < defaultHLScanLimit {
			scanned++
			var row rawHLRow
			if err := dec.Decode(&row); err != nil {
				break
			}
			if row.EthAddress == "" {
				continue
			}
			av := parseFlexFloat(row.AccountValue)
			if av < 10000 {
				continue
			}
			var wins [][]json.RawMessage
			if json.Unmarshal(row.Windows, &wins) != nil {
				continue
			}
			var monthPnL, monthROI, monthVlm float64
			for _, pair := range wins {
				if len(pair) != 2 {
					continue
				}
				var period string
				if json.Unmarshal(pair[0], &period) != nil {
					continue
				}
				if period == "month" {
					var stats struct {
						PnL any `json:"pnl"`
						ROI any `json:"roi"`
						Vlm any `json:"vlm"`
					}
					if json.Unmarshal(pair[1], &stats) == nil {
						monthPnL = parseFlexFloat(stats.PnL)
						monthROI = parseFlexFloat(stats.ROI) * 100.0
						monthVlm = parseFlexFloat(stats.Vlm)
					}
					break
				}
			}
			if monthVlm <= 10000 {
				continue
			}
			nick := strings.TrimSpace(row.DisplayName)
			if nick == "" {
				nick = shortTraderName(row.EthAddress)
			}
			collected = append(collected, TraderProfile{
				ID:           "hyperliquid:" + strings.ToLower(row.EthAddress),
				Source:       "hyperliquid",
				ExternalID:   strings.ToLower(row.EthAddress),
				Nickname:     nick,
				ROI30d:       monthROI,
				PnL30d:       monthPnL,
				AUM:          av,
				AccountValue: av,
			})
		}

		if len(collected) > 0 {
			hlLeaderMu.Lock()
			hlLeaderRows = append([]TraderProfile(nil), collected...)
			hlLeaderFetchedAt = time.Now()
			hlLeaderMu.Unlock()
		}
		return collected, nil
	})

	select {
	case <-ctx.Done():
		return nil, ctx.Err()
	case r := <-ch:
		if r.Err != nil {
			return nil, r.Err
		}
		rows, _ := r.Val.([]TraderProfile)
		return append([]TraderProfile(nil), rows...), nil
	}
}

func fetchHyperliquidTraderRecords(ctx context.Context, addr, traderName string) (TraderRecordsResult, error) {
	normAddr := strings.ToLower(strings.TrimSpace(addr))
	var (
		fillsRaw []byte
		stateRaw []byte
		fillsErr error
		stateErr error
		wg       sync.WaitGroup
	)
	wg.Add(2)
	go func() {
		defer wg.Done()
		fillsRaw, fillsErr = doTraderHTTP(ctx, http.MethodPost, hyperliquidInfoURL, map[string]any{
			"type": "userFills",
			"user": normAddr,
		})
	}()
	go func() {
		defer wg.Done()
		stateRaw, stateErr = doTraderHTTP(ctx, http.MethodPost, hyperliquidInfoURL, map[string]any{
			"type": "clearinghouseState",
			"user": normAddr,
		})
	}()
	wg.Wait()

	if fillsErr != nil && stateErr != nil {
		return TraderRecordsResult{}, fillsErr
	}

	traderID := "hyperliquid:" + normAddr
	deliveries := make([]TraderDelivery, 0, 80)
	if fillsErr == nil && len(fillsRaw) > 0 {
		var fills []struct {
			Coin      string `json:"coin"`
			Px        any    `json:"px"`
			Sz        any    `json:"sz"`
			Side      string `json:"side"`
			Time      int64  `json:"time"`
			StartPos  any    `json:"startPosition"`
			Dir       string `json:"dir"`
			ClosedPnL any    `json:"closedPnl"`
			Hash      string `json:"hash"`
			Tid       int64  `json:"tid"`
		}
		if json.Unmarshal(fillsRaw, &fills) == nil && len(fills) > 0 {
			sort.SliceStable(fills, func(i, j int) bool {
				return fills[i].Time < fills[j].Time
			})
			type hlAcc struct {
				coin      string
				side      string
				openMs    int64
				closeMs   int64
				entryCost float64
				entrySz   float64
				exitVal   float64
				exitSz    float64
				pnl       float64
			}
			active := make(map[string]*hlAcc)
			seq := 0
			flushAcc := func(a *hlAcc, status string) {
				if a == nil || a.entrySz <= 0 || a.exitSz <= 0 {
					return
				}
				seq++
				entryPx := a.entryCost / a.entrySz
				exitPx := a.exitVal / a.exitSz
				sym := normalizeHyperliquidCoin(a.coin)
				if sym == "" {
					return
				}
				notional := a.entryCost
				roiPct := 0.0
				if notional > 0 {
					roiPct = (a.pnl / notional) * 100.0
				}
				deliveries = append(deliveries, TraderDelivery{
					ID:          fmt.Sprintf("hl-%d-%d", a.openMs, seq),
					TraderID:    traderID,
					TraderName:  traderName,
					Source:      "hyperliquid",
					Symbol:      sym,
					Side:        a.side,
					OpenTime:    normalizeEpochSec(a.openMs),
					CloseTime:   normalizeEpochSec(a.closeMs),
					EntryPrice:  entryPx,
					ExitPrice:   exitPx,
					Leverage:    1,
					Size:        a.exitSz,
					Margin:      notional,
					RealizedPnL: a.pnl,
					ROIPct:      roiPct,
					Status:      status,
				})
			}

			for _, f := range fills {
				if f.Coin == "" || strings.HasPrefix(f.Coin, "@") {
					continue
				}
				px := parseFlexFloat(f.Px)
				sz := parseFlexFloat(f.Sz)
				if px <= 0 || sz <= 0 {
					continue
				}
				dirLower := strings.ToLower(f.Dir)
				side := "long"
				if strings.Contains(dirLower, "short") {
					side = "short"
				} else if !strings.Contains(dirLower, "long") && f.Side == "A" {
					side = "short"
				}
				isOpen := strings.HasPrefix(dirLower, "open")
				isClose := strings.HasPrefix(dirLower, "close") || parseFlexFloat(f.ClosedPnL) != 0
				key := f.Coin + "|" + side
				acc := active[key]

				if isOpen || (acc == nil && !isClose) {
					if acc == nil {
						acc = &hlAcc{coin: f.Coin, side: side, openMs: f.Time}
						active[key] = acc
					}
					acc.entryCost += px * sz
					acc.entrySz += sz
				} else {
					if acc == nil {
						// Position opened prior to fills window: synthesize open timestamp cleanly.
						acc = &hlAcc{
							coin:      f.Coin,
							side:      side,
							openMs:    f.Time,
							entryCost: px * sz,
							entrySz:   sz,
						}
						active[key] = acc
					}
					acc.exitVal += px * sz
					acc.exitSz += sz
					acc.pnl += parseFlexFloat(f.ClosedPnL)
					acc.closeMs = f.Time
					startAbs := math.Abs(parseFlexFloat(f.StartPos))
					if startAbs > 0 && sz >= startAbs*0.98 {
						flushAcc(acc, "closed")
						delete(active, key)
					}
				}
			}
			for _, rem := range active {
				if rem.exitSz > 0 {
					flushAcc(rem, "partial")
				}
			}
			sort.SliceStable(deliveries, func(i, j int) bool {
				return deliveries[i].OpenTime > deliveries[j].OpenTime
			})
		}
	}

	positions := make([]TraderLivePosition, 0, 8)
	if stateErr == nil && len(stateRaw) > 0 {
		var st struct {
			Time           int64 `json:"time"`
			AssetPositions []struct {
				Position struct {
					Coin          string `json:"coin"`
					Szi           any    `json:"szi"`
					EntryPx       any    `json:"entryPx"`
					PositionValue any    `json:"positionValue"`
					UnrealizedPnL any    `json:"unrealizedPnl"`
					ROE           any    `json:"returnOnEquity"`
					Leverage      struct {
						Value any `json:"value"`
					} `json:"leverage"`
				} `json:"position"`
			} `json:"assetPositions"`
		}
		if json.Unmarshal(stateRaw, &st) == nil {
			for _, ap := range st.AssetPositions {
				szi := parseFlexFloat(ap.Position.Szi)
				entry := parseFlexFloat(ap.Position.EntryPx)
				if szi == 0 || entry <= 0 {
					continue
				}
				sym := normalizeHyperliquidCoin(ap.Position.Coin)
				if sym == "" {
					continue
				}
				side := "long"
				if szi < 0 {
					side = "short"
				}
				absSz := math.Abs(szi)
				markPx := entry
				if val := parseFlexFloat(ap.Position.PositionValue); val > 0 && absSz > 0 {
					markPx = val / absSz
				}
				positions = append(positions, TraderLivePosition{
					TraderID:      traderID,
					TraderName:    traderName,
					Source:        "hyperliquid",
					Symbol:        sym,
					Side:          side,
					EntryPrice:    entry,
					MarkPrice:     markPx,
					Leverage:      parseFlexFloat(ap.Position.Leverage.Value),
					Size:          absSz,
					UnrealizedPnL: parseFlexFloat(ap.Position.UnrealizedPnL),
					ROIPct:        parseFlexFloat(ap.Position.ROE) * 100.0,
				})
			}
		}
	}

	return TraderRecordsResult{
		TraderID:   traderID,
		Source:     "hyperliquid",
		ExternalID: normAddr,
		Deliveries: deliveries,
		Positions:  positions,
		Hidden:     len(deliveries) == 0 && len(positions) == 0,
		FetchedAt:  time.Now().Unix(),
	}, nil
}
