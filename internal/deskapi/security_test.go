package deskapi_test

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/ArchdevilForge/kairos/internal/cache"
	"github.com/ArchdevilForge/kairos/internal/deskapi"
	"github.com/coder/websocket"
)

func newTestSecurityServer(t *testing.T, token string) (*deskapi.Server, *httptest.Server) {
	t.Helper()
	store, err := cache.Open(filepath.Join(t.TempDir(), "desk-sec.db"))
	if err != nil {
		t.Fatalf("open cache: %v", err)
	}
	t.Cleanup(func() { _ = store.Close() })

	srv := deskapi.NewServer(nil, store, token)
	t.Cleanup(srv.Close)

	ts := httptest.NewServer(srv.Handler())
	t.Cleanup(ts.Close)
	return srv, ts
}

func TestSecurity_EmptyTokenFailsClosed(t *testing.T) {
	_, ts := newTestSecurityServer(t, "")

	for _, path := range []string{"/api/v1/health", "/api/v1/bootstrap", "/api/v1/settings", "/api/v1/ws/ticket"} {
		req, err := http.NewRequest(http.MethodGet, ts.URL+path, nil)
		if err != nil {
			t.Fatalf("new req: %v", err)
		}
		if path == "/api/v1/settings" {
			req.Method = http.MethodPut
		}
		if path == "/api/v1/ws/ticket" {
			req.Method = http.MethodPost
		}
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatalf("do %s: %v", path, err)
		}
		_ = resp.Body.Close()
		if resp.StatusCode != http.StatusUnauthorized {
			t.Fatalf("empty token on %s: got %d, want 401", path, resp.StatusCode)
		}
	}

	// Even with a Bearer header, empty server token must reject.
	req, _ := http.NewRequest(http.MethodGet, ts.URL+"/api/v1/health", nil)
	req.Header.Set("Authorization", "Bearer anything")
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("do health: %v", err)
	}
	_ = resp.Body.Close()
	if resp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("empty server token with bearer header: got %d, want 401", resp.StatusCode)
	}
}

func TestSecurity_HealthAndQueryTokenEnforcement(t *testing.T) {
	const tok = "secret-desk-token-123"
	_, ts := newTestSecurityServer(t, tok)

	// Unauthenticated health must return 401.
	resp, err := http.Get(ts.URL + "/api/v1/health")
	if err != nil {
		t.Fatalf("get health: %v", err)
	}
	_ = resp.Body.Close()
	if resp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("unauthenticated /api/v1/health: got %d, want 401", resp.StatusCode)
	}

	// Query-string ?token= must return 401 on all HTTP routes.
	for _, path := range []string{"/api/v1/health?token=" + tok, "/api/v1/bootstrap?token=" + tok} {
		resp, err := http.Get(ts.URL + path)
		if err != nil {
			t.Fatalf("get %s: %v", path, err)
		}
		_ = resp.Body.Close()
		if resp.StatusCode != http.StatusUnauthorized {
			t.Fatalf("query token on %s: got %d, want 401", path, resp.StatusCode)
		}
	}

	// Even with valid Bearer header, ?token= query param is rejected.
	req, _ := http.NewRequest(http.MethodGet, ts.URL+"/api/v1/health?token="+tok, nil)
	req.Header.Set("Authorization", "Bearer "+tok)
	resp, err = http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("get health with both bearer and query token: %v", err)
	}
	_ = resp.Body.Close()
	if resp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("bearer + query token: got %d, want 401", resp.StatusCode)
	}

	// Valid Bearer header on /api/v1/health succeeds.
	req, _ = http.NewRequest(http.MethodGet, ts.URL+"/api/v1/health", nil)
	req.Header.Set("Authorization", "Bearer "+tok)
	resp, err = http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("get health with bearer: %v", err)
	}
	_ = resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("valid bearer /api/v1/health: got %d, want 200", resp.StatusCode)
	}
}

func TestSecurity_HostValidationPreventsDNSRebinding(t *testing.T) {
	const tok = "secret-desk-token-123"
	srv, ts := newTestSecurityServer(t, tok)
	srv.SetBoundPort(9530)

	h := srv.Handler()
	badHosts := []string{
		"evil.example.com:9530",
		"127.0.0.1.evil.com:9530",
		"192.168.1.50:9530",
		"127.0.0.1:9999",
		"[::1]:9999",
		"localhost:9999",
		"127.0.0.1",
		"",
	}
	for _, host := range badHosts {
		req := httptest.NewRequest(http.MethodGet, "/api/v1/health", nil)
		req.Host = host
		req.Header.Set("Authorization", "Bearer "+tok)
		req.Header.Set("Origin", deskapi.DefaultAppOrigin)
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, req)
		if rec.Code != http.StatusForbidden {
			t.Fatalf("Host %q: got %d, want 403", host, rec.Code)
		}
		if got := rec.Header().Get("Access-Control-Allow-Origin"); got != "" {
			t.Fatalf("Host %q: unexpected Access-Control-Allow-Origin %q", host, got)
		}
	}

	goodHosts := []string{"127.0.0.1:9530", "[::1]:9530", "localhost:9530", "LOCALHOST:9530"}
	for _, host := range goodHosts {
		req := httptest.NewRequest(http.MethodGet, "/api/v1/health", nil)
		req.Host = host
		req.Header.Set("Authorization", "Bearer "+tok)
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, req)
		if rec.Code != http.StatusOK {
			t.Fatalf("Host %q: got %d, want 200", host, rec.Code)
		}
	}

	// Live httptest server also enforces bound port via LocalAddrContextKey.
	_, tsLive := newTestSecurityServer(t, tok)
	req, _ := http.NewRequest(http.MethodGet, tsLive.URL+"/api/v1/health", nil)
	req.Host = "evil.example.com:80"
	req.Header.Set("Authorization", "Bearer "+tok)
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("live bad host: %v", err)
	}
	_ = resp.Body.Close()
	if resp.StatusCode != http.StatusForbidden {
		t.Fatalf("live bad host: got %d, want 403", resp.StatusCode)
	}
	_ = ts
}

func TestSecurity_OriginAllowlistAndCORS(t *testing.T) {
	const tok = "secret-desk-token-123"
	srv, ts := newTestSecurityServer(t, tok)

	if err := srv.SetAllowedOrigins([]string{"http://127.0.0.1:5173", "http://[::1]:5173"}); err != nil {
		t.Fatalf("SetAllowedOrigins valid: %v", err)
	}
	for _, badCfg := range []string{"null", "*", "https://evil.example.com", "http://192.168.1.5:5173", "file://", "http://127.0.0.1:5173/path"} {
		if err := srv.SetAllowedOrigins([]string{badCfg}); err == nil {
			t.Fatalf("SetAllowedOrigins(%q): expected error, got nil", badCfg)
		}
	}

	// Untrusted origins and Origin: null must receive 403 and NO ACAO header on OPTIONS and GET.
	for _, origin := range []string{"https://evil.example.com", "null", "http://127.0.0.1:5174", "file://"} {
		for _, method := range []string{http.MethodOptions, http.MethodGet} {
			req, _ := http.NewRequest(method, ts.URL+"/api/v1/health", nil)
			req.Header.Set("Origin", origin)
			req.Header.Set("Authorization", "Bearer "+tok)
			resp, err := http.DefaultClient.Do(req)
			if err != nil {
				t.Fatalf("%s origin %q: %v", method, origin, err)
			}
			_ = resp.Body.Close()
			if resp.StatusCode != http.StatusForbidden {
				t.Fatalf("%s origin %q: got %d, want 403", method, origin, resp.StatusCode)
			}
			if acao := resp.Header.Get("Access-Control-Allow-Origin"); acao != "" {
				t.Fatalf("%s origin %q: unexpected ACAO %q", method, origin, acao)
			}
		}
	}

	// Allowed origins receive exact ACAO header (never *).
	for _, origin := range []string{deskapi.DefaultAppOrigin, "http://127.0.0.1:5173", "http://[::1]:5173"} {
		req, _ := http.NewRequest(http.MethodOptions, ts.URL+"/api/v1/settings", nil)
		req.Header.Set("Origin", origin)
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatalf("OPTIONS origin %q: %v", origin, err)
		}
		_ = resp.Body.Close()
		if resp.StatusCode != http.StatusNoContent {
			t.Fatalf("OPTIONS origin %q: got %d, want 204", origin, resp.StatusCode)
		}
		if acao := resp.Header.Get("Access-Control-Allow-Origin"); acao != origin {
			t.Fatalf("OPTIONS origin %q: ACAO = %q, want %q", origin, acao, origin)
		}
		if vary := resp.Header.Get("Vary"); vary != "Origin" {
			t.Fatalf("OPTIONS origin %q: Vary = %q, want Origin", origin, vary)
		}
	}
}

func TestSecurity_WebSocketAuthAndOriginEnforcement(t *testing.T) {
	const tok = "secret-desk-token-123"
	srv, ts := newTestSecurityServer(t, tok)
	if err := srv.SetAllowedOrigins([]string{"http://127.0.0.1:5173", "http://[::1]:5173"}); err != nil {
		t.Fatalf("SetAllowedOrigins: %v", err)
	}

	wsBase := "ws" + strings.TrimPrefix(ts.URL, "http") + "/api/v1/ws"
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()

	// 1. ?token= query param fails before upgrade completion.
	if conn, resp, err := websocket.Dial(ctx, wsBase+"?token="+tok, nil); err == nil {
		if resp != nil && resp.Body != nil {
			_ = resp.Body.Close()
		}
		_ = conn.Close(websocket.StatusNormalClosure, "")
		t.Fatal("expected WS dial with ?token= to fail")
	} else {
		if resp != nil && resp.Body != nil {
			_ = resp.Body.Close()
		}
		if resp == nil || resp.StatusCode != http.StatusUnauthorized {
			t.Fatalf("WS ?token= status = %v, want 401 (err=%v)", resp, err)
		}
	}

	// 2. Untrusted Origin and Origin: null fail with 403 before upgrade.
	for _, badOrigin := range []string{"https://evil.example.com", "null"} {
		conn, resp, err := websocket.Dial(ctx, wsBase, &websocket.DialOptions{
			HTTPHeader: http.Header{
				"Authorization": []string{"Bearer " + tok},
				"Origin":        []string{badOrigin},
			},
		})
		if resp != nil && resp.Body != nil {
			_ = resp.Body.Close()
		}
		if err == nil {
			_ = conn.Close(websocket.StatusNormalClosure, "")
			t.Fatalf("expected WS dial from %q to fail", badOrigin)
		}
		if resp == nil || resp.StatusCode != http.StatusForbidden {
			t.Fatalf("WS origin %q: got resp=%v err=%v, want 403", badOrigin, resp, err)
		}
	}

	// 3. Non-browser client with Authorization: Bearer and no Origin succeeds.
	conn, wsResp, err := websocket.Dial(ctx, wsBase, &websocket.DialOptions{
		HTTPHeader: http.Header{"Authorization": []string{"Bearer " + tok}},
	})
	if wsResp != nil && wsResp.Body != nil {
		_ = wsResp.Body.Close()
	}
	if err != nil {
		t.Fatalf("WS dial with Bearer header failed: %v", err)
	}
	_ = conn.Close(websocket.StatusNormalClosure, "")

	// 4. Browser client mints single-use ticket and connects via Sec-WebSocket-Protocol from allowed origins.
	mintTicket := func(origin string) string {
		t.Helper()
		req, _ := http.NewRequest(http.MethodPost, ts.URL+"/api/v1/ws/ticket", nil)
		req.Header.Set("Authorization", "Bearer "+tok)
		req.Header.Set("Origin", origin)
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatalf("mint ticket: %v", err)
		}
		defer func() { _ = resp.Body.Close() }()
		if resp.StatusCode != http.StatusOK {
			t.Fatalf("mint ticket status = %d, want 200", resp.StatusCode)
		}
		var body struct {
			Ticket string `json:"ticket"`
		}
		if err := json.NewDecoder(resp.Body).Decode(&body); err != nil || body.Ticket == "" {
			t.Fatalf("decode ticket: err=%v ticket=%q", err, body.Ticket)
		}
		return body.Ticket
	}

	for _, origin := range []string{deskapi.DefaultAppOrigin, "http://127.0.0.1:5173", "http://[::1]:5173"} {
		ticket := mintTicket(origin)
		wsConn, resp, err := websocket.Dial(ctx, wsBase, &websocket.DialOptions{
			HTTPHeader:   http.Header{"Origin": []string{origin}},
			Subprotocols: []string{"kairos-desk.v1", "kairos-ticket." + ticket},
		})
		if resp != nil && resp.Body != nil {
			_ = resp.Body.Close()
		}
		if err != nil {
			t.Fatalf("WS dial with ticket from %q failed: %v (resp=%v)", origin, err, resp)
		}
		if gotProto := wsConn.Subprotocol(); gotProto != "kairos-desk.v1" {
			t.Fatalf("WS negotiated subprotocol = %q, want kairos-desk.v1", gotProto)
		}
		_ = wsConn.Close(websocket.StatusNormalClosure, "")

		// Reusing the same single-use ticket must fail with 401.
		reuseConn, reuseResp, reuseErr := websocket.Dial(ctx, wsBase, &websocket.DialOptions{
			HTTPHeader:   http.Header{"Origin": []string{origin}},
			Subprotocols: []string{"kairos-desk.v1", "kairos-ticket." + ticket},
		})
		if reuseResp != nil && reuseResp.Body != nil {
			_ = reuseResp.Body.Close()
		}
		if reuseErr == nil {
			_ = reuseConn.Close(websocket.StatusNormalClosure, "")
			t.Fatalf("expected reused ticket from %q to fail", origin)
		}
		if reuseResp == nil || reuseResp.StatusCode != http.StatusUnauthorized {
			t.Fatalf("reused ticket status = %v, want 401", reuseResp)
		}
	}
}
