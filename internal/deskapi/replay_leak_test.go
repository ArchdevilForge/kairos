package deskapi_test

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"reflect"
	"testing"

	"github.com/ArchdevilForge/kairos/internal/cache"
	"github.com/ArchdevilForge/kairos/internal/deskapi"
	"github.com/ArchdevilForge/kairos/internal/types"
)

// TestReplayStateZeroLookaheadSentinel verifies invariant I:
// at cursor_ts = c, mutating every bar with open + period > c to ±1e9 MUST produce
// byte-identical /api/v1/replay/state responses across boundary points.
func TestReplayStateZeroLookaheadSentinel(t *testing.T) {
	ctx := context.Background()
	const (
		sym       = "BTC/USDT:USDT"
		source    = "bybit"
		baseOpen  = int64(1700006400) // aligned to 4h (1700006400 % 14400 == 0)
		totalMins = 600               // 10 hours of 1m bars
	)

	makeStore := func(t *testing.T, tamperAfter int64) *cache.Store {
		t.Helper()
		store, err := cache.Open(filepath.Join(t.TempDir(), "replay-sentinel.db"))
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { _ = store.Close() })

		var bars1m []types.Candle
		for i := 0; i < totalMins; i++ {
			ts := baseOpen + int64(i)*60
			px := 30000.0 + float64(i)*2.0
			c := types.Candle{
				Timestamp: ts,
				Open:      px,
				High:      px + 5.0,
				Low:       px - 4.0,
				Close:     px + 1.5,
				Volume:    100 + float64(i),
				QuoteVol:  (100 + float64(i)) * px,
			}
			if tamperAfter > 0 && ts+60 > tamperAfter {
				c.Open = 1e9
				c.High = 2e9
				c.Low = -1e9
				c.Close = 1.5e9
				c.Volume = 9e9
			}
			bars1m = append(bars1m, c)
		}
		if err := store.UpsertKlines(ctx, sym, "1m", source, bars1m); err != nil {
			t.Fatal(err)
		}

		for _, tfSpec := range []struct {
			tf  string
			sec int64
		}{
			{"5m", 300},
			{"15m", 900},
			{"1h", 3600},
			{"4h", 14400},
		} {
			step := int(tfSpec.sec / 60)
			var htf []types.Candle
			for i := 0; i+step <= len(bars1m); i += step {
				openTS := bars1m[i].Timestamp
				c := types.Candle{
					Timestamp: openTS,
					Open:      bars1m[i].Open,
					High:      bars1m[i].High,
					Low:       bars1m[i].Low,
					Close:     bars1m[i+step-1].Close,
				}
				for j := i; j < i+step; j++ {
					if bars1m[j].High > c.High {
						c.High = bars1m[j].High
					}
					if bars1m[j].Low < c.Low {
						c.Low = bars1m[j].Low
					}
					c.Volume += bars1m[j].Volume
					c.QuoteVol += bars1m[j].QuoteVol
				}
				if tamperAfter > 0 && openTS+tfSpec.sec > tamperAfter {
					c.Open = 1e9
					c.High = 2e9
					c.Low = -1e9
					c.Close = 1.5e9
					c.Volume = 9e9
				}
				htf = append(htf, c)
			}
			if err := store.UpsertKlines(ctx, sym, tfSpec.tf, source, htf); err != nil {
				t.Fatal(err)
			}
		}
		return store
	}

	bucketOpen := baseOpen + 14400 // second 4h bucket
	cursors := []int64{
		bucketOpen - 1,
		bucketOpen,       // exact 4h/1h/15m/5m/1m boundary: must NOT include future 1m bar!
		bucketOpen + 60,  // 1 closed 1m bar in new bucket
		bucketOpen + 300, // exact 5m boundary inside 4h bucket
		bucketOpen + 14400 - 60,
	}

	for _, c := range cursors {
		cleanStore := makeStore(t, 0)
		tamperedStore := makeStore(t, c)

		srvClean := deskapi.NewServer(nil, cleanStore, "tok")
		srvTampered := deskapi.NewServer(nil, tamperedStore, "tok")
		tsClean := httptest.NewServer(srvClean.Handler())
		tsTampered := httptest.NewServer(srvTampered.Handler())

		urlPath := fmt.Sprintf("/api/v1/replay/state?symbol=%s&cursor_ts=%d&tfs=4h,1h,15m,5m,1m&limit=200", sym, c)
		fetch := func(baseURL string) ([]byte, deskapi.ReplayStateResponse) {
			req, _ := http.NewRequest(http.MethodGet, baseURL+urlPath, nil)
			req.Header.Set("Authorization", "Bearer tok")
			resp, err := http.DefaultClient.Do(req)
			if err != nil {
				t.Fatal(err)
			}
			defer func() { _ = resp.Body.Close() }()
			raw, _ := io.ReadAll(resp.Body)
			if resp.StatusCode != http.StatusOK {
				t.Fatalf("status=%d body=%s", resp.StatusCode, string(raw))
			}
			var decoded deskapi.ReplayStateResponse
			if err := json.Unmarshal(raw, &decoded); err != nil {
				t.Fatal(err)
			}
			return raw, decoded
		}

		rawClean, decClean := fetch(tsClean.URL)
		rawTampered, _ := fetch(tsTampered.URL)

		tsClean.Close()
		tsTampered.Close()
		srvClean.Close()
		srvTampered.Close()

		if !bytes.Equal(rawClean, rawTampered) {
			t.Fatalf("lookahead leak at cursor=%d:\nclean:    %s\ntampered: %s", c, string(rawClean), string(rawTampered))
		}

		// Verify P1: at exact bucket boundary, no phantom bar with Time == bucketOpen may appear.
		if c == bucketOpen {
			for _, tf := range []string{"4h", "1h", "15m", "5m", "1m"} {
				bars := decClean.BarsByTF[tf]
				if len(bars) > 0 && bars[len(bars)-1].Time >= bucketOpen {
					t.Fatalf("phantom boundary bar leaked on tf=%s at cursor=%d: last.Time=%d", tf, c, bars[len(bars)-1].Time)
				}
			}
		}
	}
}

// TestReplayStatePrefixMonotonicityAndLeftGap checks that closed bars form an exact prefix
// as cursor advances and that missing bucket-head 1m bars never synthesize a corrupted forming bar.
func TestReplayStatePrefixMonotonicityAndLeftGap(t *testing.T) {
	ctx := context.Background()
	store, err := cache.Open(filepath.Join(t.TempDir(), "replay-prefix.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = store.Close() }()

	const (
		sym      = "ETH/USDT:USDT"
		source   = "bybit"
		baseOpen = int64(1700006400)
	)
	var bars1m []types.Candle
	for i := 0; i < 45; i++ {
		ts := baseOpen + int64(i)*60
		// Deliberately drop the opening minute of the 3rd 15m bucket (i == 30) to test left-gap safety.
		if i == 30 {
			continue
		}
		bars1m = append(bars1m, types.Candle{
			Timestamp: ts,
			Open:      2000 + float64(i),
			High:      2002 + float64(i),
			Low:       1999 + float64(i),
			Close:     2001 + float64(i),
			Volume:    50,
		})
	}
	if err := store.UpsertKlines(ctx, sym, "1m", source, bars1m); err != nil {
		t.Fatal(err)
	}

	srv := deskapi.NewServer(nil, store, "tok")
	defer srv.Close()
	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()

	get := func(cursor int64) deskapi.ReplayStateResponse {
		req, _ := http.NewRequest(http.MethodGet, fmt.Sprintf("%s/api/v1/replay/state?symbol=%s&cursor_ts=%d&tfs=15m,5m&limit=100", ts.URL, sym, cursor), nil)
		req.Header.Set("Authorization", "Bearer tok")
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		defer func() { _ = resp.Body.Close() }()
		var out deskapi.ReplayStateResponse
		if err := json.NewDecoder(resp.Body).Decode(&out); err != nil {
			t.Fatal(err)
		}
		return out
	}

	r1 := get(baseOpen + 1800) // 2 full 15m buckets closed
	r2 := get(baseOpen + 2100) // 5 minutes into 3rd 15m bucket (which has a left gap at minute 30!)
	if len(r1.BarsByTF["15m"]) != 2 {
		t.Fatalf("expected 2 closed 15m bars, got %d", len(r1.BarsByTF["15m"]))
	}
	// Left-gap 3rd 15m bucket must NOT emit a corrupted forming bar.
	if len(r2.BarsByTF["15m"]) != 2 {
		t.Fatalf("expected left-gap forming 15m bar to be dropped, got %d bars", len(r2.BarsByTF["15m"]))
	}
	if !reflect.DeepEqual(r1.BarsByTF["15m"], r2.BarsByTF["15m"][:len(r1.BarsByTF["15m"])]) {
		t.Fatalf("prefix monotonicity violated between c1 and c2")
	}
}
