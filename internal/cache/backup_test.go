package cache

import (
	"context"
	"path/filepath"
	"testing"
)

func openTestStore(t *testing.T) *Store {
	t.Helper()
	dbPath := filepath.Join(t.TempDir(), "test-cache.db")
	st, err := Open(dbPath)
	if err != nil {
		t.Fatalf("open test store: %v", err)
	}
	t.Cleanup(func() { _ = st.Close() })
	return st
}

func TestExportUserDataEmpty(t *testing.T) {
	ctx := context.Background()
	st := openTestStore(t)

	got, err := st.ExportUserData(ctx)
	if err != nil {
		t.Fatalf("ExportUserData empty: %v", err)
	}
	counts := got.Counts()
	if counts.ChartDrawings != 0 || counts.ImportedTraders != 0 || counts.TrainerSessions != 0 || counts.TrainerAttempts != 0 {
		t.Fatalf("expected all zero counts, got %+v", counts)
	}
}

func TestBackupExportImportRoundTripAndModes(t *testing.T) {
	ctx := context.Background()
	st := openTestStore(t)

	// Seed user-authored tables.
	if _, err := st.CreateDrawing(ctx, ChartDrawing{
		Symbol: "BTC/USDT:USDT",
		Kind:   "trend",
		Points: []ChartDrawingPoint{{Time: 1700000000, Price: 42000}, {Time: 1700003600, Price: 43000}},
		Label:  "breakout",
	}); err != nil {
		t.Fatalf("AddChartDrawing: %v", err)
	}
	if err := st.UpsertImportedTrader(ctx, ImportedTraderRow{
		ID:             "imp-1",
		Nickname:       "AlphaTrader",
		ProfileJSON:    `{"nickname":"AlphaTrader"}`,
		DeliveriesJSON: `[{"symbol":"BTC/USDT:USDT"}]`,
		CreatedAt:      1700000100,
		UpdatedAt:      1700000200,
	}); err != nil {
		t.Fatalf("UpsertImportedTrader: %v", err)
	}
	if err := st.UpsertTrainerSession(ctx, TrainerSessionRow{
		ID:               "sess-1",
		PackID:           "pack-1",
		Mode:             "drill",
		FocusBucket:      "A",
		BatchSize:        10,
		BankrollUSD:      1000,
		DefaultRiskUSD:   20,
		ConsecutiveAMiss: 1,
		CreatedAt:        1700000300,
		UpdatedAt:        1700000400,
	}); err != nil {
		t.Fatalf("UpsertTrainerSession: %v", err)
	}
	if err := st.UpsertTrainerAttempt(ctx, TrainerAttemptRow{
		ID:               "att-1",
		SessionID:        "sess-1",
		SeqNo:            1,
		ScenarioID:       "scen-1",
		Bucket:           "A",
		Stage:            "revealed",
		BlindProfileJSON: `{}`,
		Stage1JSON:       `{"bias":"long"}`,
		Contaminated:     true,
		StartedAtMs:      1700000500000,
		CommittedAtMs:    1700000510000,
		RevealedAtMs:     1700000520000,
	}); err != nil {
		t.Fatalf("UpsertTrainerAttempt: %v", err)
	}

	// Seed a non-backup table (account_meta) to ensure it is never wiped or exported.
	if err := st.SetAccountMeta(ctx, "setting_market_exchange", "bybit"); err != nil {
		t.Fatalf("SetAccountMeta: %v", err)
	}

	exported, err := st.ExportUserData(ctx)
	if err != nil {
		t.Fatalf("ExportUserData: %v", err)
	}
	if exported.Counts() != (BackupTableCounts{
		ChartDrawings:   1,
		ImportedTraders: 1,
		TrainerSessions: 1,
		TrainerAttempts: 1,
	}) {
		t.Fatalf("unexpected export counts: %+v", exported.Counts())
	}

	// Import into a brand new store using replace mode.
	dst := openTestStore(t)
	if _, err := dst.CreateDrawing(ctx, ChartDrawing{
		Symbol: "ETH/USDT:USDT",
		Kind:   "hline",
		Points: []ChartDrawingPoint{{Time: 1700000000, Price: 2500}},
		Label:  "old-drawing",
	}); err != nil {
		t.Fatalf("seed dst drawing: %v", err)
	}
	if err := dst.SetAccountMeta(ctx, "setting_market_exchange", "binance"); err != nil {
		t.Fatalf("seed dst meta: %v", err)
	}

	counts, err := dst.ImportUserData(ctx, BackupModeReplace, exported)
	if err != nil {
		t.Fatalf("ImportUserData replace: %v", err)
	}
	if counts != exported.Counts() {
		t.Fatalf("replace counts mismatch: got %+v want %+v", counts, exported.Counts())
	}

	reexported, err := dst.ExportUserData(ctx)
	if err != nil {
		t.Fatalf("re-export after replace: %v", err)
	}
	if len(reexported.ChartDrawings) != 1 || reexported.ChartDrawings[0].Symbol != "BTC/USDT:USDT" {
		t.Fatalf("expected old drawing replaced, got %+v", reexported.ChartDrawings)
	}
	if len(reexported.TrainerAttempts) != 1 || !reexported.TrainerAttempts[0].Contaminated {
		t.Fatalf("expected trainer attempt preserved, got %+v", reexported.TrainerAttempts)
	}
	meta, err := dst.GetAllAccountMeta(ctx)
	if err != nil {
		t.Fatalf("GetAllAccountMeta: %v", err)
	}
	if meta["setting_market_exchange"] != "binance" {
		t.Fatalf("expected account_meta untouched, got %+v", meta)
	}

	// Merge mode should keep existing rows and add new ones.
	mergePayload := UserDataBackup{
		ChartDrawings: []ChartDrawing{
			{
				ID:     99,
				Symbol: "SOL/USDT:USDT",
				Kind:   "hline",
				Points: []ChartDrawingPoint{{Time: 1700009000, Price: 120}},
				Label:  "merged",
			},
		},
	}
	if _, err := dst.ImportUserData(ctx, BackupModeMerge, mergePayload); err != nil {
		t.Fatalf("ImportUserData merge: %v", err)
	}
	afterMerge, err := dst.ExportUserData(ctx)
	if err != nil {
		t.Fatalf("export after merge: %v", err)
	}
	if len(afterMerge.ChartDrawings) != 2 {
		t.Fatalf("expected 2 drawings after merge, got %d", len(afterMerge.ChartDrawings))
	}
}

func TestBackupImportRollsBackOnValidationError(t *testing.T) {
	ctx := context.Background()
	st := openTestStore(t)

	if _, err := st.CreateDrawing(ctx, ChartDrawing{
		Symbol: "BTC/USDT:USDT",
		Kind:   "hline",
		Points: []ChartDrawingPoint{{Time: 1700000000, Price: 50000}},
		Label:  "keep-me",
	}); err != nil {
		t.Fatalf("seed drawing: %v", err)
	}

	// Replace mode with an invalid second drawing must roll back the DELETE as well.
	bad := UserDataBackup{
		ChartDrawings: []ChartDrawing{
			{
				ID:     10,
				Symbol: "ETH/USDT:USDT",
				Kind:   "hline",
				Points: []ChartDrawingPoint{{Time: 1700000000, Price: 3000}},
			},
			{
				ID:     11,
				Symbol: "", // invalid: empty symbol
				Kind:   "hline",
			},
		},
	}
	if _, err := st.ImportUserData(ctx, BackupModeReplace, bad); err == nil {
		t.Fatalf("expected validation error, got nil")
	}

	after, err := st.ExportUserData(ctx)
	if err != nil {
		t.Fatalf("ExportUserData after rollback: %v", err)
	}
	if len(after.ChartDrawings) != 1 || after.ChartDrawings[0].Label != "keep-me" {
		t.Fatalf("expected transaction rollback to preserve original drawing, got %+v", after.ChartDrawings)
	}
}
