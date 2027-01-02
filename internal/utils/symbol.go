package utils

import "strings"

// NormalizeCoinSymbol extracts the coin base name from an exchange symbol
// for CoinGlass API calls.  Ported from src/kairos/data/coinglass_client.py
// normalize_coin_symbol.
func NormalizeCoinSymbol(symbol string) string {
	value := strings.ToUpper(strings.TrimSpace(symbol))
	if value == "" {
		return ""
	}
	// Strip after ":"
	if idx := strings.Index(value, ":"); idx >= 0 {
		value = value[:idx]
	}
	// Strip separator and what follows
	for _, sep := range []string{"/", "-", "_"} {
		if idx := strings.Index(value, sep); idx >= 0 {
			value = value[:idx]
			break
		}
	}
	// Strip known suffixes
	for _, suffix := range []string{"USDT", "USDC", "USD", "PERP"} {
		if strings.HasSuffix(value, suffix) && len(value) > len(suffix) {
			return value[:len(value)-len(suffix)]
		}
	}
	return value
}
