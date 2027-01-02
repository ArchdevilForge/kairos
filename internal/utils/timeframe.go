package utils

import (
	"strings"

	"github.com/ArchdevilForge/kairos/internal/types"
)

// RoleForTimeframe maps a timeframe string (case-insensitive) to its canonical
// cycle role. Unknown timeframes default to types.TimeframeRoleSetup.
func RoleForTimeframe(tf string) types.TimeframeRole {
	switch strings.ToLower(strings.TrimSpace(tf)) {
	case "1d", "4h":
		return types.TimeframeRoleContext
	case "2h", "1h", "30m", "15m":
		return types.TimeframeRoleSetup
	case "5m", "3m", "1m":
		return types.TimeframeRoleTrigger
	default:
		return types.TimeframeRoleSetup
	}
}

// TimeframeDurationSec returns the bar duration in seconds for a timeframe
// string (case-insensitive). Unknown timeframes default to 300 seconds (5m).
func TimeframeDurationSec(tf string) int64 {
	switch strings.ToLower(strings.TrimSpace(tf)) {
	case "1m":
		return 60
	case "3m":
		return 180
	case "5m":
		return 300
	case "15m":
		return 900
	case "30m":
		return 1800
	case "1h":
		return 3600
	case "2h":
		return 7200
	case "4h":
		return 14400
	case "1d":
		return 86400
	default:
		return 300
	}
}
