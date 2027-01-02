package notify

import (
	"bytes"
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"time"

	"github.com/ArchdevilForge/kairos/internal/types"
)

// DingTalkClient sends markdown alerts to a DingTalk custom-robot webhook.
type DingTalkClient struct {
	webhookURL string
	secret     string
	httpClient *http.Client
}

// NewDingTalkClient builds a client. webhookURL is required; secret enables 加签.
func NewDingTalkClient(webhookURL, secret string) (*DingTalkClient, error) {
	webhookURL = strings.TrimSpace(webhookURL)
	if webhookURL == "" {
		return nil, fmt.Errorf("DINGTALK_WEBHOOK_URL is required")
	}
	if _, err := url.ParseRequestURI(webhookURL); err != nil {
		return nil, fmt.Errorf("invalid DINGTALK_WEBHOOK_URL: %w", err)
	}
	return &DingTalkClient{
		webhookURL: webhookURL,
		secret:     strings.TrimSpace(secret),
		httpClient: &http.Client{Timeout: 10 * time.Second},
	}, nil
}

// IsConfigured reports whether a webhook is present.
func (d *DingTalkClient) IsConfigured() bool {
	return d != nil && d.webhookURL != ""
}

// SendText posts a markdown message (title truncated from first line).
func (d *DingTalkClient) SendText(ctx context.Context, text string) error {
	if !d.IsConfigured() {
		return fmt.Errorf("dingtalk not configured")
	}
	title := "kairos"
	if line, _, ok := strings.Cut(text, "\n"); ok && strings.TrimSpace(line) != "" {
		title = strings.TrimSpace(line)
	} else if strings.TrimSpace(text) != "" {
		title = strings.TrimSpace(text)
	}
	if len([]rune(title)) > 64 {
		title = string([]rune(title)[:64])
	}
	return d.sendMarkdown(ctx, title, text)
}

// SendEvent formats an AlertEvent as DingTalk markdown and sends it.
func (d *DingTalkClient) SendEvent(ctx context.Context, event types.AlertEvent) error {
	title, body := formatDingTalkEvent(event)
	return d.sendMarkdown(ctx, title, body)
}

func (d *DingTalkClient) sendMarkdown(ctx context.Context, title, text string) error {
	payload := map[string]any{
		"msgtype": "markdown",
		"markdown": map[string]string{
			"title": title,
			"text":  text,
		},
	}
	body, err := json.Marshal(payload)
	if err != nil {
		return err
	}
	endpoint, err := d.signedURL()
	if err != nil {
		return err
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, endpoint, bytes.NewReader(body))
	if err != nil {
		return err
	}
	req.Header.Set("Content-Type", "application/json")
	resp, err := d.httpClient.Do(req)
	if err != nil {
		return err
	}
	defer func() { _ = resp.Body.Close() }()
	raw, _ := io.ReadAll(io.LimitReader(resp.Body, 4096))
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return fmt.Errorf("dingtalk http %d: %s", resp.StatusCode, strings.TrimSpace(string(raw)))
	}
	var result struct {
		ErrCode int    `json:"errcode"`
		ErrMsg  string `json:"errmsg"`
	}
	if err := json.Unmarshal(raw, &result); err != nil {
		return fmt.Errorf("dingtalk decode: %w body=%s", err, strings.TrimSpace(string(raw)))
	}
	if result.ErrCode != 0 {
		return fmt.Errorf("dingtalk errcode=%d errmsg=%s", result.ErrCode, result.ErrMsg)
	}
	return nil
}

// signedURL appends timestamp+sign when secret is set (官方加签).
func (d *DingTalkClient) signedURL() (string, error) {
	if d.secret == "" {
		return d.webhookURL, nil
	}
	ts := strconv.FormatInt(time.Now().UnixMilli(), 10)
	sign, err := dingTalkSign(ts, d.secret)
	if err != nil {
		return "", err
	}
	u, err := url.Parse(d.webhookURL)
	if err != nil {
		return "", err
	}
	q := u.Query()
	q.Set("timestamp", ts)
	q.Set("sign", sign)
	u.RawQuery = q.Encode()
	return u.String(), nil
}

// dingTalkSign returns base64(hmac_sha256(secret, timestamp + "\n" + secret)).
// The DingTalk contract is that the *query parameter* is URL-encoded exactly
// once; signedURL builds the query via url.Values.Encode, which performs that
// encoding, so the raw base64 value must be returned here (escaping it again
// would double-encode and the server would reject the signature).
func dingTalkSign(timestamp, secret string) (string, error) {
	stringToSign := timestamp + "\n" + secret
	mac := hmac.New(sha256.New, []byte(secret))
	if _, err := mac.Write([]byte(stringToSign)); err != nil {
		return "", err
	}
	return base64.StdEncoding.EncodeToString(mac.Sum(nil)), nil
}

// ---------------------------------------------------------------------------
// Markdown formatters — same fields as Telegram HTML, DingTalk markup.
// ---------------------------------------------------------------------------

func formatDingTalkEvent(event types.AlertEvent) (title, body string) {
	return renderDingTalkMarkdown(buildAlertDoc(event))
}
