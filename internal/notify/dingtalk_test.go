package notify

import (
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/base64"
	"errors"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/ArchdevilForge/kairos/internal/types"
)

func TestDingTalkSign(t *testing.T) {
	t.Parallel()
	// dingTalkSign must return RAW base64: signedURL percent-encodes it once
	// via url.Values.Encode, so pre-escaping here would double-encode and the
	// server would reject the signature.
	ts := "1710000000000"
	secret := "SECtest"
	got, err := dingTalkSign(ts, secret)
	if err != nil {
		t.Fatal(err)
	}
	mac := hmac.New(sha256.New, []byte(secret))
	_, _ = mac.Write([]byte(ts + "\n" + secret))
	want := base64.StdEncoding.EncodeToString(mac.Sum(nil))
	if got != want {
		t.Fatalf("sign=%q want raw base64 %q", got, want)
	}
}

// The server decodes the query exactly once; what it sees must equal the raw
// base64 HMAC. This is the regression test for the double-encoding bug that
// made every 加签 robot reject requests.
func TestDingTalkSignedURL_ServerSideDecodeMatchesHMAC(t *testing.T) {
	t.Parallel()
	c, err := NewDingTalkClient("https://oapi.dingtalk.com/robot/send?access_token=tok", "SECtest")
	if err != nil {
		t.Fatal(err)
	}
	endpoint, err := c.signedURL()
	if err != nil {
		t.Fatal(err)
	}
	u, err := url.Parse(endpoint)
	if err != nil {
		t.Fatal(err)
	}
	q := u.Query() // performs the single server-side decode
	ts := q.Get("timestamp")
	gotSign := q.Get("sign")
	if ts == "" || gotSign == "" {
		t.Fatalf("missing timestamp/sign in %s", endpoint)
	}
	mac := hmac.New(sha256.New, []byte("SECtest"))
	_, _ = mac.Write([]byte(ts + "\nSECtest"))
	want := base64.StdEncoding.EncodeToString(mac.Sum(nil))
	if gotSign != want {
		t.Fatalf("server-side decoded sign=%q want=%q", gotSign, want)
	}
}

func TestDingTalkClient_SendMarkdown(t *testing.T) {
	t.Parallel()
	var gotPath string
	var gotBody string
	srv := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		gotPath = r.URL.RawQuery
		buf := make([]byte, 4096)
		n, _ := r.Body.Read(buf)
		gotBody = string(buf[:n])
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"errcode":0,"errmsg":"ok"}`))
	}))
	defer srv.Close()

	c, err := NewDingTalkClient(srv.URL+"?access_token=tok", "SECabc")
	if err != nil {
		t.Fatal(err)
	}
	c.SetHTTPClient(srv.Client())
	if err := c.SendText(context.Background(), "hello ding"); err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(gotPath, "timestamp=") || !strings.Contains(gotPath, "sign=") {
		t.Fatalf("signed query missing: %s", gotPath)
	}
	if !strings.Contains(gotBody, `"msgtype":"markdown"`) || !strings.Contains(gotBody, "hello ding") {
		t.Fatalf("body=%s", gotBody)
	}
}

func TestFormatDingTalkMarketPulse(t *testing.T) {
	t.Parallel()
	title, body := formatDingTalkEvent(types.AlertEvent{
		Event:     "market_impulse",
		Symbol:    "MARKET",
		Severity:  types.SeverityHigh,
		Timestamp: "2026-07-25T12:00:00Z",
		Data: map[string]any{
			"direction":             "up",
			"state_from":            "QUIET",
			"state_to":              "IMPULSE_UP",
			"median_return_60s_pct": 0.23,
			"breadth":               0.76,
			"advancers":             22,
			"valid_symbols":         29,
			"btc_return_pct":        0.31,
			"leaders":               []string{"SOL/USDT:USDT", "DOGE/USDT:USDT"},
		},
	})
	if !strings.Contains(title, "向上启动") {
		t.Fatalf("title=%s", title)
	}
	for _, need := range []string{"非指令", "0.23", "76%", "BTC", "SOL", "打开盘面"} {
		if !strings.Contains(body, need) {
			t.Fatalf("body missing %q:\n%s", need, body)
		}
	}
	// Must not leak HTML tags from Telegram formatter.
	if strings.Contains(body, "<b>") {
		t.Fatalf("unexpected HTML: %s", body)
	}
}

func TestFormatDingTalkAllEventTypes(t *testing.T) {
	t.Parallel()
	cases := []struct {
		name      string
		event     types.AlertEvent
		wantTitle string
		wantBody  []string
	}{
		{
			name: "default",
			event: types.AlertEvent{
				Event:     "volume_spike",
				Symbol:    "BTC/USDT:USDT",
				Price:     50000,
				ChangePct: 1.5,
				Condition: "ratio=4x",
				Exchange:  "binance",
				Severity:  types.SeverityMedium,
				Timestamp: "2026-07-25T10:20:00Z",
			},
			wantTitle: "[中] BTC 成交量异动",
			wantBody:  []string{"### [中] BTC 成交量异动", "**非指令** " + manualFooter, "**价/变**: 50000.00 / +1.50% | 10:20 UTC", "**触发**: ratio=4x", "**交易所**: binance"},
		},
		{
			name: "liquidation",
			event: types.AlertEvent{
				Event:     "liquidation",
				Symbol:    "ETH/USDT:USDT",
				Severity:  types.SeverityHigh,
				Timestamp: "2026-07-25T10:20:00Z",
				Data: map[string]any{
					"total_liquidation_millions": 8.2,
					"long_liquidation_pct":       75,
					"short_liquidation_pct":      25,
					"reason":                     "cascade",
				},
			},
			wantTitle: "[高] ETH 爆仓异动",
			wantBody:  []string{"**金额**: $8.2M | 10:20 UTC", "**多/空**: 75% / 25%", "**原因**: cascade"},
		},
		{
			name: "long_short_ratio",
			event: types.AlertEvent{
				Event:     "long_short_ratio",
				Symbol:    "SOL/USDT:USDT",
				Severity:  types.SeverityLow,
				Timestamp: "2026-07-25T10:20:00Z",
				Data: map[string]any{
					"long_rate":  62,
					"short_rate": 38,
					"ls_ratio":   1.63,
					"reason":     "crowded",
				},
			},
			wantTitle: "[低] SOL 多空比异动",
			wantBody:  []string{"**多/空**: 62% / 38% (比=1.63) | 10:20 UTC", "**原因**: crowded"},
		},
		{
			name: "data_stale",
			event: types.AlertEvent{
				Event:     "market_data_stale",
				Timestamp: "2026-07-25T10:20:00Z",
				Data: map[string]any{
					"outage_seconds":  180.0,
					"valid_symbols":   3,
					"universe_size":   10,
					"coverage":        0.3,
					"gate_reason":     "timeout",
					"min_valid":       5,
					"min_fresh_ratio": 0.5,
				},
			},
			wantTitle: "[告警] 大盘检测器数据不足",
			wantBody:  []string{"已持续：约 3 分钟，期间不会产生大盘告警", "原因：timeout", "10:20 UTC"},
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			title, body := formatDingTalkEvent(tc.event)
			if title != tc.wantTitle {
				t.Fatalf("title=%q want %q", title, tc.wantTitle)
			}
			for _, need := range tc.wantBody {
				if !strings.Contains(body, need) {
					t.Fatalf("body missing %q:\n%s", need, body)
				}
			}
			if strings.Contains(body, "<b>") {
				t.Fatalf("unexpected HTML in dingtalk body:\n%s", body)
			}
		})
	}
}

func TestNewDingTalkClient_RequiresURL(t *testing.T) {
	t.Parallel()
	if _, err := NewDingTalkClient("", ""); err == nil {
		t.Fatal("expected error")
	}
}

func TestNewDingTalkClient_URLValidationAndRedaction(t *testing.T) {
	cases := []struct {
		name       string
		webhookURL string
		forbid     []string
	}{
		{
			name:       "rejects_http_scheme",
			webhookURL: "http://oapi.dingtalk.com/robot/send?access_token=secret-http-tok",
			forbid:     []string{"secret-http-tok", "access_token"},
		},
		{
			name:       "rejects_missing_host",
			webhookURL: "https:///robot/send?access_token=secret-nohost-tok",
			forbid:     []string{"secret-nohost-tok", "access_token"},
		},
		{
			name:       "rejects_port_only_host",
			webhookURL: "https://:443/robot/send?access_token=secret-port-tok",
			forbid:     []string{"secret-port-tok", "access_token"},
		},
		{ //nolint:gosec // G101: test fixture URL with dummy userinfo
			name:       "rejects_embedded_userinfo",
			webhookURL: "https://alice:superpass@oapi.dingtalk.com/robot/send?access_token=secret-user-tok",
			forbid:     []string{"alice", "superpass", "secret-user-tok", "access_token"},
		},
		{
			name:       "redacts_parse_error",
			webhookURL: "https://oapi.dingtalk.com/robot/send?access_token=secret-parse-tok\x7f",
			forbid:     []string{"secret-parse-tok", "access_token"},
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if _, err := NewDingTalkClient(tc.webhookURL, ""); err == nil {
				t.Fatalf("expected error for %q", tc.webhookURL)
			} else {
				msg := err.Error()
				for _, leak := range tc.forbid {
					if strings.Contains(msg, leak) {
						t.Fatalf("error leaked %q: %s", leak, msg)
					}
				}
			}
		})
	}
}

func TestDingTalkClient_BlocksRedirects(t *testing.T) {
	var targetHits atomic.Int32
	target := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		targetHits.Add(1)
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"errcode":0,"errmsg":"ok"}`))
	}))
	defer target.Close()

	redirector := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		http.Redirect(w, r, target.URL+"/steal", http.StatusFound)
	}))
	defer redirector.Close()

	c, err := NewDingTalkClient(redirector.URL+"/robot/send?access_token=secret-redir-tok", "SECabc")
	if err != nil {
		t.Fatal(err)
	}
	// Even if a custom client with permissive redirects is passed, SetHTTPClient must keep redirect blocking.
	customClient := redirector.Client()
	customClient.CheckRedirect = func(*http.Request, []*http.Request) error { return nil }
	c.SetHTTPClient(customClient)

	err = c.SendText(context.Background(), "hello")
	if err == nil {
		t.Fatal("expected non-2xx error on redirect response")
	}
	if !strings.Contains(err.Error(), "dingtalk http 302") {
		t.Fatalf("expected HTTP 302 error, got: %v", err)
	}
	if targetHits.Load() != 0 {
		t.Fatalf("redirect target must not be contacted, got %d hits", targetHits.Load())
	}
}

func TestDingTalkClient_SanitizesTransportAndContextErrors(t *testing.T) {
	t.Run("transport_error_redacts_secrets", func(t *testing.T) {
		srv := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {}))
		addr := srv.URL
		client := srv.Client()
		srv.Close() // force connection refused

		c, err := NewDingTalkClient(addr+"/robot/send?access_token=secret-transport-tok#frag", "SECsecret")
		if err != nil {
			t.Fatal(err)
		}
		c.SetHTTPClient(client)

		err = c.SendText(context.Background(), "hello")
		if err == nil {
			t.Fatal("expected transport error")
		}
		msg := err.Error()
		for _, leak := range []string{"secret-transport-tok", "access_token", "timestamp=", "sign=", "#frag"} {
			if strings.Contains(msg, leak) {
				t.Fatalf("transport error leaked %q: %s", leak, msg)
			}
		}
		if !strings.Contains(msg, "/robot/send") {
			t.Fatalf("expected sanitized URL path in error, got: %s", msg)
		}
	})

	t.Run("preserves_context_canceled", func(t *testing.T) {
		srv := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			<-r.Context().Done()
		}))
		defer srv.Close()

		c, err := NewDingTalkClient(srv.URL+"/robot/send?access_token=secret-cancel-tok", "SECsecret")
		if err != nil {
			t.Fatal(err)
		}
		c.SetHTTPClient(srv.Client())

		ctx, cancel := context.WithCancel(context.Background())
		cancel()

		err = c.SendText(ctx, "hello")
		if err == nil {
			t.Fatal("expected canceled error")
		}
		if !errors.Is(err, context.Canceled) {
			t.Fatalf("expected errors.Is(err, context.Canceled), got: %v", err)
		}
		if strings.Contains(err.Error(), "secret-cancel-tok") || strings.Contains(err.Error(), "access_token") {
			t.Fatalf("canceled error leaked token: %s", err.Error())
		}
	})

	t.Run("preserves_context_deadline_exceeded", func(t *testing.T) {
		unblock := make(chan struct{})
		srv := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			select {
			case <-unblock:
			case <-r.Context().Done():
			}
		}))
		defer srv.Close()
		defer close(unblock)

		c, err := NewDingTalkClient(srv.URL+"/robot/send?access_token=secret-timeout-tok", "SECsecret")
		if err != nil {
			t.Fatal(err)
		}
		c.SetHTTPClient(srv.Client())

		ctx, cancel := context.WithTimeout(context.Background(), 20*time.Millisecond)
		defer cancel()

		err = c.SendText(ctx, "hello")
		if err == nil {
			t.Fatal("expected deadline exceeded error")
		}
		if !errors.Is(err, context.DeadlineExceeded) {
			t.Fatalf("expected errors.Is(err, context.DeadlineExceeded), got: %v", err)
		}
		if strings.Contains(err.Error(), "secret-timeout-tok") || strings.Contains(err.Error(), "access_token") {
			t.Fatalf("timeout error leaked token: %s", err.Error())
		}
	})

	t.Run("sanitizes_signedURL_and_request_parse_errors", func(t *testing.T) {
		c := &DingTalkClient{ //nolint:gosec // G101: test fixture URL with dummy userinfo
			webhookURL: "https://user:pass@oapi.dingtalk.com/robot/send?access_token=secret-bad-tok\n",
			secret:     "SECsecret",
			httpClient: &http.Client{CheckRedirect: noRedirect},
		}
		err := c.SendText(context.Background(), "hello")
		if err == nil {
			t.Fatal("expected parse error from signedURL")
		}
		for _, leak := range []string{"secret-bad-tok", "access_token", "user", "pass"} {
			if strings.Contains(err.Error(), leak) {
				t.Fatalf("signedURL error leaked %q: %s", leak, err.Error())
			}
		}

		cNoSecret := &DingTalkClient{ //nolint:gosec // G101: test fixture URL with dummy userinfo
			webhookURL: "https://user:pass@oapi.dingtalk.com/robot/send?access_token=secret-req-tok\n",
			httpClient: &http.Client{CheckRedirect: noRedirect},
		}
		err = cNoSecret.SendText(context.Background(), "hello")
		if err == nil {
			t.Fatal("expected parse error from NewRequestWithContext")
		}
		for _, leak := range []string{"secret-req-tok", "access_token", "user", "pass"} {
			if strings.Contains(err.Error(), leak) {
				t.Fatalf("request error leaked %q: %s", leak, err.Error())
			}
		}
	})
}
