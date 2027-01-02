package exchange

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/url"
	"sort"
	"strconv"
	"strings"
)

// OIPoint is one hourly open-interest observation sorted ascending by TimestampSec.
type OIPoint struct {
	TimestampSec int64   `json:"timestamp_sec"`
	OI           float64 `json:"oi"`
}

var (
	bybitOIHistoryBaseURL   = "https://api.bybit.com/v5/market/open-interest"
	binanceOIHistoryBaseURL = "https://fapi.binance.com/futures/data/openInterestHist"
	okxOIHistoryBaseURL     = "https://www.okx.com/api/v5/rubik/stat/contracts/open-interest-history"
)

// FetchOIHistory1h fetches hourly open-interest history for one symbol from Bybit, Binance, or OKX,
// returning points sorted ascending by TimestampSec.
func FetchOIHistory1h(ctx context.Context, exName, symbol string, limit int) ([]OIPoint, error) {
	sym := strings.TrimSpace(symbol)
	if sym == "" {
		return nil, fmt.Errorf("oi history: empty symbol")
	}
	if limit <= 0 {
		limit = 25
	} else if limit > 100 {
		limit = 100
	}

	switch strings.ToLower(strings.TrimSpace(exName)) {
	case "binance":
		return fetchBinanceOIHistory1h(ctx, newHTTPClient(), sym, limit)
	case "okx":
		return fetchOKXOIHistory1h(ctx, newHTTPClient(), sym, limit)
	default:
		return fetchBybitOIHistory1h(ctx, newBybitPooledHTTPClient(0), sym, limit)
	}
}

func fetchBybitOIHistory1h(ctx context.Context, cli *http.Client, symbol string, limit int) ([]OIPoint, error) {
	rawSym := bybitSymbol(symbol)
	u := fmt.Sprintf(
		"%s?category=linear&symbol=%s&intervalTime=1h&limit=%d",
		bybitOIHistoryBaseURL, url.QueryEscape(rawSym), limit,
	)
	body, err := doHTTPGet(ctx, cli, u)
	if err != nil {
		return nil, fmt.Errorf("bybit oi history %s: %w", rawSym, err)
	}
	var resp struct {
		RetCode int    `json:"retCode"`
		RetMsg  string `json:"retMsg"`
		Result  struct {
			List []struct {
				OpenInterest string `json:"openInterest"`
				Timestamp    string `json:"timestamp"`
			} `json:"list"`
		} `json:"result"`
	}
	if err := json.Unmarshal(body, &resp); err != nil {
		return nil, fmt.Errorf("bybit oi history decode: %w", err)
	}
	if resp.RetCode != 0 {
		return nil, fmt.Errorf("bybit oi history %s: retCode=%d msg=%s", rawSym, resp.RetCode, resp.RetMsg)
	}
	pts := make([]OIPoint, 0, len(resp.Result.List))
	for _, row := range resp.Result.List {
		tsMs, err := strconv.ParseInt(row.Timestamp, 10, 64)
		if err != nil || tsMs <= 0 {
			continue
		}
		oi := parseFloat(row.OpenInterest)
		if oi <= 0 {
			continue
		}
		pts = append(pts, OIPoint{TimestampSec: tsMs / 1000, OI: oi})
	}
	return sortAndDedupOIPoints(pts), nil
}

func fetchBinanceOIHistory1h(ctx context.Context, cli *http.Client, symbol string, limit int) ([]OIPoint, error) {
	rawSym := binanceSymbol(symbol)
	u := fmt.Sprintf(
		"%s?symbol=%s&period=1h&limit=%d",
		binanceOIHistoryBaseURL, url.QueryEscape(rawSym), limit,
	)
	body, err := doHTTPGet(ctx, cli, u)
	if err != nil {
		return nil, fmt.Errorf("binance oi history %s: %w", rawSym, err)
	}
	if len(body) > 0 && body[0] == '{' {
		var errObj struct {
			Code int    `json:"code"`
			Msg  string `json:"msg"`
		}
		if err := json.Unmarshal(body, &errObj); err == nil && errObj.Code != 0 {
			return nil, fmt.Errorf("binance oi history %s: %s", rawSym, errObj.Msg)
		}
	}
	var rows []struct {
		SumOpenInterest string `json:"sumOpenInterest"`
		Timestamp       int64  `json:"timestamp"`
	}
	if err := json.Unmarshal(body, &rows); err != nil {
		return nil, fmt.Errorf("binance oi history decode: %w", err)
	}
	pts := make([]OIPoint, 0, len(rows))
	for _, row := range rows {
		if row.Timestamp <= 0 {
			continue
		}
		oi := parseFloat(row.SumOpenInterest)
		if oi <= 0 {
			continue
		}
		pts = append(pts, OIPoint{TimestampSec: row.Timestamp / 1000, OI: oi})
	}
	return sortAndDedupOIPoints(pts), nil
}

func fetchOKXOIHistory1h(ctx context.Context, cli *http.Client, symbol string, limit int) ([]OIPoint, error) {
	instID := normalizeSymbol(symbol)
	u := fmt.Sprintf(
		"%s?instId=%s&period=1H&limit=%d",
		okxOIHistoryBaseURL, url.QueryEscape(instID), limit,
	)
	body, err := doHTTPGet(ctx, cli, u)
	if err != nil {
		return nil, fmt.Errorf("okx oi history %s: %w", instID, err)
	}
	var resp struct {
		Code string     `json:"code"`
		Msg  string     `json:"msg"`
		Data [][]string `json:"data"`
	}
	if err := json.Unmarshal(body, &resp); err != nil {
		return nil, fmt.Errorf("okx oi history decode: %w", err)
	}
	if resp.Code != "0" {
		return nil, fmt.Errorf("okx oi history %s: code=%s msg=%s", instID, resp.Code, resp.Msg)
	}
	pts := make([]OIPoint, 0, len(resp.Data))
	for _, row := range resp.Data {
		if len(row) < 2 {
			continue
		}
		tsMs, err := strconv.ParseInt(row[0], 10, 64)
		if err != nil || tsMs <= 0 {
			continue
		}
		// Prefer base-coin OI (row[2]) when available so price swings do not distort OI% delta.
		var oi float64
		if len(row) >= 3 {
			oi = parseFloat(row[2])
		}
		if oi <= 0 {
			oi = parseFloat(row[1])
		}
		if oi <= 0 {
			continue
		}
		pts = append(pts, OIPoint{TimestampSec: tsMs / 1000, OI: oi})
	}
	return sortAndDedupOIPoints(pts), nil
}

func sortAndDedupOIPoints(pts []OIPoint) []OIPoint {
	if len(pts) <= 1 {
		return pts
	}
	sort.Slice(pts, func(i, j int) bool { return pts[i].TimestampSec < pts[j].TimestampSec })
	out := pts[:1]
	for _, p := range pts[1:] {
		if p.TimestampSec == out[len(out)-1].TimestampSec {
			out[len(out)-1] = p
		} else {
			out = append(out, p)
		}
	}
	return out
}
