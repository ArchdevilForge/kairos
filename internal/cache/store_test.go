package cache

import (
	"context"
	"database/sql"
	"path/filepath"
	"testing"

	_ "modernc.org/sqlite"
)

func TestChartDrawingsAdditiveMigrationAndCRUD(t *testing.T) {
	ctx := context.Background()
	dbPath := filepath.Join(t.TempDir(), "legacy.db")

	// 1. Create a legacy chart_drawings table WITHOUT style_json, hidden, locked
	rawDB, err := sql.Open("sqlite", dbPath)
	if err != nil {
		t.Fatalf("open legacy sqlite: %v", err)
	}
	_, err = rawDB.ExecContext(ctx, `
		CREATE TABLE chart_drawings (
			id INTEGER PRIMARY KEY AUTOINCREMENT,
			symbol TEXT NOT NULL,
			kind TEXT NOT NULL,
			points_json TEXT NOT NULL,
			label TEXT NOT NULL DEFAULT '',
			created_at INTEGER NOT NULL,
			updated_at INTEGER NOT NULL
		);
		INSERT INTO chart_drawings (symbol, kind, points_json, label, created_at, updated_at)
		VALUES ('BTC/USDT:USDT', 'hline', '[{"time":1700000000,"price":60000}]', 'legacy-level', 1700000000, 1700000000);
	`)
	if err != nil {
		t.Fatalf("seed legacy table: %v", err)
	}
	_ = rawDB.Close()

	// 2. Open with Store — additive migration must preserve legacy row and add new columns
	st, err := Open(dbPath)
	if err != nil {
		t.Fatalf("Store.Open on legacy db: %v", err)
	}
	defer func() { _ = st.Close() }()

	list, err := st.ListDrawings(ctx, "BTC/USDT:USDT", 0)
	if err != nil {
		t.Fatalf("ListDrawings after migration: %v", err)
	}
	if len(list) != 1 || list[0].Label != "legacy-level" || list[0].Hidden || list[0].Locked {
		t.Fatalf("unexpected migrated legacy drawing: %+v", list)
	}

	// 3. Create long_rr drawing with style, hidden=false, locked=true
	created, err := st.CreateDrawing(ctx, ChartDrawing{
		Symbol: "BTC/USDT:USDT",
		Kind:   "long_rr",
		Points: []ChartDrawingPoint{
			{Time: 1700001000, Price: 65000},
			{Time: 1700004600, Price: 64000},
			{Time: 1700004600, Price: 67000},
		},
		Label: "Breakout Long",
		Style: &ChartDrawingStyle{
			Color:     "brand",
			LineWidth: 2,
			LineStyle: "dashed",
			FillAlpha: 0.2,
		},
		Locked: true,
	})
	if err != nil {
		t.Fatalf("CreateDrawing long_rr: %v", err)
	}
	if created.ID <= 0 || !created.Locked || created.Style == nil || created.Style.Color != "brand" {
		t.Fatalf("unexpected created drawing: %+v", created)
	}

	// 4. Partial update (hide without altering points or label)
	hideTrue := true
	updated, err := st.UpdateDrawing(ctx, created.ID, ChartDrawingUpdate{
		Hidden: &hideTrue,
	})
	if err != nil {
		t.Fatalf("UpdateDrawing partial hidden: %v", err)
	}
	if !updated.Hidden || !updated.Locked || updated.Label != "Breakout Long" || len(updated.Points) != 3 {
		t.Fatalf("partial update clobbered fields: %+v", updated)
	}
}

func TestPriceAlertsCRUD(t *testing.T) {
	ctx := context.Background()
	st, err := Open(filepath.Join(t.TempDir(), "alerts.db"))
	if err != nil {
		t.Fatalf("Store.Open: %v", err)
	}
	defer func() { _ = st.Close() }()

	created, err := st.CreatePriceAlert(ctx, PriceAlert{
		Symbol:      "ETH/USDT:USDT",
		Condition:   "cross_above",
		TargetPrice: 3500,
		Mode:        "cooldown",
		CooldownSec: 120,
		Active:      true,
		Note:        "Resistance break",
	})
	if err != nil {
		t.Fatalf("CreatePriceAlert: %v", err)
	}
	if created.ID <= 0 || !created.Active || created.Mode != "cooldown" || created.CooldownSec != 120 {
		t.Fatalf("unexpected created alert: %+v", created)
	}

	// Pause via UpdatePriceAlert
	activeFalse := false
	paused, err := st.UpdatePriceAlert(ctx, created.ID, PriceAlertUpdate{Active: &activeFalse})
	if err != nil {
		t.Fatalf("UpdatePriceAlert pause: %v", err)
	}
	if paused.Active {
		t.Fatalf("expected paused alert, got active=true")
	}

	// Record triggered
	if err := st.RecordPriceAlertTriggered(ctx, created.ID, 1700005000, false); err != nil {
		t.Fatalf("RecordPriceAlertTriggered: %v", err)
	}
	list, err := st.ListPriceAlerts(ctx, "ETH/USDT:USDT")
	if err != nil || len(list) != 1 {
		t.Fatalf("ListPriceAlerts: err=%v len=%d", err, len(list))
	}
	if list[0].TriggerCount != 1 || list[0].LastTriggeredAt != 1700005000 {
		t.Fatalf("unexpected trigger stats: %+v", list[0])
	}

	// Delete
	if err := st.DeletePriceAlert(ctx, created.ID); err != nil {
		t.Fatalf("DeletePriceAlert: %v", err)
	}
	list, err = st.ListPriceAlerts(ctx, "")
	if err != nil || len(list) != 0 {
		t.Fatalf("expected empty alerts after delete, got err=%v len=%d", err, len(list))
	}
}
