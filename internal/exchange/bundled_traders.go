package exchange

import (
	"bytes"
	"compress/gzip"
	_ "embed"
	"encoding/json"
	"strings"
	"sync"
)

//go:embed bundled_traders.json
var bundledTradersJSON []byte

//go:embed bundled_bitlanglang_okx.json.gz
var bundledBitlanglangOKXGZ []byte

type bundledTradersSnapshot struct {
	FetchedAt int64                          `json:"fetched_at"`
	Traders   []TraderProfile                `json:"traders"`
	Records   map[string]TraderRecordsResult `json:"records"`
}

type bundledStaticSnapshot struct {
	Profile TraderProfile       `json:"profile"`
	Records TraderRecordsResult `json:"records"`
}

var (
	bundledTradersOnce sync.Once
	bundledTradersData bundledTradersSnapshot
	bundledRecordsFold map[string]TraderRecordsResult

	bundledStaticOnce     sync.Once
	bundledStaticProfiles []TraderProfile
	bundledStaticByKey    map[string]TraderRecordsResult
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

func loadBundledStaticSnapshots() {
	bundledStaticOnce.Do(func() {
		bundledStaticByKey = make(map[string]TraderRecordsResult)
		for _, gz := range [][]byte{bundledBitlanglangOKXGZ} {
			if len(gz) == 0 {
				continue
			}
			gr, err := gzip.NewReader(bytes.NewReader(gz))
			if err != nil {
				continue
			}
			var item bundledStaticSnapshot
			decErr := json.NewDecoder(gr).Decode(&item)
			_ = gr.Close()
			if decErr != nil || item.Profile.ID == "" {
				continue
			}
			item.Profile.Snapshot = true
			if item.Profile.DeliveryCount == 0 {
				item.Profile.DeliveryCount = len(item.Records.Deliveries)
			}
			item.Records.Cached = true
			item.Records.Stale = false
			bundledStaticProfiles = append(bundledStaticProfiles, item.Profile)
			bundledStaticByKey[strings.ToLower(item.Profile.ID)] = item.Records
			if item.Profile.ExternalID != "" {
				bundledStaticByKey[strings.ToLower(item.Profile.ExternalID)] = item.Records
			}
		}
	})
}

// BundledStaticTraderProfiles returns copies of embedded immutable historical snapshot profiles
// matching the requested source ("all", "snapshot", or the snapshot's original venue such as "okx").
// Imported-only queries never receive bundled static snapshots.
func BundledStaticTraderProfiles(source string) []TraderProfile {
	loadBundledStaticSnapshots()
	norm := strings.ToLower(strings.TrimSpace(source))
	if norm == "" {
		norm = "all"
	}
	if norm == "imported" {
		return nil
	}
	out := make([]TraderProfile, 0, len(bundledStaticProfiles))
	for _, p := range bundledStaticProfiles {
		if norm == "all" || norm == p.Source || (p.Venue != "" && norm == strings.ToLower(p.Venue)) {
			out = append(out, p)
		}
	}
	return out
}

// IsBundledStaticTrader reports whether idOrExternalID refers to an embedded immutable historical snapshot.
func IsBundledStaticTrader(idOrExternalID string) bool {
	loadBundledStaticSnapshots()
	key := strings.ToLower(strings.TrimSpace(idOrExternalID))
	if key == "" {
		return false
	}
	if _, ok := bundledStaticByKey[key]; ok {
		return true
	}
	if strings.HasPrefix(key, "snapshot:") {
		_, ok := bundledStaticByKey[strings.TrimPrefix(key, "snapshot:")]
		return ok
	}
	return false
}

// BundledStaticTraderRecords returns a deep-copied TraderRecordsResult for an immutable embedded snapshot.
func BundledStaticTraderRecords(idOrExternalID string) (TraderRecordsResult, bool) {
	loadBundledStaticSnapshots()
	key := strings.ToLower(strings.TrimSpace(idOrExternalID))
	if key == "" {
		return TraderRecordsResult{}, false
	}
	rec, ok := bundledStaticByKey[key]
	if !ok && strings.HasPrefix(key, "snapshot:") {
		rec, ok = bundledStaticByKey[strings.TrimPrefix(key, "snapshot:")]
	}
	if !ok {
		return TraderRecordsResult{}, false
	}
	cp := rec
	cp.Deliveries = append([]TraderDelivery(nil), rec.Deliveries...)
	cp.Positions = append([]TraderLivePosition(nil), rec.Positions...)
	cp.Cached = true
	cp.Stale = false
	return cp, true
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
	if rec, ok := BundledStaticTraderRecords(traderID); ok {
		return rec, true
	}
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
