package exchange

import (
	_ "embed"
	"encoding/json"
	"strings"
	"sync"
)

//go:embed bundled_traders.json
var bundledTradersJSON []byte

type bundledTradersSnapshot struct {
	FetchedAt int64                          `json:"fetched_at"`
	Traders   []TraderProfile                `json:"traders"`
	Records   map[string]TraderRecordsResult `json:"records"`
}

var (
	bundledTradersOnce sync.Once
	bundledTradersData bundledTradersSnapshot
	bundledRecordsFold map[string]TraderRecordsResult
)

func loadBundledTraders() *bundledTradersSnapshot {
	bundledTradersOnce.Do(func() {
		if len(bundledTradersJSON) == 0 {
			return
		}
		var snap bundledTradersSnapshot
		if err := json.Unmarshal(bundledTradersJSON, &snap); err != nil {
			return
		}
		bundledTradersData = snap
		bundledRecordsFold = make(map[string]TraderRecordsResult, len(snap.Records))
		for k, v := range snap.Records {
			bundledRecordsFold[strings.ToLower(k)] = v
		}
	})
	return &bundledTradersData
}

// BundledTraderList returns a copied TraderListResult from the embedded real public snapshot.
func BundledTraderList(source string) TraderListResult {
	snap := loadBundledTraders()
	normSrc := normalizeTraderSource(source)
	if normSrc == "" {
		normSrc = "all"
	}
	out := make([]TraderProfile, 0, len(snap.Traders))
	for _, t := range snap.Traders {
		if normSrc != "all" && t.Source != normSrc {
			continue
		}
		out = append(out, t)
	}
	return TraderListResult{
		Traders:   out,
		Total:     len(out),
		Source:    normSrc,
		FetchedAt: snap.FetchedAt,
		Cached:    true,
		Stale:     true,
	}
}

// BundledTraderRecords returns a deep-copied TraderRecordsResult from the embedded snapshot if present.
func BundledTraderRecords(traderID string) (TraderRecordsResult, bool) {
	snap := loadBundledTraders()
	if snap == nil || len(snap.Records) == 0 {
		return TraderRecordsResult{}, false
	}
	rec, ok := snap.Records[traderID]
	if !ok && bundledRecordsFold != nil {
		rec, ok = bundledRecordsFold[strings.ToLower(traderID)]
	}
	if !ok {
		return TraderRecordsResult{}, false
	}
	cp := rec
	cp.Deliveries = append([]TraderDelivery(nil), rec.Deliveries...)
	cp.Positions = append([]TraderLivePosition(nil), rec.Positions...)
	cp.Cached = true
	cp.Stale = true
	return cp, true
}
