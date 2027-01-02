package exchange

import (
	"math"
	"testing"
)

func TestNormalizeOKXPositionSide(t *testing.T) {
	t.Parallel()
	cases := []struct {
		name       string
		rawPosSide string
		signedPos  float64
		want       string
	}{
		{name: "hedge short", rawPosSide: "short", signedPos: 10, want: "SHORT"},
		{name: "hedge long", rawPosSide: "long", signedPos: 10, want: "LONG"},
		{name: "hedge short mixed case and space", rawPosSide: " SHORT ", signedPos: 5, want: "SHORT"},
		{name: "hedge long mixed case and space", rawPosSide: " Long ", signedPos: -5, want: "LONG"},
		{name: "net mode negative pos", rawPosSide: "net", signedPos: -3.5, want: "SHORT"},
		{name: "net mode positive pos", rawPosSide: "net", signedPos: 3.5, want: "LONG"},
		{name: "empty posSide negative pos", rawPosSide: "", signedPos: -1, want: "SHORT"},
		{name: "empty posSide positive pos", rawPosSide: "", signedPos: 1, want: "LONG"},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			got := normalizeOKXPositionSide(tc.rawPosSide, tc.signedPos)
			if got != tc.want {
				t.Fatalf("normalizeOKXPositionSide(%q, %v) = %q, want %q", tc.rawPosSide, tc.signedPos, got, tc.want)
			}
		})
	}
}

func TestBuildOKXOpenPositions(t *testing.T) {
	t.Parallel()
	ctVals := map[string]float64{
		"BTC-USDT-SWAP": 0.01,
		"ETH-USDT-SWAP": 0.1,
	}
	const nowSec = 1700000000

	rows := []okxPositionRow{
		{
			// Hedge-mode short: OKX reports positive pos with posSide="short".
			InstID:      "BTC-USDT-SWAP",
			PosSide:     "short",
			Pos:         "25",
			MgnMode:     "isolated",
			Lever:       "5",
			AvgPx:       "60000",
			MarkPx:      "59000",
			UPL:         "250",
			LiqPx:       "71000",
			Margin:      "3000",
			BePx:        "59950",
			RealizedPnl: "-10",
			UTime:       "1700000123000",
		},
		{
			// Hedge-mode long: positive pos with posSide="long".
			InstID:  "BTC-USDT-SWAP",
			PosSide: "long",
			Pos:     "10",
			MgnMode: "cross",
			Lever:   "3",
			AvgPx:   "58000",
			MarkPx:  "59000",
			UPL:     "100",
			IMR:     "1933.33",
			UTime:   "1700000200",
		},
		{
			// Net-mode short: negative pos with posSide="net" and missing MarkPx (falls back to AvgPx).
			InstID:  "ETH-USDT-SWAP",
			PosSide: "net",
			Pos:     "-15",
			MgnMode: "cross",
			Lever:   "4",
			AvgPx:   "3000",
			MarkPx:  "",
			UPL:     "-45",
		},
		{
			// Zero/dust position should be skipped.
			InstID:  "ETH-USDT-SWAP",
			PosSide: "short",
			Pos:     "0",
		},
		{
			// Non-USDT-SWAP instrument should be skipped.
			InstID:  "BTC-USD-SWAP",
			PosSide: "short",
			Pos:     "5",
		},
	}

	got := buildOKXOpenPositions(rows, ctVals, nowSec)
	if len(got) != 3 {
		t.Fatalf("len(buildOKXOpenPositions) = %d, want 3", len(got))
	}

	// 1. Hedge-mode short
	hedgeShort := got[0]
	if hedgeShort.Exchange != "okx" || hedgeShort.Symbol != "BTC/USDT:USDT" {
		t.Fatalf("hedgeShort exchange/symbol = %q/%q, want okx/BTC/USDT:USDT", hedgeShort.Exchange, hedgeShort.Symbol)
	}
	if hedgeShort.PositionSide != "SHORT" {
		t.Fatalf("hedgeShort.PositionSide = %q, want SHORT", hedgeShort.PositionSide)
	}
	if math.Abs(hedgeShort.Qty-(-0.25)) > 1e-12 {
		t.Fatalf("hedgeShort.Qty = %v, want -0.25", hedgeShort.Qty)
	}
	if math.Abs(hedgeShort.PositionValue-14750) > 1e-9 {
		t.Fatalf("hedgeShort.PositionValue = %v, want 14750 (positive)", hedgeShort.PositionValue)
	}
	if hedgeShort.UpdatedAt != 1700000123 {
		t.Fatalf("hedgeShort.UpdatedAt = %d, want 1700000123", hedgeShort.UpdatedAt)
	}

	// 2. Hedge-mode long
	hedgeLong := got[1]
	if hedgeLong.PositionSide != "LONG" {
		t.Fatalf("hedgeLong.PositionSide = %q, want LONG", hedgeLong.PositionSide)
	}
	if math.Abs(hedgeLong.Qty-0.10) > 1e-12 {
		t.Fatalf("hedgeLong.Qty = %v, want 0.10", hedgeLong.Qty)
	}
	if math.Abs(hedgeLong.PositionValue-5900) > 1e-9 {
		t.Fatalf("hedgeLong.PositionValue = %v, want 5900", hedgeLong.PositionValue)
	}
	if math.Abs(hedgeLong.IsolatedWallet-1933.33) > 1e-9 {
		t.Fatalf("hedgeLong.IsolatedWallet = %v, want 1933.33 (IMR fallback)", hedgeLong.IsolatedWallet)
	}

	// 3. Net-mode negative pos
	netShort := got[2]
	if netShort.Symbol != "ETH/USDT:USDT" {
		t.Fatalf("netShort.Symbol = %q, want ETH/USDT:USDT", netShort.Symbol)
	}
	if netShort.PositionSide != "SHORT" {
		t.Fatalf("netShort.PositionSide = %q, want SHORT", netShort.PositionSide)
	}
	if math.Abs(netShort.Qty-(-1.5)) > 1e-12 {
		t.Fatalf("netShort.Qty = %v, want -1.5", netShort.Qty)
	}
	if math.Abs(netShort.PositionValue-4500) > 1e-9 {
		t.Fatalf("netShort.PositionValue = %v, want 4500 (positive)", netShort.PositionValue)
	}
	if netShort.MarkPrice != 3000 {
		t.Fatalf("netShort.MarkPrice = %v, want 3000 (AvgPx fallback)", netShort.MarkPrice)
	}
	if netShort.UpdatedAt != nowSec {
		t.Fatalf("netShort.UpdatedAt = %d, want %d", netShort.UpdatedAt, nowSec)
	}
}
