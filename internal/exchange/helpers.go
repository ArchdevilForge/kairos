package exchange

import (
	"context"
	"crypto/tls"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"os"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"
	"unicode"
	"unicode/utf8"

	"github.com/ArchdevilForge/kairos/internal/types"
	"github.com/coder/websocket"
)

const (
	wsInitialBackoff           = time.Second
	wsMaxBackoff               = 30 * time.Second
	defaultHTTPBodyLimitBytes  = 8 * 1024 * 1024
	universeHTTPBodyLimitBytes = 16 * 1024 * 1024
	maxErrorSnippetBytes       = 512
)

var (
	proxyMu            sync.RWMutex
	configuredProxyURL *url.URL
	configuredProxyRaw string
)

func cloneBaseTransport() *http.Transport {
	if base, ok := http.DefaultTransport.(*http.Transport); ok {
		return base.Clone()
	}
	return &http.Transport{}
}

var sharedExchangeTransport = func() *http.Transport {
	tr := cloneBaseTransport()
	tr.Proxy = proxyFromConfigOrEnv
	tr.MaxIdleConns = 64
	tr.MaxIdleConnsPerHost = 16
	tr.IdleConnTimeout = 90 * time.Second
	return tr
}()

var sharedWSTransport = func() *http.Transport {
	tr := cloneBaseTransport()
	tr.Proxy = proxyFromConfigOrEnv
	tr.ForceAttemptHTTP2 = false
	tr.TLSNextProto = make(map[string]func(string, *tls.Conn) http.RoundTripper)
	return tr
}()

// ParseProxyURL validates and normalizes an explicit proxy URL (http, https, socks5, socks5h).
// Empty input returns (nil, "", nil).
func ParseProxyURL(raw string) (*url.URL, string, error) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return nil, "", nil
	}
	normalized := trimmed
	if !strings.Contains(normalized, "://") {
		normalized = "http://" + normalized
	}
	u, err := url.Parse(normalized)
	if err != nil {
		return nil, "", fmt.Errorf("invalid proxy URL: %w", err)
	}
	scheme := strings.ToLower(u.Scheme)
	switch scheme {
	case "http", "https", "socks5", "socks5h":
	default:
		return nil, "", fmt.Errorf("unsupported proxy scheme %q (use http, https, or socks5)", u.Scheme)
	}
	if u.Host == "" {
		return nil, "", fmt.Errorf("invalid proxy URL: missing host")
	}
	u.Scheme = scheme
	return u, u.String(), nil
}

// SetProxyURL configures an explicit proxy URL (http/https/socks5) for all
// exchange REST and WebSocket connections. Empty string clears the override and
// falls back to KAIROS_PROXY / standard HTTP(S)_PROXY environment variables.
func SetProxyURL(raw string) error {
	parsed, trimmed, err := ParseProxyURL(raw)
	if err != nil {
		return err
	}

	proxyMu.Lock()
	configuredProxyURL = parsed
	configuredProxyRaw = trimmed
	proxyMu.Unlock()

	sharedExchangeTransport.CloseIdleConnections()
	sharedWSTransport.CloseIdleConnections()
	sharedBinanceTransport.CloseIdleConnections()
	sharedBybitTransport.CloseIdleConnections()
	resetKlineMuxes()
	ResetTradableCaches()
	return nil
}

// NewEphemeralHTTPClient creates an isolated http.Client with an ephemeral transport
// for one-off connection tests without mutating global proxy state or shared transports.
// When candidateProxy is non-nil, its validated value overrides the configured proxy
// (empty string falls back to environment proxy / direct).
func NewEphemeralHTTPClient(timeout time.Duration, candidateProxy *string) (*http.Client, func(), error) {
	if timeout <= 0 {
		timeout = 10 * time.Second
	}
	tr := cloneBaseTransport()
	if candidateProxy != nil {
		parsed, _, err := ParseProxyURL(*candidateProxy)
		if err != nil {
			return nil, nil, err
		}
		tr.Proxy = func(req *http.Request) (*url.URL, error) {
			if req != nil && req.URL != nil && isLoopbackHost(req.URL.Host) {
				return nil, nil
			}
			if parsed != nil {
				return parsed, nil
			}
			return envProxyOnly(req)
		}
	} else {
		tr.Proxy = proxyFromConfigOrEnv
	}
	cli := &http.Client{
		Transport:     tr,
		Timeout:       timeout,
		CheckRedirect: noRedirect,
	}
	return cli, tr.CloseIdleConnections, nil
}

func envProxyOnly(req *http.Request) (*url.URL, error) {
	if envProxy := strings.TrimSpace(os.Getenv("KAIROS_PROXY")); envProxy != "" {
		if !strings.Contains(envProxy, "://") {
			envProxy = "http://" + envProxy
		}
		if parsed, err := url.Parse(envProxy); err == nil && parsed.Host != "" {
			return parsed, nil
		}
	}
	return http.ProxyFromEnvironment(req)
}

func isGeoRestrictedError(statusCode int, body string) bool {
	if statusCode == http.StatusUnavailableForLegalReasons {
		return true
	}
	if statusCode == http.StatusForbidden {
		lower := strings.ToLower(body)
		if strings.Contains(lower, "restricted location") ||
			strings.Contains(lower, "service unavailable from a restricted") ||
			(strings.Contains(lower, "region") && strings.Contains(lower, "restrict")) ||
			(strings.Contains(lower, "country") && strings.Contains(lower, "restrict")) ||
			(strings.Contains(lower, "geo") && strings.Contains(lower, "block")) ||
			(strings.Contains(lower, "access denied") && strings.Contains(lower, "cloudfront")) {
			return true
		}
	}
	return false
}

func formatGeoRestrictedError(exchangeName, path string, statusCode int) error {
	return fmt.Errorf(
		"%s %s: region restricted (HTTP %d) — configure an HTTP or SOCKS5 proxy in Settings > Network",
		exchangeName, path, statusCode,
	)
}

// GetProxyURL returns the configured explicit proxy URL, or "" if using env/direct.
func GetProxyURL() string {
	proxyMu.RLock()
	defer proxyMu.RUnlock()
	return configuredProxyRaw
}

// GetRedactedProxyURL returns the configured explicit proxy URL with any embedded
// password redacted via url.URL.Redacted(), or "" if using env/direct.
func GetRedactedProxyURL() string {
	proxyMu.RLock()
	defer proxyMu.RUnlock()
	if configuredProxyURL == nil {
		return ""
	}
	return configuredProxyURL.Redacted()
}

func isLoopbackHost(host string) bool {
	if host == "" {
		return false
	}
	if h, _, err := net.SplitHostPort(host); err == nil {
		host = h
	}
	host = strings.Trim(host, "[]")
	if strings.EqualFold(host, "localhost") {
		return true
	}
	ip := net.ParseIP(host)
	return ip != nil && ip.IsLoopback()
}

func proxyFromConfigOrEnv(req *http.Request) (*url.URL, error) {
	if req != nil && req.URL != nil && isLoopbackHost(req.URL.Host) {
		return nil, nil
	}
	if envProxy := strings.TrimSpace(os.Getenv("KAIROS_PROXY")); envProxy != "" {
		if !strings.Contains(envProxy, "://") {
			envProxy = "http://" + envProxy
		}
		if parsed, err := url.Parse(envProxy); err == nil && parsed.Host != "" {
			return parsed, nil
		}
	}
	proxyMu.RLock()
	u := configuredProxyURL
	proxyMu.RUnlock()
	if u != nil {
		return u, nil
	}
	return http.ProxyFromEnvironment(req)
}

func noRedirect(*http.Request, []*http.Request) error {
	return http.ErrUseLastResponse
}

func readBoundedBody(r io.Reader, maxBytes int64) ([]byte, error) {
	if maxBytes <= 0 {
		maxBytes = defaultHTTPBodyLimitBytes
	}
	data, err := io.ReadAll(io.LimitReader(r, maxBytes+1))
	if err != nil {
		return nil, err
	}
	if int64(len(data)) > maxBytes {
		return nil, fmt.Errorf("response body exceeds %d byte limit", maxBytes)
	}
	return data, nil
}

func truncateErrorSnippet(s string) string {
	const suffix = "..."
	var b strings.Builder
	b.Grow(min(len(s), maxErrorSnippetBytes))
	pendingSpace := false
	truncated := false
	for _, r := range s {
		if unicode.IsSpace(r) {
			if b.Len() > 0 {
				pendingSpace = true
			}
			continue
		}
		if unicode.IsControl(r) {
			continue
		}
		runeLen := utf8.RuneLen(r)
		if runeLen < 0 {
			runeLen = 1
		}
		need := runeLen
		if pendingSpace {
			need++
		}
		if b.Len()+need > maxErrorSnippetBytes {
			truncated = true
			break
		}
		if pendingSpace {
			b.WriteByte(' ')
			pendingSpace = false
		}
		b.WriteRune(r)
	}
	out := b.String()
	if !truncated {
		return out
	}
	limit := maxErrorSnippetBytes - len(suffix)
	for len(out) > limit {
		_, size := utf8.DecodeLastRuneInString(out)
		out = out[:len(out)-size]
	}
	out = strings.TrimRight(out, " ")
	return out + suffix
}

func newWSDialOptions() *websocket.DialOptions {
	return &websocket.DialOptions{
		HTTPClient: &http.Client{
			Transport:     sharedWSTransport,
			CheckRedirect: noRedirect,
		},
	}
}

func newHTTPClient() *http.Client {
	return &http.Client{
		Transport:     sharedExchangeTransport,
		Timeout:       15 * time.Second,
		CheckRedirect: noRedirect,
	}
}

func doHTTPGet(ctx context.Context, cli *http.Client, url string) ([]byte, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, url, nil)
	if err != nil {
		return nil, err
	}
	resp, err := cli.Do(req)
	if err != nil {
		return nil, err
	}
	defer func() { _ = resp.Body.Close() }()
	if resp.StatusCode >= 300 && resp.StatusCode < 400 {
		return nil, fmt.Errorf("http %d: unexpected redirect", resp.StatusCode)
	}
	body, err := readBoundedBody(resp.Body, defaultHTTPBodyLimitBytes)
	if err != nil {
		return nil, fmt.Errorf("read: %w", err)
	}
	if resp.StatusCode >= 400 {
		return nil, fmt.Errorf("http %d: %s", resp.StatusCode, truncateErrorSnippet(string(body)))
	}
	return body, nil
}

type wsLifecycle struct {
	mu     sync.Mutex
	cancel context.CancelFunc
	closed bool
}

func (w *wsLifecycle) begin(ctx context.Context, name string) (context.Context, error) {
	w.mu.Lock()
	defer w.mu.Unlock()
	if w.closed {
		return nil, fmt.Errorf("%s: exchange closed", name)
	}
	ctx, cancel := context.WithCancel(ctx)
	w.cancel = cancel
	return ctx, nil
}

func (w *wsLifecycle) isClosed() bool {
	w.mu.Lock()
	defer w.mu.Unlock()
	return w.closed
}

func (w *wsLifecycle) close() error {
	w.mu.Lock()
	defer w.mu.Unlock()
	if w.closed {
		return nil
	}
	w.closed = true
	if w.cancel != nil {
		w.cancel()
	}
	return nil
}

func nextWSBackoff(cur time.Duration) time.Duration {
	if cur <= 0 {
		return wsInitialBackoff
	}
	next := cur * 2
	if next > wsMaxBackoff {
		return wsMaxBackoff
	}
	return next
}

func parseFloat(s string) float64 {
	if s == "" {
		return 0
	}
	v, err := strconv.ParseFloat(s, 64)
	if err != nil {
		return 0
	}
	return v
}

// parseFloatPtr distinguishes "field absent/unparseable" (nil) from a real
// value, including a real zero. Use it for optional metrics (change pct,
// funding rate, open interest) where 0 is meaningful.
func parseFloatPtr(s string) *float64 {
	if s == "" {
		return nil
	}
	v, err := strconv.ParseFloat(s, 64)
	if err != nil {
		return nil
	}
	return &v
}

// ctxSleep waits for d or until ctx is done, returning ctx.Err() when
// cancelled. Used by WS reconnect backoff so shutdown is not delayed.
func ctxSleep(ctx context.Context, d time.Duration) error {
	t := time.NewTimer(d)
	defer t.Stop()
	select {
	case <-ctx.Done():
		return ctx.Err()
	case <-t.C:
		return nil
	}
}

// binanceSymbol converts "BTC/USDT:USDT" → "BTCUSDT".
func binanceSymbol(symbol string) string {
	s := strings.TrimSpace(symbol)
	if idx := strings.Index(s, "/"); idx >= 0 {
		base := s[:idx]
		return base + "USDT"
	}
	return strings.ReplaceAll(s, "/", "")
}

// bybitSymbol converts "BTC/USDT:USDT" → "BTCUSDT".
func bybitSymbol(symbol string) string {
	return binanceSymbol(symbol)
}

// toCanonicalBinance converts "BTCUSDT" → "BTC/USDT:USDT".
func toCanonicalBinance(raw string) string {
	raw = strings.ToUpper(strings.TrimSpace(raw))
	if !strings.HasSuffix(raw, "USDT") {
		return ""
	}
	base := strings.TrimSuffix(raw, "USDT")
	if base == "" {
		return ""
	}
	return base + "/USDT:USDT"
}

// toCanonicalBybit converts "BTCUSDT" → "BTC/USDT:USDT", rejecting
// dated/delivery contracts (any symbol containing "-") and non-USDT quotes.
func toCanonicalBybit(raw string) string {
	raw = strings.ToUpper(strings.TrimSpace(raw))
	if strings.ContainsAny(raw, "-/_:") {
		return ""
	}
	return toCanonicalBinance(raw)
}

func sortCandlesAscending(candles []types.Candle) {
	sort.Slice(candles, func(i, j int) bool {
		return candles[i].Timestamp < candles[j].Timestamp
	})
}

// parseOKXCandleRows decodes OKX /api/v5/market/candles (and history-candles)
// string arrays: [tsMs, o, h, l, c, vol, volCcy, volCcyQuote, confirm].
// row[5] stays mapped to Volume; row[7] (volCcyQuote) populates QuoteVol when present.
func parseOKXCandleRows(rows [][]string) []types.Candle {
	candles := make([]types.Candle, 0, len(rows))
	for _, row := range rows {
		if len(row) < 6 {
			continue
		}
		ts, _ := strconv.ParseInt(row[0], 10, 64)
		var quoteVol float64
		if len(row) > 7 {
			quoteVol = parseFloat(row[7])
		}
		candles = append(candles, types.Candle{
			Timestamp: ts / 1000,
			Open:      parseFloat(row[1]),
			High:      parseFloat(row[2]),
			Low:       parseFloat(row[3]),
			Close:     parseFloat(row[4]),
			Volume:    parseFloat(row[5]),
			QuoteVol:  quoteVol,
		})
	}
	return candles
}

// parseBinanceKlines decodes Binance USDS-M Futures /fapi/v1/klines arrays:
// [openTimeMs, open, high, low, close, volume, closeTimeMs, quoteAssetVolume, ...].
// row[5] stays mapped to Volume; row[7] (quote asset volume in USDT) populates
// QuoteVol when present (left 0 on short test rows).
func parseBinanceKlines(body []byte) ([]types.Candle, error) {
	if len(body) > 0 && body[0] == '{' {
		var errObj struct {
			Code int    `json:"code"`
			Msg  string `json:"msg"`
		}
		if err := json.Unmarshal(body, &errObj); err == nil && errObj.Code != 0 {
			return nil, fmt.Errorf("binance fetch ohlcv: %s", errObj.Msg)
		}
	}
	var rows [][]any
	if err := json.Unmarshal(body, &rows); err != nil {
		return nil, fmt.Errorf("binance fetch ohlcv: decode: %w", err)
	}
	candles := make([]types.Candle, 0, len(rows))
	for _, row := range rows {
		if len(row) < 6 {
			continue
		}
		ts := int64(parseFloat(fmt.Sprint(row[0])))
		var quoteVol float64
		if len(row) > 7 {
			quoteVol = parseFloat(fmt.Sprint(row[7]))
		}
		candles = append(candles, types.Candle{
			Timestamp: ts / 1000,
			Open:      parseFloat(fmt.Sprint(row[1])),
			High:      parseFloat(fmt.Sprint(row[2])),
			Low:       parseFloat(fmt.Sprint(row[3])),
			Close:     parseFloat(fmt.Sprint(row[4])),
			Volume:    parseFloat(fmt.Sprint(row[5])),
			QuoteVol:  quoteVol,
		})
	}
	return candles, nil
}
