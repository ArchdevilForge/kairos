package deskapi

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/coder/websocket"
)

func newWSAuthTestServer(t *testing.T, token string, authTimeout time.Duration) (*Server, *httptest.Server) {
	t.Helper()
	srv := NewServer(nil, nil, token)
	srv.wsAuthTimeout = authTimeout
	ts := httptest.NewServer(srv.Handler())
	t.Cleanup(func() {
		ts.Close()
		srv.Close()
	})
	return srv, ts
}

func TestWSAuth_BearerHeader(t *testing.T) {
	_, ts := newWSAuthTestServer(t, "secret-tok", 2*time.Second)
	wsURL := "ws" + strings.TrimPrefix(ts.URL, "http") + "/api/v1/ws"

	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()

	conn, _, err := websocket.Dial(ctx, wsURL, &websocket.DialOptions{
		HTTPHeader: http.Header{
			"Authorization": []string{"Bearer secret-tok"},
		},
	})
	if err != nil {
		t.Fatalf("ws dial: %v", err)
	}
	defer func() { _ = conn.Close(websocket.StatusNormalClosure, "") }()

	if err := conn.Write(ctx, websocket.MessageText, []byte(`{"type":"subscribe","symbol":"","tfs":[]}`)); err != nil {
		t.Fatalf("ws write subscribe: %v", err)
	}
	_, raw, err := conn.Read(ctx)
	if err != nil {
		t.Fatalf("ws read subscribed: %v", err)
	}
	var ack struct {
		Type string `json:"type"`
	}
	if err := json.Unmarshal(raw, &ack); err != nil || ack.Type != "subscribed" {
		t.Fatalf("expected subscribed ack, got %q (err=%v)", string(raw), err)
	}
}

func TestWSAuth_FirstFrameAuthMessage(t *testing.T) {
	_, ts := newWSAuthTestServer(t, "secret-tok", 2*time.Second)
	wsURL := "ws" + strings.TrimPrefix(ts.URL, "http") + "/api/v1/ws"

	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()

	conn, _, err := websocket.Dial(ctx, wsURL, nil)
	if err != nil {
		t.Fatalf("ws dial: %v", err)
	}
	defer func() { _ = conn.Close(websocket.StatusNormalClosure, "") }()

	if err := conn.Write(ctx, websocket.MessageText, []byte(`{"type":"auth","token":"secret-tok"}`)); err != nil {
		t.Fatalf("ws write auth: %v", err)
	}
	_, rawAuth, err := conn.Read(ctx)
	if err != nil {
		t.Fatalf("ws read auth ack: %v", err)
	}
	var authAck struct {
		Type string `json:"type"`
	}
	if err := json.Unmarshal(rawAuth, &authAck); err != nil || authAck.Type != "authenticated" {
		t.Fatalf("expected authenticated ack, got %q (err=%v)", string(rawAuth), err)
	}

	if err := conn.Write(ctx, websocket.MessageText, []byte(`{"type":"subscribe","symbol":"","tfs":[]}`)); err != nil {
		t.Fatalf("ws write subscribe: %v", err)
	}
	_, rawSub, err := conn.Read(ctx)
	if err != nil {
		t.Fatalf("ws read subscribed: %v", err)
	}
	var subAck struct {
		Type string `json:"type"`
	}
	if err := json.Unmarshal(rawSub, &subAck); err != nil || subAck.Type != "subscribed" {
		t.Fatalf("expected subscribed ack, got %q (err=%v)", string(rawSub), err)
	}
}

func TestWSAuth_RejectsQueryTokenAndUnauthenticatedFrames(t *testing.T) {
	cases := []struct {
		name      string
		query     string
		firstMsg  string
		wantClose websocket.StatusCode
	}{
		{
			name:      "query token alone does not authenticate subscribe frame",
			query:     "?token=secret-tok",
			firstMsg:  `{"type":"subscribe","symbol":"","tfs":[]}`,
			wantClose: websocket.StatusPolicyViolation,
		},
		{
			name:      "unauthenticated subscribe frame rejected",
			query:     "",
			firstMsg:  `{"type":"subscribe","symbol":"BTC/USDT:USDT","tfs":["5m"]}`,
			wantClose: websocket.StatusPolicyViolation,
		},
		{
			name:      "wrong token in auth frame rejected",
			query:     "",
			firstMsg:  `{"type":"auth","token":"wrong-tok"}`,
			wantClose: websocket.StatusPolicyViolation,
		},
		{
			name:      "malformed JSON first frame rejected",
			query:     "",
			firstMsg:  `{bad-json`,
			wantClose: websocket.StatusPolicyViolation,
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			srv, ts := newWSAuthTestServer(t, "secret-tok", 2*time.Second)
			wsURL := "ws" + strings.TrimPrefix(ts.URL, "http") + "/api/v1/ws" + tc.query

			ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
			defer cancel()

			conn, _, err := websocket.Dial(ctx, wsURL, nil)
			if err != nil {
				t.Fatalf("ws dial: %v", err)
			}
			defer func() { _ = conn.Close(websocket.StatusNormalClosure, "") }()

			if err := conn.Write(ctx, websocket.MessageText, []byte(tc.firstMsg)); err != nil {
				t.Fatalf("ws write: %v", err)
			}
			_, _, err = conn.Read(ctx)
			if err == nil {
				t.Fatalf("expected server to reject unauthenticated socket")
			}
			if status := websocket.CloseStatus(err); status != tc.wantClose {
				t.Fatalf("expected close status %v, got %v (err=%v)", tc.wantClose, status, err)
			}

			srv.wsHub.mu.Lock()
			clientCount := len(srv.wsHub.clients)
			srv.wsHub.mu.Unlock()
			if clientCount != 0 {
				t.Fatalf("expected 0 registered wsHub clients after rejection, got %d", clientCount)
			}
		})
	}
}

func TestWSAuth_TimeoutClosesUnauthenticatedSocket(t *testing.T) {
	srv, ts := newWSAuthTestServer(t, "secret-tok", 150*time.Millisecond)
	wsURL := "ws" + strings.TrimPrefix(ts.URL, "http") + "/api/v1/ws"

	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()

	conn, _, err := websocket.Dial(ctx, wsURL, nil)
	if err != nil {
		t.Fatalf("ws dial: %v", err)
	}
	defer func() { _ = conn.Close(websocket.StatusNormalClosure, "") }()

	start := time.Now()
	_, _, err = conn.Read(ctx)
	if err == nil {
		t.Fatalf("expected unauthenticated socket to be closed after timeout")
	}
	if elapsed := time.Since(start); elapsed > 2*time.Second {
		t.Fatalf("expected quick auth timeout, took %v", elapsed)
	}

	srv.wsHub.mu.Lock()
	clientCount := len(srv.wsHub.clients)
	srv.wsHub.mu.Unlock()
	if clientCount != 0 {
		t.Fatalf("expected 0 registered wsHub clients after timeout, got %d", clientCount)
	}
}
