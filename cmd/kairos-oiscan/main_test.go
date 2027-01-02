package main

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

type roundTripFunc func(*http.Request) (*http.Response, error)

func (f roundTripFunc) RoundTrip(req *http.Request) (*http.Response, error) {
	return f(req)
}

func jsonResponse(status int, body string) *http.Response {
	return &http.Response{
		StatusCode: status,
		Header:     make(http.Header),
		Body:       io.NopCloser(strings.NewReader(body)),
	}
}

func TestMarketRowValidAndHelpers(t *testing.T) {
	t.Parallel()
	if (marketRow{Symbol: "", OpenInterest: 100}).valid() {
		t.Fatal("empty symbol should be invalid")
	}
	if (marketRow{Symbol: "BTC", OpenInterest: 0}).valid() {
		t.Fatal("zero OI should be invalid")
	}
	if !(marketRow{Symbol: "BTC", OpenInterest: 1e6}).valid() {
		t.Fatal("expected valid marketRow")
	}

	if got := directionOf(1.2); got != "up" {
		t.Fatalf("directionOf(1.2) = %q, want up", got)
	}
	if got := directionOf(-1.2); got != "down" {
		t.Fatalf("directionOf(-1.2) = %q, want down", got)
	}
	if got := directionOf(0.1); got != "neutral" {
		t.Fatalf("directionOf(0.1) = %q, want neutral", got)
	}

	if abs(-3.5) != 3.5 || abs(2.5) != 2.5 {
		t.Fatal("abs failed")
	}

	rows := []marketRow{
		{Symbol: "A", H1OIChangePercent: 5},
		{Symbol: "B", H1OIChangePercent: -20},
		{Symbol: "C", H1OIChangePercent: 12},
	}
	sortRowsByH1OI(rows)
	if rows[0].Symbol != "B" || rows[1].Symbol != "C" || rows[2].Symbol != "A" {
		t.Fatalf("unexpected sort order: %+v", rows)
	}
}

func TestWriteEvents(t *testing.T) {
	t.Parallel()
	dir := t.TempDir()

	n, err := writeEvents(dir, nil)
	if err != nil || n != 0 {
		t.Fatalf("writeEvents empty: n=%d err=%v", n, err)
	}

	evs := []event{
		{Ts: "2026-01-01T00:00:00Z", EventType: "oi_surge", Symbol: "BTCUSDT", Title: "surge"},
		{Ts: "2026-01-01T00:00:00Z", EventType: "launch_confirmed", Symbol: "BTCUSDT", Title: "launch"},
	}
	n, err = writeEvents(dir, evs)
	if err != nil || n != 2 {
		t.Fatalf("writeEvents: n=%d err=%v", n, err)
	}

	path := filepath.Join(dir, time.Now().UTC().Format("2006-01-02")+".jsonl")
	raw, err := os.ReadFile(path) //nolint:gosec // G304: test temp file path
	if err != nil {
		t.Fatalf("read written jsonl: %v", err)
	}
	lines := strings.Split(strings.TrimSpace(string(raw)), "\n")
	if len(lines) != 2 {
		t.Fatalf("expected 2 lines, got %d", len(lines))
	}
	var decoded event
	if err := json.Unmarshal([]byte(lines[0]), &decoded); err != nil || decoded.Symbol != "BTCUSDT" {
		t.Fatalf("decoded line 0: %+v err=%v", decoded, err)
	}
}

func TestFapiClientConfirmSymbol(t *testing.T) {
	t.Parallel()

	cli := &fapiClient{
		hc: &http.Client{
			Transport: roundTripFunc(func(r *http.Request) (*http.Response, error) {
				switch r.URL.Path {
				case "/fapi/v1/klines":
					return jsonResponse(http.StatusOK, `[[1,"100","105","99","102"],[2,"102","110","101","108"]]`), nil
				case "/futures/data/openInterestHist":
					return jsonResponse(http.StatusOK, `[
						{"sumOpenInterest":"100","sumOpenInterestValue":"10000"},
						{"sumOpenInterest":"100","sumOpenInterestValue":"10000"},
						{"sumOpenInterest":"100","sumOpenInterestValue":"10000"},
						{"sumOpenInterest":"100","sumOpenInterestValue":"10000"},
						{"sumOpenInterest":"100","sumOpenInterestValue":"10000"},
						{"sumOpenInterest":"100","sumOpenInterestValue":"10000"},
						{"sumOpenInterest":"120","sumOpenInterestValue":"12000"},
						{"sumOpenInterest":"120","sumOpenInterestValue":"12000"},
						{"sumOpenInterest":"120","sumOpenInterestValue":"12000"},
						{"sumOpenInterest":"120","sumOpenInterestValue":"12000"},
						{"sumOpenInterest":"120","sumOpenInterestValue":"12000"},
						{"sumOpenInterest":"120","sumOpenInterestValue":"12500"}
					]`), nil
				case "/futures/data/topLongShortPositionRatio":
					return jsonResponse(http.StatusOK, `[{"longAccount":"0.62"}]`), nil
				case "/fapi/v1/premiumIndex":
					return jsonResponse(http.StatusOK, `{"lastFundingRate":"0.0002"}`), nil
				default:
					return jsonResponse(http.StatusNotFound, "not found"), nil
				}
			}),
		},
	}

	bc, err := cli.confirmSymbol(context.Background(), config{}, "BTCUSDT")
	if err != nil {
		t.Fatalf("confirmSymbol: %v", err)
	}
	if bc.Quadrant != "new_long" {
		t.Fatalf("quadrant = %q, want new_long", bc.Quadrant)
	}
	if bc.PriceH1Pct < 7.9 || bc.PriceH1Pct > 8.1 {
		t.Fatalf("PriceH1Pct = %.2f, want ~8.0", bc.PriceH1Pct)
	}
	if bc.OI5mTrendPct < 19.9 || bc.OI5mTrendPct > 20.1 {
		t.Fatalf("OI5mTrendPct = %.2f, want ~20.0", bc.OI5mTrendPct)
	}
	if bc.TopLongPct < 61.9 || bc.TopLongPct > 62.1 {
		t.Fatalf("TopLongPct = %.2f, want ~62.0", bc.TopLongPct)
	}
	if bc.OIUsd != 12500 {
		t.Fatalf("OIUsd = %.2f, want 12500", bc.OIUsd)
	}
}

func TestFapiClientConfirmSymbol_Errors(t *testing.T) {
	t.Parallel()

	// HTTP 500 on klines.
	errCli := &fapiClient{
		hc: &http.Client{
			Transport: roundTripFunc(func(_ *http.Request) (*http.Response, error) {
				return jsonResponse(http.StatusInternalServerError, "boom"), nil
			}),
		},
	}
	if _, err := errCli.confirmSymbol(context.Background(), config{}, "BTCUSDT"); err == nil {
		t.Fatal("expected error on HTTP 500")
	}

	// Short OI history returns parse error.
	shortOICli := &fapiClient{
		hc: &http.Client{
			Transport: roundTripFunc(func(r *http.Request) (*http.Response, error) {
				if r.URL.Path == "/fapi/v1/klines" {
					return jsonResponse(http.StatusOK, `[[1,"100","105","99","102"],[2,"102","110","101","108"]]`), nil
				}
				return jsonResponse(http.StatusOK, `[{"sumOpenInterest":"100"}]`), nil
			}),
		},
	}
	if _, err := shortOICli.confirmSymbol(context.Background(), config{}, "BTCUSDT"); err == nil {
		t.Fatal("expected error on short OI history")
	}
}
