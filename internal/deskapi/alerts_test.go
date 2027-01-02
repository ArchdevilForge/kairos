package deskapi

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/ArchdevilForge/kairos/internal/cache"
	"github.com/ArchdevilForge/kairos/internal/types"
	"github.com/coder/websocket"
)

func TestDrawingsExtendedFieldsAndRRKindsAPI(t *testing.T) {
	st, err := cache.Open(filepath.Join(t.TempDir(), "desk_drawings.db"))
	if err != nil {
		t.Fatalf("cache.Open: %v", err)
	}
	defer func() { _ = st.Close() }()

	srv := NewServer(nil, st, "tok")
	defer srv.Close()
	handler := srv.Handler()

	// Create short_rr drawing with style and locked=false
	createBody := `{"symbol":"BTC/USDT:USDT","kind":"short_rr","points":[{"time":1700000000,"price":70000},{"time":1700003600,"price":71000},{"time":1700003600,"price":68000}],"label":"Sweep Short","style":{"color":"bear","line_width":2,"line_style":"dashed"}}`
	req := httptest.NewRequest(http.MethodPost, "http://127.0.0.1/api/v1/drawings", strings.NewReader(createBody))
	req.Header.Set("Authorization", "Bearer tok")
	req.Header.Set("Content-Type", "application/json")
	rec := httptest.NewRecorder()
	handler.ServeHTTP(rec, req)
	if rec.Code != http.StatusCreated {
		t.Fatalf("POST /api/v1/drawings status=%d body=%s", rec.Code, rec.Body.String())
	}
	var created cache.ChartDrawing
	if err := json.Unmarshal(rec.Body.Bytes(), &created); err != nil {
		t.Fatalf("decode created drawing: %v", err)
	}
	if created.Kind != "short_rr" || created.Style == nil || created.Style.Color != "bear" {
		t.Fatalf("unexpected created drawing: %+v", created)
	}

	// Update hidden + locked without resending points
	updateBody := `{"hidden":true,"locked":true}`
	req = httptest.NewRequest(http.MethodPut, "http://127.0.0.1/api/v1/drawings/"+strconv.FormatInt(created.ID, 10), strings.NewReader(updateBody))
	req.Header.Set("Authorization", "Bearer tok")
	req.Header.Set("Content-Type", "application/json")
	rec = httptest.NewRecorder()
	handler.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("PUT /api/v1/drawings/%d status=%d body=%s", created.ID, rec.Code, rec.Body.String())
	}
	var updated cache.ChartDrawing
	if err := json.Unmarshal(rec.Body.Bytes(), &updated); err != nil {
		t.Fatalf("decode updated drawing: %v", err)
	}
	if !updated.Hidden || !updated.Locked || len(updated.Points) != 3 || updated.Label != "Sweep Short" {
		t.Fatalf("unexpected updated drawing: %+v", updated)
	}
}

func TestPriceAlertsAPIAndInMemoryTickerTriggerWS(t *testing.T) {
	st, err := cache.Open(filepath.Join(t.TempDir(), "desk_alerts.db"))
	if err != nil {
		t.Fatalf("cache.Open: %v", err)
	}
	defer func() { _ = st.Close() }()

	srv := NewServer(nil, st, "tok")
	defer srv.Close()
	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()

	doJSON := func(method, path string, payload any) *http.Response {
		t.Helper()
		var body bytes.Buffer
		if payload != nil {
			_ = json.NewEncoder(&body).Encode(payload)
		}
		req, err := http.NewRequest(method, ts.URL+path, &body)
		if err != nil {
			t.Fatalf("new req: %v", err)
		}
		req.Header.Set("Authorization", "Bearer tok")
		req.Header.Set("Content-Type", "application/json")
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatalf("do %s %s: %v", method, path, err)
		}
		return resp
	}

	// 1. Create a one-shot cross_above alert and a cooldown cross_below alert
	resp := doJSON(http.MethodPost, "/api/v1/alerts", CreatePriceAlertRequest{
		Symbol:      "BTC/USDT:USDT",
		Condition:   "cross_above",
		TargetPrice: 70000,
		Mode:        "one_shot",
		Note:        "Break 70k",
	})
	if resp.StatusCode != http.StatusCreated {
		t.Fatalf("create one_shot alert status=%d", resp.StatusCode)
	}
	var oneShot cache.PriceAlert
	_ = json.NewDecoder(resp.Body).Decode(&oneShot)
	_ = resp.Body.Close()

	resp = doJSON(http.MethodPost, "/api/v1/alerts", CreatePriceAlertRequest{
		Symbol:      "BTC/USDT:USDT",
		Condition:   "cross_below",
		TargetPrice: 68000,
		Mode:        "cooldown",
		CooldownSec: 60,
		Note:        "Drop 68k",
	})
	if resp.StatusCode != http.StatusCreated {
		t.Fatalf("create cooldown alert status=%d", resp.StatusCode)
	}
	var cdAlert cache.PriceAlert
	_ = json.NewDecoder(resp.Body).Decode(&cdAlert)
	_ = resp.Body.Close()

	// 2. Connect WS client to verify real-time push
	wsURL := "ws" + strings.TrimPrefix(ts.URL, "http") + "/api/v1/ws"
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	conn, _, err := websocket.Dial(ctx, wsURL, &websocket.DialOptions{
		HTTPHeader: http.Header{"Authorization": []string{"Bearer tok"}},
	})
	if err != nil {
		t.Fatalf("ws dial: %v", err)
	}
	defer func() { _ = conn.Close(websocket.StatusNormalClosure, "") }()

	// 3. Emit ticks via Observer().OnTicker: 69500 -> 70100 (should trigger one_shot)
	obs := srv.Observer()
	p1 := 69500.0
	obs.OnTicker("bybit", types.Ticker{Symbol: "BTC/USDT:USDT", LastPrice: &p1})
	p2 := 70100.0
	obs.OnTicker("bybit", types.Ticker{Symbol: "BTC/USDT:USDT", LastPrice: &p2})

	// Read WS message for price_alert_triggered
	var gotAlert *PriceAlertTriggeredEvent
	for i := 0; i < 5; i++ {
		_, data, err := conn.Read(ctx)
		if err != nil {
			t.Fatalf("ws read: %v", err)
		}
		var env struct {
			Type  string                    `json:"type"`
			Alert *PriceAlertTriggeredEvent `json:"alert"`
		}
		if err := json.Unmarshal(data, &env); err == nil && env.Type == "price_alert_triggered" && env.Alert != nil {
			gotAlert = env.Alert
			break
		}
	}
	if gotAlert == nil {
		t.Fatalf("did not receive price_alert_triggered over /api/v1/ws")
	}
	if gotAlert.AlertID != oneShot.ID || gotAlert.Active || gotAlert.TriggerPrice != 70100 {
		t.Fatalf("unexpected ws alert payload: %+v", gotAlert)
	}

	// 4. Verify cooldown mode triggers once within cooldown window and again after cooldown elapses
	evts1, _ := srv.alertEngine.evaluateTick("BTC/USDT:USDT", 67900, 1000)
	if len(evts1) != 1 || evts1[0].AlertID != cdAlert.ID || !evts1[0].Active {
		t.Fatalf("expected cooldown alert to fire once and remain active, got %+v", evts1)
	}
	// Bounce back above 68000 and cross below again within 60s -> suppressed
	_, _ = srv.alertEngine.evaluateTick("BTC/USDT:USDT", 68500, 1010)
	evts2, _ := srv.alertEngine.evaluateTick("BTC/USDT:USDT", 67800, 1020)
	if len(evts2) != 0 {
		t.Fatalf("expected cooldown suppression within 60s, got %+v", evts2)
	}
	// Bounce back above 68000 and cross below after 60s -> fires again
	_, _ = srv.alertEngine.evaluateTick("BTC/USDT:USDT", 68500, 1065)
	evts3, _ := srv.alertEngine.evaluateTick("BTC/USDT:USDT", 67700, 1070)
	if len(evts3) != 1 || evts3[0].TriggerCount != 2 {
		t.Fatalf("expected cooldown alert to fire again after cooldown, got %+v", evts3)
	}

	// 5. Pause and delete via HTTP API
	activeFalse := false
	resp = doJSON(http.MethodPut, "/api/v1/alerts/"+strconv.FormatInt(cdAlert.ID, 10), UpdatePriceAlertRequest{
		Active: &activeFalse,
	})
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("PUT pause alert status=%d", resp.StatusCode)
	}
	_ = resp.Body.Close()

	resp = doJSON(http.MethodDelete, "/api/v1/alerts/"+strconv.FormatInt(cdAlert.ID, 10), nil)
	if resp.StatusCode != http.StatusNoContent {
		t.Fatalf("DELETE alert status=%d", resp.StatusCode)
	}
	_ = resp.Body.Close()
}
