package data

import (
	"compress/gzip"
	"context"
	"crypto/aes"
	"crypto/cipher"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strings"
	"time"

	"github.com/ArchdevilForge/kairos/internal/utils"
)

// ---------------------------------------------------------------------------
// CoinGlass encrypted API client.
// Ported from src/kairos/data/coinglass_client.py.
// ---------------------------------------------------------------------------

const (
	coinglassBase = "https://capi.coinglass.com"

	maxCoinGlassKeyBytes     int64 = 1 << 10  // 1 KiB cap for decrypted AES key
	maxCoinGlassPayloadBytes int64 = 16 << 20 // 16 MiB cap for decrypted JSON payload
	maxHTTPResponseBytes     int64 = 16 << 20 // 16 MiB cap for raw HTTP response bodies
	maxHTTPRedirects               = 5
)

func readBounded(r io.Reader, limit int64) ([]byte, error) {
	if limit < 0 {
		return nil, fmt.Errorf("invalid read limit %d", limit)
	}
	data, err := io.ReadAll(io.LimitReader(r, limit+1))
	if err != nil {
		return nil, err
	}
	if int64(len(data)) > limit {
		return nil, fmt.Errorf("stream exceeds limit of %d bytes", limit)
	}
	return data, nil
}

func safeCheckRedirect(req *http.Request, via []*http.Request) error {
	if len(via) == 0 {
		return nil
	}
	if len(via) >= maxHTTPRedirects {
		return fmt.Errorf("stopped after %d redirects", len(via))
	}
	nextScheme := strings.ToLower(req.URL.Scheme)
	if nextScheme != "http" && nextScheme != "https" {
		return fmt.Errorf("redirect to unsupported scheme %q is not allowed", req.URL.Scheme)
	}
	prev := via[len(via)-1]
	prevScheme := strings.ToLower(prev.URL.Scheme)
	if prevScheme == "https" && nextScheme != "https" {
		return fmt.Errorf("redirect scheme downgrade from %s to %s is not allowed", prev.URL.Scheme, req.URL.Scheme)
	}
	if !sameRedirectOrigin(prev.URL, req.URL) {
		return fmt.Errorf("cross-host redirect from %s to %s is not allowed", prev.URL.Host, req.URL.Host)
	}
	return nil
}

func sameRedirectOrigin(prev, next *url.URL) bool {
	if !strings.EqualFold(prev.Hostname(), next.Hostname()) {
		return false
	}
	prevPort := effectivePort(prev)
	nextPort := effectivePort(next)
	if prevPort == nextPort {
		return true
	}
	return strings.EqualFold(prev.Scheme, "http") && prevPort == "80" &&
		strings.EqualFold(next.Scheme, "https") && nextPort == "443"
}

func effectivePort(u *url.URL) string {
	if p := u.Port(); p != "" {
		return p
	}
	switch strings.ToLower(u.Scheme) {
	case "https":
		return "443"
	case "http":
		return "80"
	default:
		return ""
	}
}

// sharedHTTPClient reuses http.DefaultTransport's connection pool across
// CoinGlass and CoinGecko REST calls while enforcing safe redirect handling;
// per-request deadlines are enforced via request contexts rather than
// client-level timeouts.
var sharedHTTPClient = &http.Client{
	CheckRedirect: safeCheckRedirect,
}

// keyTable maps encryption version identifiers to key seeds.
var keyTable = map[string]string{
	"55": "170b070da9654622",
	"66": "d6537d845a964081",
	"77": "863f08689c97435b",
}

// ---------------------------------------------------------------------------
// Error types
// ---------------------------------------------------------------------------

// CoinGlassError is the base error for CoinGlass client failures.
type CoinGlassError struct {
	msg string
}

func (e *CoinGlassError) Error() string { return "coinglass: " + e.msg }

// CoinGlassAPIError is returned when the CoinGlass HTTP request fails.
type CoinGlassAPIError struct{ CoinGlassError }

// CoinGlassDecodeError is returned when decryption or response parsing fails.
type CoinGlassDecodeError struct{ CoinGlassError }

// ---------------------------------------------------------------------------
// ECB block mode (Go's crypto/cipher omits ECB for security reasons, but
// CoinGlass requires it for compatibility).
// ---------------------------------------------------------------------------

type ecb struct {
	b  cipher.Block
	bs int
}

func newECB(b cipher.Block) *ecb {
	return &ecb{b: b, bs: b.BlockSize()}
}

type ecbDecryptor ecb

// NewECBDecryptor returns a BlockMode that decrypts in ECB mode.
func NewECBDecryptor(b cipher.Block) cipher.BlockMode {
	return (*ecbDecryptor)(newECB(b))
}

func (x *ecbDecryptor) BlockSize() int { return x.bs }

func (x *ecbDecryptor) CryptBlocks(dst, src []byte) {
	if len(src)%x.bs != 0 {
		panic("crypto/cipher: input not full blocks")
	}
	if len(dst) < len(src) {
		panic("crypto/cipher: output smaller than input")
	}
	for i := 0; i < len(src); i += x.bs {
		x.b.Decrypt(dst[i:i+x.bs], src[i:i+x.bs])
	}
}

// ---------------------------------------------------------------------------
// PKCS7 unpadding
// ---------------------------------------------------------------------------

func unpadPKCS7(b []byte) ([]byte, error) {
	if len(b) == 0 {
		return nil, fmt.Errorf("empty data")
	}
	n := int(b[len(b)-1])
	if n == 0 || n > len(b) {
		return nil, fmt.Errorf("invalid PKCS7 padding length %d", n)
	}
	for _, v := range b[len(b)-n:] {
		if v != byte(n) {
			return nil, fmt.Errorf("invalid PKCS7 padding")
		}
	}
	return b[:len(b)-n], nil
}

// ---------------------------------------------------------------------------
// Core decryption
// ---------------------------------------------------------------------------

// aesDecrypt performs AES-ECB decryption with PKCS7 unpadding.
func aesDecrypt(ciphertext, key []byte) ([]byte, error) {
	block, err := aes.NewCipher(key)
	if err != nil {
		return nil, fmt.Errorf("aes cipher: %w", err)
	}
	if len(ciphertext)%block.BlockSize() != 0 {
		return nil, fmt.Errorf("ciphertext length %d is not a multiple of block size %d", len(ciphertext), block.BlockSize())
	}
	mode := NewECBDecryptor(block)
	plain := make([]byte, len(ciphertext))
	mode.CryptBlocks(plain, ciphertext)
	return unpadPKCS7(plain)
}

// DecryptCoinGlassResponse decrypts an encrypted CoinGlass response body.
// Ported from coinglass-decrypt/decrypt.py (v=0/1/2 daily rotation + legacy 55/66/77).
// cacheTs is the request header cache-ts-v2 (required when v=0).
// timeHeader is the response header time (required when v=2).
func DecryptCoinGlassResponse(encryptedBody []byte, userTokenB64, v, reqURL, cacheTs, timeHeader string) (any, error) {
	plaintext, err := DecryptCoinGlassResponseRaw(encryptedBody, userTokenB64, v, reqURL, cacheTs, timeHeader)
	if err != nil {
		return nil, err
	}
	var result any
	if err := json.Unmarshal(plaintext, &result); err != nil {
		return nil, &CoinGlassDecodeError{CoinGlassError{msg: fmt.Sprintf("json decode result: %v", err)}}
	}
	return result, nil
}

// DecryptCoinGlassResponseRaw decrypts an encrypted CoinGlass response body and
// returns the raw decrypted JSON bytes.
func DecryptCoinGlassResponseRaw(encryptedBody []byte, userTokenB64, v, reqURL, cacheTs, timeHeader string) ([]byte, error) {
	// Parse outer JSON to get the base64-encoded payload.
	outer := make(map[string]any)
	if err := json.Unmarshal(encryptedBody, &outer); err != nil {
		return nil, &CoinGlassDecodeError{CoinGlassError{msg: fmt.Sprintf("json decode outer: %v", err)}}
	}
	dataStr, ok := outer["data"].(string)
	if !ok {
		return nil, &CoinGlassDecodeError{CoinGlassError{msg: "missing or non-string 'data' field in response"}}
	}
	payload, err := base64.StdEncoding.DecodeString(dataStr)
	if err != nil {
		return nil, &CoinGlassDecodeError{CoinGlassError{msg: fmt.Sprintf("base64 decode payload: %v", err)}}
	}
	token, err := base64.StdEncoding.DecodeString(userTokenB64)
	if err != nil {
		return nil, &CoinGlassDecodeError{CoinGlassError{msg: fmt.Sprintf("base64 decode user token: %v", err)}}
	}

	// Derive key0 from v header (CoinGlass webpack module 12471, function Xt).
	key0, err := deriveKey0(v, reqURL, cacheTs, timeHeader)
	if err != nil {
		return nil, &CoinGlassDecodeError{CoinGlassError{msg: err.Error()}}
	}

	// Step 1: decrypt token using key0 to get the actual AES key.
	step1, err := aesDecrypt(token, []byte(key0))
	if err != nil {
		return nil, &CoinGlassDecodeError{CoinGlassError{msg: fmt.Sprintf("step1 decrypt: %v", err)}}
	}
	gzr1, err := gzip.NewReader(strings.NewReader(string(step1)))
	if err != nil {
		return nil, &CoinGlassDecodeError{CoinGlassError{msg: fmt.Sprintf("step1 gunzip: %v", err)}}
	}
	actualKey, err := readBounded(gzr1, maxCoinGlassKeyBytes)
	_ = gzr1.Close()
	if err != nil {
		return nil, &CoinGlassDecodeError{CoinGlassError{msg: fmt.Sprintf("step1 gunzip read: %v", err)}}
	}

	// Step 2: decrypt payload using the actual key.
	step2, err := aesDecrypt(payload, actualKey)
	if err != nil {
		return nil, &CoinGlassDecodeError{CoinGlassError{msg: fmt.Sprintf("step2 decrypt: %v", err)}}
	}
	gzr2, err := gzip.NewReader(strings.NewReader(string(step2)))
	if err != nil {
		return nil, &CoinGlassDecodeError{CoinGlassError{msg: fmt.Sprintf("step2 gunzip: %v", err)}}
	}
	plaintext, err := readBounded(gzr2, maxCoinGlassPayloadBytes)
	_ = gzr2.Close()
	if err != nil {
		return nil, &CoinGlassDecodeError{CoinGlassError{msg: fmt.Sprintf("step2 gunzip read: %v", err)}}
	}

	return plaintext, nil
}

func deriveKey0(v, reqURL, cacheTs, timeHeader string) (string, error) {
	var constant string
	switch v {
	case "0":
		if cacheTs == "" {
			return "", fmt.Errorf("v=0 requires cache-ts-v2 request header")
		}
		constant = cacheTs
	case "1":
		parsed, err := url.Parse(reqURL)
		if err != nil {
			return "", fmt.Errorf("v=1 invalid url: %v", err)
		}
		constant = parsed.Path
		if constant == "" {
			constant = strings.SplitN(reqURL, "?", 2)[0]
		}
	case "2":
		if timeHeader == "" {
			return "", fmt.Errorf("v=2 requires time response header")
		}
		constant = timeHeader
	default:
		seed, ok := keyTable[v]
		if !ok {
			return "", fmt.Errorf("unknown encryption version: %s", v)
		}
		constant = seed
	}
	encoded := base64.StdEncoding.EncodeToString([]byte(constant))
	if len(encoded) < 16 {
		return "", fmt.Errorf("v=%s key seed too short: base64 length %d < 16", v, len(encoded))
	}
	return encoded[:16], nil
}

// ---------------------------------------------------------------------------
// HTTP fetch
// ---------------------------------------------------------------------------

// FetchCoinGlassEndpoint fetches a CoinGlass endpoint and handles decryption.
// Uses Python coinglass-decrypt only when explicitly enabled via
// KAIROS_COINGLASS_USE_PYTHON; otherwise uses native Go decrypt. A single
// parent timeout budget is shared across both paths so fallback never doubles
// the caller timeout, and caller context cancellation aborts in-flight work.
func FetchCoinGlassEndpoint(ctx context.Context, path string, params map[string]string, timeout time.Duration) (any, error) {
	var result any
	if err := FetchCoinGlassEndpointInto(ctx, path, params, timeout, &result); err != nil {
		return nil, err
	}
	return result, nil
}

// FetchCoinGlassEndpointInto fetches a CoinGlass endpoint and decodes the
// unwrapped JSON payload directly into dst, avoiding intermediate map/slice
// re-marshaling.
func FetchCoinGlassEndpointInto(ctx context.Context, path string, params map[string]string, timeout time.Duration, dst any) error {
	raw, err := fetchCoinGlassEndpointRaw(ctx, path, params, timeout)
	if err != nil {
		return err
	}
	if err := json.Unmarshal(raw, dst); err != nil {
		return &CoinGlassDecodeError{CoinGlassError{msg: fmt.Sprintf("json decode result: %v", err)}}
	}
	return nil
}

func fetchCoinGlassEndpointRaw(ctx context.Context, path string, params map[string]string, timeout time.Duration) (json.RawMessage, error) {
	reqCtx := ctx
	var cancel context.CancelFunc
	if timeout > 0 {
		reqCtx, cancel = context.WithTimeout(ctx, timeout)
		defer cancel()
	}

	var remaining time.Duration
	if deadline, ok := reqCtx.Deadline(); ok {
		remaining = time.Until(deadline)
		if remaining <= 0 {
			return nil, context.DeadlineExceeded
		}
	} else {
		remaining = timeout
	}

	if raw, err := fetchCoinGlassViaPythonRaw(reqCtx, path, params, remaining); err == nil {
		return raw, nil
	}
	if err := reqCtx.Err(); err != nil {
		return nil, err
	}
	if deadline, ok := reqCtx.Deadline(); ok {
		remaining = time.Until(deadline)
		if remaining <= 0 {
			return nil, context.DeadlineExceeded
		}
	}
	return fetchCoinGlassNativeRaw(reqCtx, path, params, remaining)
}

func fetchCoinGlassNative(ctx context.Context, path string, params map[string]string, timeout time.Duration) (any, error) {
	raw, err := fetchCoinGlassNativeRaw(ctx, path, params, timeout)
	if err != nil {
		return nil, err
	}
	var payload any
	if err := json.Unmarshal(raw, &payload); err != nil {
		return nil, &CoinGlassDecodeError{CoinGlassError{msg: fmt.Sprintf("json decode result: %v", err)}}
	}
	return payload, nil
}

func fetchCoinGlassNativeRaw(ctx context.Context, path string, params map[string]string, timeout time.Duration) (json.RawMessage, error) {
	var u *url.URL
	var err error
	if strings.HasPrefix(path, "http://") || strings.HasPrefix(path, "https://") {
		u, err = url.Parse(path)
	} else {
		u, err = url.Parse(coinglassBase + "/" + strings.TrimLeft(path, "/"))
	}
	if err != nil {
		return nil, &CoinGlassError{msg: fmt.Sprintf("invalid url: %v", err)}
	}
	if len(params) > 0 {
		q := u.Query()
		for k, v := range params {
			q.Set(k, v)
		}
		u.RawQuery = q.Encode()
	}

	reqCtx := ctx
	var cancel context.CancelFunc
	if timeout > 0 {
		reqCtx, cancel = context.WithTimeout(ctx, timeout)
		defer cancel()
	}
	req, err := http.NewRequestWithContext(reqCtx, "GET", u.String(), nil)
	if err != nil {
		return nil, &CoinGlassError{msg: fmt.Sprintf("create request: %v", err)}
	}
	req.Header.Set("Accept", "application/json, text/plain, */*")
	cacheTs := fmt.Sprintf("%d", time.Now().UnixMilli())
	req.Header.Set("cache-ts-v2", cacheTs)
	req.Header.Set("encryption", "true")
	req.Header.Set("language", "en")
	req.Header.Set("Origin", "https://www.coinglass.com")
	req.Header.Set("Referer", "https://www.coinglass.com")
	req.Header.Set("User-Agent", "Mozilla/5.0 (X11; Linux x86_64) Chrome/125.0.0.0 Safari/537.36")

	resp, err := sharedHTTPClient.Do(req)
	if err != nil {
		return nil, &CoinGlassAPIError{CoinGlassError{msg: fmt.Sprintf("request failed for %s: %v", path, err)}}
	}
	defer func() { _ = resp.Body.Close() }()

	body, err := readBounded(resp.Body, maxHTTPResponseBytes)
	if err != nil {
		return nil, &CoinGlassAPIError{CoinGlassError{msg: fmt.Sprintf("read response for %s: %v", path, err)}}
	}

	// If encrypted headers are present, decrypt.
	user := resp.Header.Get("user")
	version := resp.Header.Get("v")
	if user != "" && version != "" {
		raw, err := DecryptCoinGlassResponseRaw(body, user, version, resp.Request.URL.String(), cacheTs, resp.Header.Get("time"))
		if err != nil {
			return nil, err
		}
		return json.RawMessage(raw), nil
	}

	// Otherwise, try plain JSON.
	unwrapped, err := unwrapCoinGlassRaw(body)
	if err != nil {
		return nil, &CoinGlassAPIError{CoinGlassError{msg: fmt.Sprintf("non-json response for %s: %v", path, err)}}
	}
	return unwrapped, nil
}

// ---------------------------------------------------------------------------
// Symbol normalization
// ---------------------------------------------------------------------------

// NormalizeCoinSymbol strips exchange suffixes to get the base coin name.
// Delegates to utils.NormalizeCoinSymbol so RSI/CoinGlass keys stay aligned.
func NormalizeCoinSymbol(symbol string) (string, error) {
	coin := utils.NormalizeCoinSymbol(symbol)
	if coin == "" {
		return "", &CoinGlassError{msg: "symbol is required"}
	}
	return coin, nil
}
