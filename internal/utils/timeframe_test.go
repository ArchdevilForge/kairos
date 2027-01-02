package utils

import (
	"testing"

	"github.com/ArchdevilForge/kairos/internal/types"
)

func TestRoleForTimeframe(t *testing.T) {
	cases := []struct {
		tf   string
		want types.TimeframeRole
	}{
		{"1m", types.TimeframeRoleTrigger},
		{"1M", types.TimeframeRoleTrigger},
		{"3m", types.TimeframeRoleTrigger},
		{"3M", types.TimeframeRoleTrigger},
		{"5m", types.TimeframeRoleTrigger},
		{"5M", types.TimeframeRoleTrigger},
		{"15m", types.TimeframeRoleSetup},
		{"15M", types.TimeframeRoleSetup},
		{"30m", types.TimeframeRoleSetup},
		{"30M", types.TimeframeRoleSetup},
		{"1h", types.TimeframeRoleSetup},
		{"1H", types.TimeframeRoleSetup},
		{"2h", types.TimeframeRoleSetup},
		{"2H", types.TimeframeRoleSetup},
		{"4h", types.TimeframeRoleContext},
		{"4H", types.TimeframeRoleContext},
		{"1d", types.TimeframeRoleContext},
		{"1D", types.TimeframeRoleContext},
		{" 4H ", types.TimeframeRoleContext},
		{"", types.TimeframeRoleSetup},
		{"unknown", types.TimeframeRoleSetup},
		{"1w", types.TimeframeRoleSetup},
	}
	for _, tc := range cases {
		if got := RoleForTimeframe(tc.tf); got != tc.want {
			t.Errorf("RoleForTimeframe(%q) = %q, want %q", tc.tf, got, tc.want)
		}
	}
}

func TestTimeframeDurationSec(t *testing.T) {
	cases := []struct {
		tf   string
		want int64
	}{
		{"1m", 60},
		{"1M", 60},
		{"3m", 180},
		{"3M", 180},
		{"5m", 300},
		{"5M", 300},
		{"15m", 900},
		{"15M", 900},
		{"30m", 1800},
		{"30M", 1800},
		{"1h", 3600},
		{"1H", 3600},
		{"2h", 7200},
		{"2H", 7200},
		{"4h", 14400},
		{"4H", 14400},
		{"1d", 86400},
		{"1D", 86400},
		{" 2H ", 7200},
		{"", 300},
		{"unknown", 300},
		{"1w", 300},
	}
	for _, tc := range cases {
		if got := TimeframeDurationSec(tc.tf); got != tc.want {
			t.Errorf("TimeframeDurationSec(%q) = %d, want %d", tc.tf, got, tc.want)
		}
	}
}
