package exchange

import (
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"math"
	"net/http"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/ArchdevilForge/kairos/internal/cache"
	"github.com/ArchdevilForge/kairos/internal/storage"
)

var (
	_ AccountClient           = (*OKXAccountClient)(nil)
	_ PassphraseAccountClient = (*OKXAccountClient)(nil)
)

// OKXAccountClient is a strictly read-only OKX USDT-M perpetual account client.
// It uses GET endpoints only and never exposes order placement or credential serialization.
type OKXAccountClient struct {
	mu         sync.RWMutex
	apiKey     string `json:"-"`
	apiSecret  string `json:"-"`
	passphrase string `json:"-"`
	baseURL    string
	httpCli    *http.Client
}

// NewOKXAccountClient constructs a read-only OKX SWAP account client loading credentials
// from env or ~/.config/kairos/secrets.env.
func NewOKXAccountClient() *OKXAccountClient {
	k, s, p := LoadOKXReadonlyKeys()
	return &OKXAccountClient{
		apiKey:     k,
		apiSecret:  s,
		passphrase: p,
		baseURL:    okxRESTEndpoint,
		httpCli:    newHTTPClient(),
	}
}

// Exchange identifies this client as "okx".
func (c *OKXAccountClient) Exchange() string { return "okx" }

// HasKeys reports whether key, secret, and passphrase are all configured.
func (c *OKXAccountClient) HasKeys() bool {
	if c == nil {
		return false
	}
	c.mu.RLock()
	defer c.mu.RUnlock()
	return c.apiKey != "" && c.apiSecret != "" && c.passphrase != ""
}

// HasPassphrase reports whether the OKX API passphrase is present.
func (c *OKXAccountClient) HasPassphrase() bool {
	if c == nil {
		return false
	}
	c.mu.RLock()
	defer c.mu.RUnlock()
	return c.passphrase != ""
}

// APIKeyMasked returns the redacted API key for UI display.
func (c *OKXAccountClient) APIKeyMasked() string {
	if c == nil {
		return ""
	}
	c.mu.RLock()
	defer c.mu.RUnlock()
	return MaskAPIKey(c.apiKey)
}

// SetKeys updates key and secret in memory (never logged or serialized).
func (c *OKXAccountClient) SetKeys(apiKey, apiSecret string) {
	c.SetKeysWithPassphrase(apiKey, apiSecret, "")
}

// SetKeysWithPassphrase updates key, secret, and passphrase in memory.
func (c *OKXAccountClient) SetKeysWithPassphrase(apiKey, apiSecret, passphrase string) {
	if c == nil {
		return
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	if k := cleanCredential(apiKey); k != "" {
		c.apiKey = k
	}
	if s := cleanCredential(apiSecret); s != "" {
		c.apiSecret = s
	}
	if pw := cleanCredential(passphrase); pw != "" {
		c.passphrase = pw
	}
}

// ReloadKeys refreshes credentials from env / ~/.config/kairos/secrets.env.
func (c *OKXAccountClient) ReloadKeys() {
	if c == nil {
		return
	}
	k, s, p := LoadOKXReadonlyKeys()
	c.mu.Lock()
	c.apiKey = k
	c.apiSecret = s
	c.passphrase = p
	c.mu.Unlock()
}

// ClearKeys wipes in-memory credentials without touching disk or env.
func (c *OKXAccountClient) ClearKeys() {
	if c == nil {
		return
	}
	c.mu.Lock()
	c.apiKey = ""
	c.apiSecret = ""
	c.passphrase = ""
	c.mu.Unlock()
}

// TestConnection validates candidate or stored OKX read-only credentials using
// an isolated ephemeral HTTP client without mutating this client's state.
func (c *OKXAccountClient) TestConnection(ctx context.Context, httpCli *http.Client, apiKey, apiSecret, passphrase string) (float64, error) {
	c.mu.RLock()
	resolvedKey := c.apiKey
	resolvedSecret := c.apiSecret
	resolvedPass := c.passphrase
	baseURL := c.baseURL
	c.mu.RUnlock()

	if k := cleanCredential(apiKey); k != "" {
		resolvedKey = k
	}
	if s := cleanCredential(apiSecret); s != "" {
		resolvedSecret = s
	}
	if pw := cleanCredential(passphrase); pw != "" {
		resolvedPass = pw
	}
	if resolvedKey == "" || resolvedSecret == "" || resolvedPass == "" {
		return 0, fmt.Errorf("%w: okx API key, secret, and passphrase are required", ErrIncompleteCredentials)
	}
	if httpCli == nil {
		httpCli = newHTTPClient()
	}
	tmp := &OKXAccountClient{
		apiKey:     resolvedKey,
		apiSecret:  resolvedSecret,
		passphrase: resolvedPass,
		baseURL:    baseURL,
		httpCli:    httpCli,
	}
	var balResp okxBalanceResp
	if err := tmp.signedGet(ctx, "/api/v5/account/balance?ccy=USDT", &balResp); err != nil {
		return 0, err
	}
	walletBal, _, _, _, _ := extractOKXBalance(balResp)
	return walletBal, nil
}

func (c *OKXAccountClient) signedGet(ctx context.Context, requestPath string, dst any) error {
	c.mu.RLock()
	key, sec, pass := c.apiKey, c.apiSecret, c.passphrase
	c.mu.RUnlock()
	if key == "" || sec == "" || pass == "" {
		return fmt.Errorf("okx read-only api credentials incomplete")
	}

	ts := time.Now().UTC().Format("2006-01-02T15:04:05.000Z")
	mac := hmac.New(sha256.New, []byte(sec))
	mac.Write([]byte(ts + http.MethodGet + requestPath))
	sig := base64.StdEncoding.EncodeToString(mac.Sum(nil))

	fullURL := strings.TrimRight(c.baseURL, "/") + requestPath
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, fullURL, nil)
	if err != nil {
		return err
	}
	req.Header.Set("OK-ACCESS-KEY", key)
	req.Header.Set("OK-ACCESS-SIGN", sig)
	req.Header.Set("OK-ACCESS-TIMESTAMP", ts)
	req.Header.Set("OK-ACCESS-PASSPHRASE", pass)
	req.Header.Set("Content-Type", "application/json")

	resp, err := c.httpCli.Do(req)
	if err != nil {
		return err
	}
	defer func() { _ = resp.Body.Close() }()
	if resp.StatusCode >= 300 && resp.StatusCode < 400 {
		return fmt.Errorf("okx http %d: unexpected redirect", resp.StatusCode)
	}
	body, err := readBoundedBody(resp.Body, defaultHTTPBodyLimitBytes)
	if err != nil {
		return fmt.Errorf("okx read: %w", err)
	}
	if isGeoRestrictedError(resp.StatusCode, string(body)) {
		return formatGeoRestrictedError("okx", requestPath, resp.StatusCode)
	}
	if resp.StatusCode >= 400 {
		return fmt.Errorf("okx http %d: %s", resp.StatusCode, truncateErrorSnippet(string(body)))
	}

	var envelope struct {
		Code string `json:"code"`
		Msg  string `json:"msg"`
	}
	if err := json.Unmarshal(body, &envelope); err == nil && envelope.Code != "" && envelope.Code != "0" {
		return fmt.Errorf("okx api error %s: %s", envelope.Code, truncateErrorSnippet(envelope.Msg))
	}
	return json.Unmarshal(body, dst)
}

type okxBalanceResp struct {
	Data []struct {
		TotalEq string `json:"totalEq"`
		IMR     string `json:"imr"`
		Details []struct {
			Ccy      string `json:"ccy"`
			CashBal  string `json:"cashBal"`
			Eq       string `json:"eq"`
			EqUsd    string `json:"eqUsd"`
			AvailBal string `json:"availBal"`
			AvailEq  string `json:"availEq"`
			IMR      string `json:"imr"`
			UPL      string `json:"upl"`
		} `json:"details"`
	} `json:"data"`
}

type okxPositionRow struct {
	InstID      string `json:"instId"`
	PosSide     string `json:"posSide"`
	Pos         string `json:"pos"`
	MgnMode     string `json:"mgnMode"`
	Lever       string `json:"lever"`
	AvgPx       string `json:"avgPx"`
	MarkPx      string `json:"markPx"`
	UPL         string `json:"upl"`
	LiqPx       string `json:"liqPx"`
	Margin      string `json:"margin"`
	IMR         string `json:"imr"`
	BePx        string `json:"bePx"`
	RealizedPnl string `json:"realizedPnl"`
	UTime       string `json:"uTime"`
}

type okxPosHistoryRow struct {
	InstID        string `json:"instId"`
	PosID         string `json:"posId"`
	Direction     string `json:"direction"`
	MgnMode       string `json:"mgnMode"`
	Lever         string `json:"lever"`
	OpenAvgPx     string `json:"openAvgPx"`
	CloseAvgPx    string `json:"closeAvgPx"`
	CloseTotalPos string `json:"closeTotalPos"`
	Pnl           string `json:"pnl"`
	Fee           string `json:"fee"`
	FundingFee    string `json:"fundingFee"`
	RealizedPnl   string `json:"realizedPnl"`
	CTime         string `json:"cTime"`
	UTime         string `json:"uTime"`
}

type okxFillRow struct {
	InstID  string `json:"instId"`
	TradeID string `json:"tradeId"`
	OrdID   string `json:"ordId"`
	BillID  string `json:"billId"`
	Side    string `json:"side"`
	PosSide string `json:"posSide"`
	FillPx  string `json:"fillPx"`
	FillSz  string `json:"fillSz"`
	Fee     string `json:"fee"`
	FeeCcy  string `json:"feeCcy"`
	FillPnl string `json:"fillPnl"`
	TS      string `json:"ts"`
}

// SyncToCache pulls read-only OKX USDT-SWAP balances, open positions, position history,
// and fills into desktop-cache.db under exchange="okx".
func (c *OKXAccountClient) SyncToCache(
	ctx context.Context,
	store *cache.Store,
	_ *storage.Journal,
	_ []string,
) (*AccountSyncOutcome, error) {
	if c == nil || store == nil {
		return nil, fmt.Errorf("account client or cache store not initialized")
	}
	if !c.HasKeys() {
		return nil, fmt.Errorf("okx read-only api credentials not configured")
	}

	const ex = "okx"

	var (
		balResp okxBalanceResp
		balErr  error
		posResp struct {
			Data []okxPositionRow `json:"data"`
		}
		posErr   error
		histResp struct {
			Data []okxPosHistoryRow `json:"data"`
		}
		histErr     error
		fillsRecent struct {
			Data []okxFillRow `json:"data"`
		}
		fillsHist struct {
			Data []okxFillRow `json:"data"`
		}
		ctValByInst map[string]float64
	)

	var wg sync.WaitGroup
	wg.Add(5)
	go func() {
		defer wg.Done()
		balErr = c.signedGet(ctx, "/api/v5/account/balance?ccy=USDT", &balResp)
	}()
	go func() {
		defer wg.Done()
		posErr = c.signedGet(ctx, "/api/v5/account/positions?instType=SWAP", &posResp)
	}()
	go func() {
		defer wg.Done()
		histErr = c.signedGet(ctx, "/api/v5/account/positions-history?instType=SWAP&limit=100", &histResp)
	}()
	go func() {
		defer wg.Done()
		_ = c.signedGet(ctx, "/api/v5/trade/fills-history?instType=SWAP&limit=100", &fillsHist)
		_ = c.signedGet(ctx, "/api/v5/trade/fills?instType=SWAP&limit=100", &fillsRecent)
	}()
	go func() {
		defer wg.Done()
		ctValByInst = fetchOKXSwapCtValMap(ctx, c.httpCli)
	}()
	wg.Wait()

	for _, fetchErr := range []error{balErr, posErr, histErr} {
		if fetchErr != nil {
			_ = store.SetExchangeMeta(ctx, ex, "sync_error", truncateErrorSnippet(fetchErr.Error()))
			return nil, fetchErr
		}
	}

	walletBal, totalEq, availBal, initMargin, upl := extractOKXBalance(balResp)
	nowSec := time.Now().Unix()

	openPositions := buildOKXOpenPositions(posResp.Data, ctValByInst, nowSec)

	trades := make([]cache.SyncedTrade, 0, len(histResp.Data))
	for _, r := range histResp.Data {
		if !strings.HasSuffix(r.InstID, "-USDT-SWAP") {
			continue
		}
		sym := denormalizeSymbol(r.InstID)
		if sym == "" {
			continue
		}
		ctVal := ctValByInst[r.InstID]
		if ctVal <= 0 {
			ctVal = 1
		}
		qty := math.Abs(parseFloat(r.CloseTotalPos)) * ctVal
		dir := "long"
		posSide := "LONG"
		if strings.EqualFold(r.Direction, "short") {
			dir = "short"
			posSide = "SHORT"
		}
		gross := parseFloat(r.Pnl)
		feeUSD := math.Abs(parseFloat(r.Fee))
		fundingUSD := parseFloat(r.FundingFee)
		netPnL := parseFloat(r.RealizedPnl)
		if strings.TrimSpace(r.RealizedPnl) == "" {
			netPnL = gross - feeUSD + fundingUSD
		}
		cMs, _ := strconv.ParseInt(r.CTime, 10, 64)
		uMs, _ := strconv.ParseInt(r.UTime, 10, 64)
		id := strings.TrimSpace(r.PosID)
		if id == "" {
			id = fmt.Sprintf("%s-%d", sym, uMs)
		}
		trades = append(trades, cache.SyncedTrade{
			Exchange:     ex,
			ID:           fmt.Sprintf("okx-%s-%d", id, uMs),
			Symbol:       sym,
			Direction:    dir,
			PositionSide: posSide,
			MarginMode:   strings.ToLower(strings.TrimSpace(r.MgnMode)),
			Leverage:     parseFloat(r.Lever),
			EntryPrice:   parseFloat(r.OpenAvgPx),
			ExitPrice:    parseFloat(r.CloseAvgPx),
			Qty:          qty,
			EntryTimeMs:  cMs,
			ExitTimeMs:   uMs,
			RealizedPnL:  gross,
			FeeUSD:       feeUSD,
			FundingUSD:   fundingUSD,
			NetPnL:       netPnL,
			Status:       "closed",
		})
	}

	fillSeen := make(map[string]bool)
	fills := make([]cache.TradeFill, 0, len(fillsRecent.Data)+len(fillsHist.Data))
	for _, r := range append(fillsRecent.Data, fillsHist.Data...) {
		if !strings.HasSuffix(r.InstID, "-USDT-SWAP") {
			continue
		}
		sym := denormalizeSymbol(r.InstID)
		if sym == "" {
			continue
		}
		fillID := strings.TrimSpace(r.TradeID)
		if fillID == "" {
			fillID = strings.TrimSpace(r.BillID)
		}
		if fillID == "" {
			fillID = fmt.Sprintf("%s-%s-%s", r.OrdID, r.TS, r.FillPx)
		}
		if fillSeen[fillID] {
			continue
		}
		fillSeen[fillID] = true
		ctVal := ctValByInst[r.InstID]
		if ctVal <= 0 {
			ctVal = 1
		}
		px := parseFloat(r.FillPx)
		qty := math.Abs(parseFloat(r.FillSz)) * ctVal
		tsMs, _ := strconv.ParseInt(r.TS, 10, 64)
		posSide := strings.ToUpper(strings.TrimSpace(r.PosSide))
		if posSide == "" {
			posSide = "NET"
		}
		fills = append(fills, cache.TradeFill{
			Exchange:        ex,
			FillID:          fillID,
			OrderID:         strings.TrimSpace(r.OrdID),
			Symbol:          sym,
			Side:            strings.ToUpper(strings.TrimSpace(r.Side)),
			PositionSide:    posSide,
			Price:           px,
			Qty:             qty,
			QuoteQty:        px * qty,
			Commission:      math.Abs(parseFloat(r.Fee)),
			CommissionAsset: strings.ToUpper(strings.TrimSpace(r.FeeCcy)),
			RealizedPnL:     parseFloat(r.FillPnl),
			TimeMs:          tsMs,
			TradeID:         strings.TrimSpace(r.TradeID),
		})
	}

	if err := persistAccountSync(ctx, store, ex, trades, fills, openPositions, walletBal, upl, nowSec); err != nil {
		return nil, err
	}
	_ = store.SetExchangeMeta(ctx, ex, "account_type", "OKX SWAP")
	_ = store.SetExchangeMeta(ctx, ex, "total_equity_usd", strconv.FormatFloat(totalEq, 'f', 6, 64))
	_ = store.SetExchangeMeta(ctx, ex, "available_balance_usd", strconv.FormatFloat(availBal, 'f', 6, 64))
	_ = store.SetExchangeMeta(ctx, ex, "initial_margin_usd", strconv.FormatFloat(initMargin, 'f', 6, 64))

	return &AccountSyncOutcome{
		SyncedTrades:     len(trades),
		SyncedFills:      len(fills),
		OpenPositions:    len(openPositions),
		WalletBalanceUSD: walletBal,
		UnrealizedPnLUSD: upl,
		LastSyncAt:       nowSec,
	}, nil
}

func extractOKXBalance(resp okxBalanceResp) (walletBal, totalEq, availBal, initMargin, upl float64) {
	if len(resp.Data) == 0 {
		return 0, 0, 0, 0, 0
	}
	acct := resp.Data[0]
	totalEq = parseFloat(acct.TotalEq)
	initMargin = parseFloat(acct.IMR)
	for _, d := range acct.Details {
		if !strings.EqualFold(d.Ccy, "USDT") {
			continue
		}
		walletBal = parseFloat(d.CashBal)
		if walletBal == 0 {
			walletBal = parseFloat(d.Eq)
		}
		if eq := parseFloat(d.EqUsd); eq > 0 {
			totalEq = eq
		} else if eq := parseFloat(d.Eq); eq > 0 && totalEq == 0 {
			totalEq = eq
		}
		availBal = parseFloat(d.AvailBal)
		if availBal == 0 {
			availBal = parseFloat(d.AvailEq)
		}
		if imr := parseFloat(d.IMR); imr > 0 {
			initMargin = imr
		}
		upl = parseFloat(d.UPL)
		break
	}
	if walletBal == 0 && totalEq > 0 {
		walletBal = totalEq
	}
	return walletBal, totalEq, availBal, initMargin, upl
}

func buildOKXOpenPositions(rows []okxPositionRow, ctValByInst map[string]float64, nowSec int64) []cache.OpenPosition {
	openPositions := make([]cache.OpenPosition, 0, len(rows))
	for _, r := range rows {
		if !strings.HasSuffix(r.InstID, "-USDT-SWAP") {
			continue
		}
		rawPos := parseFloat(r.Pos)
		if math.Abs(rawPos) <= 1e-12 {
			continue
		}
		sym := denormalizeSymbol(r.InstID)
		if sym == "" {
			continue
		}
		ctVal := ctValByInst[r.InstID]
		if ctVal <= 0 {
			ctVal = 1
		}
		absQty := math.Abs(rawPos) * ctVal
		entryPx := parseFloat(r.AvgPx)
		markPx := parseFloat(r.MarkPx)
		if markPx <= 0 {
			markPx = entryPx
		}
		posSide := normalizeOKXPositionSide(r.PosSide, rawPos)
		qty := absQty
		if posSide == "SHORT" {
			qty = -absQty
		}
		marginVal := parseFloat(r.Margin)
		if marginVal <= 0 {
			marginVal = parseFloat(r.IMR)
		}
		uTime, _ := strconv.ParseInt(r.UTime, 10, 64)
		if uTime > 1e12 {
			uTime /= 1000
		}
		if uTime <= 0 {
			uTime = nowSec
		}
		openPositions = append(openPositions, cache.OpenPosition{
			Exchange:       "okx",
			Symbol:         sym,
			PositionSide:   posSide,
			MarginMode:     strings.ToLower(strings.TrimSpace(r.MgnMode)),
			Leverage:       parseFloat(r.Lever),
			Qty:            qty,
			EntryPrice:     entryPx,
			MarkPrice:      markPx,
			UnrealizedPnL:  parseFloat(r.UPL),
			LiqPrice:       parseFloat(r.LiqPx),
			IsolatedWallet: marginVal,
			PositionValue:  absQty * markPx,
			BreakEvenPrice: parseFloat(r.BePx),
			CurRealisedPnL: parseFloat(r.RealizedPnl),
			UpdatedAt:      uTime,
		})
	}
	return openPositions
}

func normalizeOKXPositionSide(rawPosSide string, signedPos float64) string {
	switch strings.ToLower(strings.TrimSpace(rawPosSide)) {
	case "long":
		return "LONG"
	case "short":
		return "SHORT"
	default:
		if signedPos < 0 {
			return "SHORT"
		}
		return "LONG"
	}
}

func fetchOKXSwapCtValMap(ctx context.Context, cli *http.Client) map[string]float64 {
	body, err := doHTTPGet(ctx, cli, okxRESTEndpoint+"/api/v5/public/instruments?instType=SWAP")
	if err != nil {
		return nil
	}
	var resp struct {
		Code string `json:"code"`
		Data []struct {
			InstID string `json:"instId"`
			CtVal  string `json:"ctVal"`
		} `json:"data"`
	}
	if json.Unmarshal(body, &resp) != nil || resp.Code != "0" {
		return nil
	}
	out := make(map[string]float64, len(resp.Data))
	for _, item := range resp.Data {
		if v := parseFloat(item.CtVal); v > 0 {
			out[item.InstID] = v
		}
	}
	return out
}
