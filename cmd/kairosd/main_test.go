package main

import (
	"strings"
	"testing"
)

func TestParseChatID(t *testing.T) {
	t.Parallel()
	id, err := parseChatID("-1001234567890")
	if err != nil || id != -1001234567890 {
		t.Fatalf("got (%d, %v)", id, err)
	}
	_, err = parseChatID("not-a-number")
	if err == nil {
		t.Fatal("expected error")
	}
}

func TestValidateDeskListenAddr(t *testing.T) {
	valid := []string{"127.0.0.1:0", "127.0.0.1:9530", "[::1]:0", "[::1]:9530"}
	for _, addr := range valid {
		if err := validateDeskListenAddr(addr); err != nil {
			t.Fatalf("validateDeskListenAddr(%q): unexpected error: %v", addr, err)
		}
	}

	invalid := []string{
		"0.0.0.0:9530",
		"[::]:9530",
		":9530",
		"192.168.1.10:9530",
		"example.com:9530",
		"127.0.0.1",
		"127.0.0.1:99999",
		"",
	}
	for _, addr := range invalid {
		if err := validateDeskListenAddr(addr); err == nil {
			t.Fatalf("validateDeskListenAddr(%q): expected error, got nil", addr)
		}
	}
}

func TestResolveDeskToken(t *testing.T) {
	tok, err := resolveDeskToken(true, strings.NewReader("  stdin-secret-token\n"), "env-ignored")
	if err != nil || tok != "stdin-secret-token" {
		t.Fatalf("stdin token: got (%q, %v)", tok, err)
	}
	if _, err := resolveDeskToken(true, strings.NewReader("   \n"), "env-ignored"); err == nil {
		t.Fatal("expected error for empty stdin token")
	}

	tok, err = resolveDeskToken(false, nil, "  env-secret-token  ")
	if err != nil || tok != "env-secret-token" {
		t.Fatalf("env token: got (%q, %v)", tok, err)
	}

	tok, err = resolveDeskToken(false, nil, "")
	if err != nil || len(tok) != 32 {
		t.Fatalf("random token: got (%q, %v), want 32-char hex", tok, err)
	}
}

func TestParseAllowedOrigins(t *testing.T) {
	origins, err := parseAllowedOrigins("http://127.0.0.1:5173", "http://[::1]:5173, http://127.0.0.1:5173")
	if err != nil {
		t.Fatalf("parseAllowedOrigins valid: %v", err)
	}
	if len(origins) != 2 {
		t.Fatalf("got %v, want 2 deduplicated origins", origins)
	}

	for _, bad := range []string{"null", "*", "https://evil.example.com", "http://192.168.1.5:5173"} {
		if _, err := parseAllowedOrigins(bad, ""); err == nil {
			t.Fatalf("parseAllowedOrigins(%q): expected error", bad)
		}
	}
}
