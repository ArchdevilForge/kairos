package main

import (
	"bufio"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"testing"
	"time"
)

type jsonSchemaProperty struct {
	Type   string   `json:"type"`
	Const  any      `json:"const"`
	Enum   []string `json:"enum"`
	Format string   `json:"format"`
}

type eventV1Schema struct {
	ID         string                        `json:"$id"`
	Type       string                        `json:"type"`
	Required   []string                      `json:"required"`
	Properties map[string]jsonSchemaProperty `json:"properties"`
}

func loadEventV1Schema(t *testing.T) eventV1Schema {
	t.Helper()
	raw, err := os.ReadFile(filepath.Join("..", "..", "schemas", "event.v1.json"))
	if err != nil {
		t.Fatalf("read schemas/event.v1.json: %v", err)
	}
	var s eventV1Schema
	if err := json.Unmarshal(raw, &s); err != nil {
		t.Fatalf("unmarshal schemas/event.v1.json: %v", err)
	}
	if s.ID != "kairos.event.v1" || len(s.Required) == 0 {
		t.Fatalf("unexpected schema metadata: %+v", s)
	}
	return s
}

func validateAgainstEventV1Schema(schema eventV1Schema, payload map[string]any) error {
	for _, req := range schema.Required {
		val, ok := payload[req]
		if !ok || val == nil {
			return fmt.Errorf("missing required field %q", req)
		}
		if s, isStr := val.(string); isStr && s == "" {
			return fmt.Errorf("required string field %q is empty", req)
		}
	}

	for name, prop := range schema.Properties {
		val, exists := payload[name]
		if !exists {
			continue
		}
		if prop.Const != nil && val != prop.Const {
			return fmt.Errorf("field %q = %v, want const %v", name, val, prop.Const)
		}
		switch prop.Type {
		case "string":
			strVal, ok := val.(string)
			if !ok {
				return fmt.Errorf("field %q expected string, got %T", name, val)
			}
			if prop.Format == "date-time" {
				if _, err := time.Parse(time.RFC3339, strVal); err != nil {
					return fmt.Errorf("field %q invalid RFC3339 date-time %q: %w", name, strVal, err)
				}
			}
		case "object":
			if _, ok := val.(map[string]any); !ok {
				return fmt.Errorf("field %q expected object, got %T", name, val)
			}
		}
		if len(prop.Enum) > 0 {
			strVal, ok := val.(string)
			if !ok {
				return fmt.Errorf("field %q expected enum string, got %T", name, val)
			}
			if !slices.Contains(prop.Enum, strVal) {
				return fmt.Errorf("field %q = %q not in enum %v", name, strVal, prop.Enum)
			}
		}
	}
	return nil
}

func TestOIScanEmittedEventsValidateAgainstEventV1Schema(t *testing.T) {
	schema := loadEventV1Schema(t)
	cfg := config{
		minOIUsd:   5e6,
		minH1OI:    10.0,
		minTopLong: 55.0,
	}
	now := time.Date(2026, 8, 9, 12, 30, 0, 0, time.UTC)
	roundKey := now.Format("20060102T1504")

	launchRow := marketRow{
		Symbol:            "TUT",
		H1OIChangePercent: 28.5,
		H4OIChangePercent: 45.0,
		OIChangePercent:   60.0,
		OpenInterest:      18e6,
		Price:             0.052,
	}
	launchConfirm := binanceConfirm{
		OI5mTrendPct:    14.2,
		PriceH1Pct:      8.4,
		TopLongPct:      64.5,
		FundingRate:     0.0001,
		OIUsd:           12e6,
		Quadrant:        "new_long",
		QuadrantExplain: "OI+价涨 新多入场",
	}

	fadingRow := marketRow{
		Symbol:            "TUT",
		H1OIChangePercent: -18.0,
		H4OIChangePercent: -12.0,
		OIChangePercent:   10.0,
		OpenInterest:      15e6,
		Price:             0.048,
	}
	fadingConfirm := binanceConfirm{
		OI5mTrendPct:    -11.0,
		PriceH1Pct:      -6.2,
		TopLongPct:      49.0,
		FundingRate:     0.0001,
		OIUsd:           10e6,
		Quadrant:        "long_exit",
		QuadrantExplain: "OI降+价跌 多头离场",
	}

	evs := append(
		buildCandidateEvents(launchRow, launchConfirm, cfg, roundKey, now),
		buildCandidateEvents(fadingRow, fadingConfirm, cfg, roundKey, now)...,
	)

	// Round-trip through writeEvents JSONL writer to test exact disk format.
	outDir := t.TempDir()
	written, err := writeEvents(outDir, evs)
	if err != nil {
		t.Fatalf("writeEvents: %v", err)
	}
	if written != len(evs) {
		t.Fatalf("expected %d written events, got %d", len(evs), written)
	}

	files, err := filepath.Glob(filepath.Join(outDir, "*.jsonl"))
	if err != nil || len(files) != 1 {
		t.Fatalf("expected 1 jsonl file, got %v (err=%v)", files, err)
	}
	f, err := os.Open(files[0])
	if err != nil {
		t.Fatalf("open jsonl: %v", err)
	}
	defer func() { _ = f.Close() }()

	seenTypes := make(map[string]bool)
	scanner := bufio.NewScanner(f)
	for scanner.Scan() {
		var payload map[string]any
		if err := json.Unmarshal(scanner.Bytes(), &payload); err != nil {
			t.Fatalf("unmarshal jsonl line: %v", err)
		}
		if err := validateAgainstEventV1Schema(schema, payload); err != nil {
			t.Errorf("event %v failed schemas/event.v1.json validation: %v", payload["event_type"], err)
		}
		if payload["schema_version"] != "kairos.event.v1" {
			t.Errorf("expected schema_version=kairos.event.v1, got %v", payload["schema_version"])
		}
		if et, ok := payload["event_type"].(string); ok {
			seenTypes[et] = true
		}
	}
	if err := scanner.Err(); err != nil {
		t.Fatalf("scan jsonl: %v", err)
	}

	for _, want := range []string{"oi_surge", "launch_confirmed", "launch_fading"} {
		if !seenTypes[want] {
			t.Fatalf("expected emitted event type %q, saw %v", want, seenTypes)
		}
	}
}

func TestEventV1SchemaValidatorRejectsInvalidPayloads(t *testing.T) {
	schema := loadEventV1Schema(t)

	invalidCases := []struct {
		name    string
		payload map[string]any
	}{
		{
			name:    "missing required message",
			payload: map[string]any{"event_type": "oi_surge", "severity": "LOW", "symbol": "BTCUSDT", "title": "t"},
		},
		{
			name:    "wrong schema_version",
			payload: map[string]any{"schema_version": "kairos.event.v2", "event_type": "oi_surge", "severity": "LOW", "symbol": "BTCUSDT", "title": "t", "message": "m"},
		},
		{
			name:    "invalid severity enum",
			payload: map[string]any{"event_type": "oi_surge", "severity": "CRITICAL", "symbol": "BTCUSDT", "title": "t", "message": "m"},
		},
		{
			name:    "invalid mode enum",
			payload: map[string]any{"event_type": "oi_surge", "severity": "LOW", "mode": "prod", "symbol": "BTCUSDT", "title": "t", "message": "m"},
		},
		{
			name:    "invalid direction enum",
			payload: map[string]any{"event_type": "oi_surge", "severity": "LOW", "direction": "sideways", "symbol": "BTCUSDT", "title": "t", "message": "m"},
		},
		{
			name:    "non-object data",
			payload: map[string]any{"event_type": "oi_surge", "severity": "LOW", "symbol": "BTCUSDT", "title": "t", "message": "m", "data": "bad"},
		},
	}

	for _, tc := range invalidCases {
		t.Run(tc.name, func(t *testing.T) {
			if err := validateAgainstEventV1Schema(schema, tc.payload); err == nil {
				t.Fatalf("expected validation error for %s, got nil", tc.name)
			}
		})
	}
}
