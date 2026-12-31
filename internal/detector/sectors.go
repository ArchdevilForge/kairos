package detector

import "strings"

var symbolSectorTable = map[string]string{
	// Major
	"BTC": "Major", "ETH": "Major",
	// L1
	"SOL": "L1", "SUI": "L1", "AVAX": "L1", "NEAR": "L1", "APT": "L1",
	"SEI": "L1", "ADA": "L1", "TRX": "L1", "TON": "L1", "DOT": "L1",
	"ATOM": "L1", "HBAR": "L1", "ICP": "L1", "BNB": "L1", "ALGO": "L1",
	"FTM": "L1", "S": "L1", "KAS": "L1", "INJ": "L1", "RUNE": "L1",
	"BCH": "Payments", "LTC": "Payments", "XRP": "Payments", "XLM": "Payments",
	// L2
	"ARB": "L2", "OP": "L2", "STRK": "L2", "ZK": "L2", "MNT": "L2",
	"BLAST": "L2", "IMX": "L2", "POL": "L2", "MATIC": "L2", "METIS": "L2",
	// Meme
	"DOGE": "Meme", "PEPE": "Meme", "SHIB": "Meme", "WIF": "Meme",
	"BONK": "Meme", "FLOKI": "Meme", "POPCAT": "Meme", "PNUT": "Meme",
	"FARTCOIN": "Meme", "TRUMP": "Meme", "MOODENG": "Meme", "BOME": "Meme",
	"MEME": "Meme", "NEIRO": "Meme", "PENGU": "Meme", "SPX": "Meme",
	"1000PEPE": "Meme", "1000SHIB": "Meme", "1000BONK": "Meme", "1000FLOKI": "Meme",
	"1000LUNC": "Meme", "ORDI": "Meme", "W": "Infra",
	// AI
	"TAO": "AI", "RENDER": "AI", "RNDR": "AI", "FET": "AI", "WLD": "AI",
	"VIRTUAL": "AI", "AI16Z": "AI", "AKT": "AI", "AR": "AI", "IO": "AI",
	"GRASS": "AI", "ARKM": "AI", "GRT": "AI", "TRB": "Infra",
	// DeFi / Perp DEX
	"AAVE": "DeFi", "UNI": "DeFi", "ENA": "DeFi", "PENDLE": "DeFi",
	"CRV": "DeFi", "LDO": "DeFi", "JUP": "DeFi", "RAY": "DeFi",
	"DYDX": "DeFi", "HYPE": "DeFi", "SUSHI": "DeFi", "CAKE": "DeFi",
	"SNX": "DeFi", "COMP": "DeFi", "MORPHO": "DeFi", "EIGEN": "Infra",
	// RWA
	"ONDO": "RWA", "OM": "RWA", "MKR": "RWA", "SKY": "RWA",
	// Infra / Modular / Storage
	"LINK": "Infra", "PYTH": "Infra", "TIA": "Infra", "ETHFI": "Infra",
	"JTO": "Infra", "STX": "Infra", "FIL": "Infra", "ENS": "Infra",
	"AXS": "Gaming", "SAND": "Gaming", "GALA": "Gaming", "BEAM": "Gaming",
}

// SymbolSector returns the static sector label for a USDT perpetual symbol, or "" if unmapped.
func SymbolSector(symbol string) string {
	base := strings.ToUpper(strings.TrimSpace(symbol))
	if idx := strings.IndexByte(base, '/'); idx > 0 {
		base = base[:idx]
	} else if idx := strings.IndexByte(base, ':'); idx > 0 {
		base = base[:idx]
	}
	base = strings.TrimSuffix(base, "USDT")
	return symbolSectorTable[base]
}
