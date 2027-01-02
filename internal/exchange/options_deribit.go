package exchange

import (
	"context"
	"encoding/json"
	"fmt"
	"math"
	"net/http"
	"net/url"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"

	"golang.org/x/sync/singleflight"
)

const deribitOptionsCacheTTL = 5 * time.Minute

var (
	deribitBaseURL    = "https://www.deribit.com/api/v2/public"
	deribitCacheMu    sync.RWMutex
	deribitCache      = make(map[string]deribitCacheEntry)
	deribitSF         singleflight.Group
	deribitCurrencies = []string{"BTC", "ETH"}
)

// SetDeribitTestHooks overrides the Deribit public API base URL and clears the
// options cache for offline unit tests. Call the returned cleanup function to restore.
func SetDeribitTestHooks(baseURL string) func() {
	deribitCacheMu.Lock()
	origURL := deribitBaseURL
	if baseURL != "" {
		deribitBaseURL = baseURL
	}
	deribitCache = make(map[string]deribitCacheEntry)
	deribitCacheMu.Unlock()
	return func() {
		deribitCacheMu.Lock()
		deribitBaseURL = origURL
		deribitCache = make(map[string]deribitCacheEntry)
		deribitCacheMu.Unlock()
	}
}

type deribitCacheEntry struct {
	pulse     DeribitOptionsPulse
	fetchedAt time.Time
}

// DeribitOptionsPulse summarizes public Deribit DVOL and option book positioning for one currency.
type DeribitOptionsPulse struct {
	Currency         string  `json:"currency"`
	Spot             float64 `json:"spot"`
	DVOL             float64 `json:"dvol"`
	DVOLChg24h       float64 `json:"dvol_chg_24h"`
	DVOLPctile30d    float64 `json:"dvol_pctile_30d"`
	DVOLState        string  `json:"dvol_state"`
	CallWallStrike   float64 `json:"call_wall_strike"`
	CallWallOI       float64 `json:"call_wall_oi"`
	CallWallDistPct  float64 `json:"call_wall_dist_pct"`
	PutWallStrike    float64 `json:"put_wall_strike"`
	PutWallOI        float64 `json:"put_wall_oi"`
	PutWallDistPct   float64 `json:"put_wall_dist_pct"`
	MaxPainStrike    float64 `json:"max_pain_strike"`
	PutCallOIRatio   float64 `json:"put_call_oi_ratio"`
	ATMIV            float64 `json:"atm_iv"`
	NearWall         bool    `json:"near_wall"`
	VolExpansionHint bool    `json:"vol_expansion_hint"`
	ExpiryNote       string  `json:"expiry_note"`
	ContractsCount   int     `json:"contracts_count"`
	UpdatedAt        int64   `json:"updated_at"`
}

// CachedDeribitOptionsAll returns currently cached BTC/ETH options pulses without network I/O.
// The bool reports whether all supported currencies have fresh cache entries.
func CachedDeribitOptionsAll() (map[string]DeribitOptionsPulse, bool) {
	deribitCacheMu.RLock()
	defer deribitCacheMu.RUnlock()
	out := make(map[string]DeribitOptionsPulse, len(deribitCurrencies))
	allFresh := true
	now := time.Now()
	for _, cur := range deribitCurrencies {
		ent, ok := deribitCache[cur]
		if !ok {
			allFresh = false
			continue
		}
		out[cur] = ent.pulse
		if now.Sub(ent.fetchedAt) >= deribitOptionsCacheTTL {
			allFresh = false
		}
	}
	return out, allFresh
}

// FetchDeribitOptionsAll fetches BTC and ETH Deribit options pulses concurrently.
// If one currency fails, the other is still returned cleanly.
func FetchDeribitOptionsAll(ctx context.Context) map[string]DeribitOptionsPulse {
	out := make(map[string]DeribitOptionsPulse, len(deribitCurrencies))
	var (
		mu sync.Mutex
		wg sync.WaitGroup
	)
	for _, cur := range deribitCurrencies {
		cur := cur
		wg.Add(1)
		go func() {
			defer wg.Done()
			pulse, err := FetchDeribitOptions(ctx, cur)
			if err != nil {
				return
			}
			mu.Lock()
			out[cur] = pulse
			mu.Unlock()
		}()
	}
	wg.Wait()
	return out
}

// FetchDeribitOptions fetches public Deribit DVOL + option walls for BTC or ETH with a 5m cache.
func FetchDeribitOptions(ctx context.Context, currency string) (DeribitOptionsPulse, error) {
	cur := strings.ToUpper(strings.TrimSpace(currency))
	if cur != "BTC" && cur != "ETH" {
		return DeribitOptionsPulse{}, fmt.Errorf("deribit options: unsupported currency %q", currency)
	}

	deribitCacheMu.RLock()
	if ent, ok := deribitCache[cur]; ok && time.Since(ent.fetchedAt) < deribitOptionsCacheTTL {
		deribitCacheMu.RUnlock()
		return ent.pulse, nil
	}
	deribitCacheMu.RUnlock()

	v, err, _ := deribitSF.Do(cur, func() (any, error) {
		deribitCacheMu.RLock()
		if ent, ok := deribitCache[cur]; ok && time.Since(ent.fetchedAt) < deribitOptionsCacheTTL {
			deribitCacheMu.RUnlock()
			return ent.pulse, nil
		}
		deribitCacheMu.RUnlock()

		fetchCtx, cancel := context.WithTimeout(ctx, 12*time.Second)
		defer cancel()

		pulse, partial, err := fetchDeribitOptionsLive(fetchCtx, cur, time.Now().UTC())
		if err != nil {
			deribitCacheMu.RLock()
			stale, hasStale := deribitCache[cur]
			deribitCacheMu.RUnlock()
			if hasStale {
				return stale.pulse, nil
			}
			return DeribitOptionsPulse{}, err
		}

		if partial {
			deribitCacheMu.RLock()
			stale, hasStale := deribitCache[cur]
			deribitCacheMu.RUnlock()
			if hasStale {
				if pulse.DVOL == 0 && stale.pulse.DVOL > 0 {
					pulse.DVOL = stale.pulse.DVOL
					pulse.DVOLChg24h = stale.pulse.DVOLChg24h
					pulse.DVOLPctile30d = stale.pulse.DVOLPctile30d
					pulse.DVOLState = stale.pulse.DVOLState
					pulse.VolExpansionHint = pulse.NearWall || pulse.DVOLPctile30d <= 25
				}
				if pulse.ContractsCount == 0 && stale.pulse.ContractsCount > 0 {
					staleCopy := stale.pulse
					if pulse.DVOL > 0 {
						staleCopy.DVOL = pulse.DVOL
						staleCopy.DVOLChg24h = pulse.DVOLChg24h
						staleCopy.DVOLPctile30d = pulse.DVOLPctile30d
						staleCopy.DVOLState = pulse.DVOLState
					}
					staleCopy.VolExpansionHint = staleCopy.NearWall || (staleCopy.DVOL > 0 && staleCopy.DVOLPctile30d <= 25)
					pulse = staleCopy
				}
			}
			return pulse, nil
		}

		deribitCacheMu.Lock()
		deribitCache[cur] = deribitCacheEntry{pulse: pulse, fetchedAt: time.Now()}
		deribitCacheMu.Unlock()
		return pulse, nil
	})
	if err != nil {
		return DeribitOptionsPulse{}, err
	}
	return v.(DeribitOptionsPulse), nil
}

func fetchDeribitOptionsLive(ctx context.Context, cur string, now time.Time) (DeribitOptionsPulse, bool, error) {
	cli := newHTTPClient()
	pulse := DeribitOptionsPulse{
		Currency:  cur,
		DVOLState: "normal",
		UpdatedAt: now.Unix(),
	}

	var (
		dvolOK   bool
		dvolErr  error
		bookErr  error
		dvolRes  deribitDVOLSummary
		bookData []deribitBookRow
		wg       sync.WaitGroup
	)
	wg.Add(2)
	go func() {
		defer wg.Done()
		dvolRes, dvolOK, dvolErr = fetchDeribitDVOL(ctx, cli, cur, now)
	}()
	go func() {
		defer wg.Done()
		bookData, bookErr = fetchDeribitBookSummary(ctx, cli, cur)
	}()
	wg.Wait()

	if bookErr != nil && dvolErr != nil {
		return DeribitOptionsPulse{}, true, fmt.Errorf("deribit %s: dvol=%v; book=%v", cur, dvolErr, bookErr)
	}
	if dvolOK {
		pulse.DVOL = roundOpt2(dvolRes.latest)
		pulse.DVOLChg24h = roundOpt2(dvolRes.chg24h)
		pulse.DVOLPctile30d = roundOpt2(dvolRes.pctile30d)
		switch {
		case dvolRes.pctile30d <= 25:
			pulse.DVOLState = "compressed"
		case dvolRes.pctile30d >= 75:
			pulse.DVOLState = "elevated"
		default:
			pulse.DVOLState = "normal"
		}
	}
	if bookErr == nil && len(bookData) > 0 {
		applyDeribitBookMetrics(&pulse, bookData, now)
	}

	pulse.VolExpansionHint = pulse.NearWall || (dvolOK && pulse.DVOLPctile30d <= 25)
	partial := !dvolOK || bookErr != nil || pulse.ContractsCount == 0
	return pulse, partial, nil
}

type deribitDVOLSummary struct {
	latest    float64
	chg24h    float64
	pctile30d float64
}

func fetchDeribitDVOL(ctx context.Context, cli *http.Client, cur string, now time.Time) (deribitDVOLSummary, bool, error) {
	endMs := now.UnixMilli()
	startMs := now.Add(-31 * 24 * time.Hour).UnixMilli()
	u := fmt.Sprintf(
		"%s/get_volatility_index_data?currency=%s&resolution=1D&start_timestamp=%d&end_timestamp=%d",
		deribitBaseURL, url.QueryEscape(cur), startMs, endMs,
	)
	body, err := doHTTPGet(ctx, cli, u)
	if err != nil {
		return deribitDVOLSummary{}, false, err
	}
	var resp struct {
		Result struct {
			Data [][]float64 `json:"data"`
		} `json:"result"`
		Error *struct {
			Code    int    `json:"code"`
			Message string `json:"message"`
		} `json:"error"`
	}
	if err := json.Unmarshal(body, &resp); err != nil {
		return deribitDVOLSummary{}, false, fmt.Errorf("decode dvol: %w", err)
	}
	if resp.Error != nil && resp.Error.Code != 0 {
		return deribitDVOLSummary{}, false, fmt.Errorf("deribit dvol error %d: %s", resp.Error.Code, resp.Error.Message)
	}
	rows := make([][]float64, 0, len(resp.Result.Data))
	for _, r := range resp.Result.Data {
		if len(r) >= 5 && r[4] > 0 {
			rows = append(rows, r)
		}
	}
	if len(rows) == 0 {
		return deribitDVOLSummary{}, false, fmt.Errorf("deribit dvol empty")
	}
	sort.Slice(rows, func(i, j int) bool { return rows[i][0] < rows[j][0] })
	if len(rows) > 30 {
		rows = rows[len(rows)-30:]
	}
	closes := make([]float64, len(rows))
	for i, r := range rows {
		closes[i] = r[4]
	}
	latest := closes[len(closes)-1]
	chg := 0.0
	if len(closes) >= 2 {
		chg = latest - closes[len(closes)-2]
	}
	less, equal := 0, 0
	for _, v := range closes {
		switch {
		case v < latest:
			less++
		case v == latest:
			equal++
		}
	}
	pctile := (float64(less) + 0.5*float64(equal)) / float64(len(closes)) * 100.0
	return deribitDVOLSummary{latest: latest, chg24h: chg, pctile30d: pctile}, true, nil
}

type deribitBookRow struct {
	InstrumentName  string  `json:"instrument_name"`
	OpenInterest    float64 `json:"open_interest"`
	MarkIV          float64 `json:"mark_iv"`
	UnderlyingPrice float64 `json:"underlying_price"`
}

func fetchDeribitBookSummary(ctx context.Context, cli *http.Client, cur string) ([]deribitBookRow, error) {
	u := fmt.Sprintf(
		"%s/get_book_summary_by_currency?currency=%s&kind=option",
		deribitBaseURL, url.QueryEscape(cur),
	)
	body, err := doHTTPGet(ctx, cli, u)
	if err != nil {
		return nil, err
	}
	var resp struct {
		Result []deribitBookRow `json:"result"`
		Error  *struct {
			Code    int    `json:"code"`
			Message string `json:"message"`
		} `json:"error"`
	}
	if err := json.Unmarshal(body, &resp); err != nil {
		return nil, fmt.Errorf("decode book summary: %w", err)
	}
	if resp.Error != nil && resp.Error.Code != 0 {
		return nil, fmt.Errorf("deribit book error %d: %s", resp.Error.Code, resp.Error.Message)
	}
	return resp.Result, nil
}

type parsedOptionContract struct {
	expiry     string
	expiryTime time.Time
	strike     float64
	isCall     bool
	oi         float64
	markIV     float64
	underlying float64
}

func parseDeribitOptionInstrument(name string) (expiry string, expiryTime time.Time, strike float64, isCall bool, ok bool) {
	parts := strings.Split(strings.TrimSpace(name), "-")
	if len(parts) != 4 {
		return "", time.Time{}, 0, false, false
	}
	expiry = strings.ToUpper(parts[1])
	t, err := time.Parse("2Jan06", normalizeExpiryTitle(expiry))
	if err != nil {
		return "", time.Time{}, 0, false, false
	}
	strike, err = strconv.ParseFloat(parts[2], 64)
	if err != nil || strike <= 0 {
		return "", time.Time{}, 0, false, false
	}
	switch strings.ToUpper(parts[3]) {
	case "C":
		isCall = true
	case "P":
		isCall = false
	default:
		return "", time.Time{}, 0, false, false
	}
	return expiry, t.UTC(), strike, isCall, true
}

func normalizeExpiryTitle(exp string) string {
	// e.g. "29JAN27" -> "29Jan27"
	if len(exp) < 6 {
		return exp
	}
	var b strings.Builder
	b.Grow(len(exp))
	firstLetter := true
	for i := 0; i < len(exp); i++ {
		ch := exp[i]
		if ch >= 'A' && ch <= 'Z' {
			if firstLetter {
				b.WriteByte(ch)
				firstLetter = false
			} else {
				b.WriteByte(ch + ('a' - 'A'))
			}
			continue
		}
		if ch >= 'a' && ch <= 'z' {
			if firstLetter {
				b.WriteByte(ch - ('a' - 'A'))
				firstLetter = false
			} else {
				b.WriteByte(ch)
			}
			continue
		}
		b.WriteByte(ch)
	}
	return b.String()
}

func applyDeribitBookMetrics(pulse *DeribitOptionsPulse, rows []deribitBookRow, now time.Time) {
	contracts := make([]parsedOptionContract, 0, len(rows))
	spots := make([]float64, 0, len(rows))
	for _, r := range rows {
		exp, expT, strike, isCall, ok := parseDeribitOptionInstrument(r.InstrumentName)
		if !ok {
			continue
		}
		if r.UnderlyingPrice > 0 {
			spots = append(spots, r.UnderlyingPrice)
		}
		contracts = append(contracts, parsedOptionContract{
			expiry:     exp,
			expiryTime: expT,
			strike:     strike,
			isCall:     isCall,
			oi:         math.Max(0, r.OpenInterest),
			markIV:     r.MarkIV,
			underlying: r.UnderlyingPrice,
		})
	}
	pulse.ContractsCount = len(contracts)
	if len(contracts) == 0 || len(spots) == 0 {
		return
	}

	sort.Float64s(spots)
	mid := len(spots) / 2
	spot := spots[mid]
	if len(spots)%2 == 0 {
		spot = 0.5 * (spots[mid-1] + spots[mid])
	}
	pulse.Spot = roundOpt2(spot)

	callOIByStrike := make(map[float64]float64)
	putOIByStrike := make(map[float64]float64)
	expiryTotals := make(map[string]float64)
	expiryTimes := make(map[string]time.Time)
	var totalCallOI, totalPutOI, totalOI float64
	var atmIVSum float64
	var atmIVCount int

	for _, c := range contracts {
		totalOI += c.oi
		expiryTotals[c.expiry] += c.oi
		expiryTimes[c.expiry] = c.expiryTime
		if c.isCall {
			totalCallOI += c.oi
			if c.strike >= spot {
				callOIByStrike[c.strike] += c.oi
			}
		} else {
			totalPutOI += c.oi
			if c.strike <= spot {
				putOIByStrike[c.strike] += c.oi
			}
		}
		if c.markIV > 0 && math.Abs(c.strike-spot)/spot <= 0.05 {
			atmIVSum += c.markIV
			atmIVCount++
		}
	}

	if totalCallOI > 0 {
		pulse.PutCallOIRatio = roundOpt2(totalPutOI / totalCallOI)
	}
	if atmIVCount > 0 {
		pulse.ATMIV = roundOpt2(atmIVSum / float64(atmIVCount))
	}

	hasCallWall, hasPutWall := false, false
	for strike, oi := range callOIByStrike {
		if oi > pulse.CallWallOI {
			pulse.CallWallOI = oi
			pulse.CallWallStrike = strike
			hasCallWall = true
		}
	}
	for strike, oi := range putOIByStrike {
		if oi > pulse.PutWallOI {
			pulse.PutWallOI = oi
			pulse.PutWallStrike = strike
			hasPutWall = true
		}
	}
	pulse.CallWallOI = roundOpt2(pulse.CallWallOI)
	pulse.PutWallOI = roundOpt2(pulse.PutWallOI)

	minWallDist := math.Inf(1)
	if hasCallWall && spot > 0 {
		pulse.CallWallDistPct = roundOpt2((pulse.CallWallStrike - spot) / spot * 100.0)
		minWallDist = math.Min(minWallDist, math.Abs(pulse.CallWallDistPct))
	}
	if hasPutWall && spot > 0 {
		pulse.PutWallDistPct = roundOpt2((pulse.PutWallStrike - spot) / spot * 100.0)
		minWallDist = math.Min(minWallDist, math.Abs(pulse.PutWallDistPct))
	}
	pulse.NearWall = !math.IsInf(minWallDist, 1) && minWallDist <= 2.5

	// Select nearest major expiry with total OI >= 10% of book; fallback to overall book.
	type expEntry struct {
		name string
		t    time.Time
		oi   float64
	}
	exps := make([]expEntry, 0, len(expiryTotals))
	for name, oi := range expiryTotals {
		t := expiryTimes[name]
		if t.Add(24 * time.Hour).Before(now) {
			continue
		}
		exps = append(exps, expEntry{name: name, t: t, oi: oi})
	}
	sort.Slice(exps, func(i, j int) bool { return exps[i].t.Before(exps[j].t) })

	chosenExpiry := ""
	if totalOI > 0 {
		for _, e := range exps {
			if e.oi >= 0.10*totalOI {
				chosenExpiry = e.name
				break
			}
		}
	}

	var painContracts []parsedOptionContract
	if chosenExpiry != "" {
		pulse.ExpiryNote = chosenExpiry
		for _, c := range contracts {
			if c.expiry == chosenExpiry && c.oi > 0 {
				painContracts = append(painContracts, c)
			}
		}
	} else {
		pulse.ExpiryNote = "ALL"
		for _, c := range contracts {
			if c.oi > 0 {
				painContracts = append(painContracts, c)
			}
		}
	}
	pulse.MaxPainStrike = computeMaxPain(painContracts)
}

func computeMaxPain(contracts []parsedOptionContract) float64 {
	if len(contracts) == 0 {
		return 0
	}
	strikeSet := make(map[float64]struct{}, len(contracts))
	for _, c := range contracts {
		strikeSet[c.strike] = struct{}{}
	}
	strikes := make([]float64, 0, len(strikeSet))
	for k := range strikeSet {
		strikes = append(strikes, k)
	}
	sort.Float64s(strikes)

	bestStrike := strikes[0]
	bestPain := math.Inf(1)
	for _, s := range strikes {
		var pain float64
		for _, c := range contracts {
			if c.isCall {
				if s > c.strike {
					pain += (s - c.strike) * c.oi
				}
			} else {
				if c.strike > s {
					pain += (c.strike - s) * c.oi
				}
			}
		}
		if pain < bestPain {
			bestPain = pain
			bestStrike = s
		}
	}
	return bestStrike
}

func roundOpt2(v float64) float64 {
	return math.Round(v*100) / 100
}
