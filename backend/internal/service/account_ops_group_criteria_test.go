package service

import (
	"fmt"
	"testing"

	"github.com/stretchr/testify/require"
)

func TestAccountOpsCriteriaKeepsEachAccountPolicyIndependent(t *testing.T) {
	for _, kind := range []string{"balance_threshold", "quota_threshold"} {
		t.Run(kind, func(t *testing.T) {
			cfg := defaultAccountOpsConfig()
			cfg.Groups = []AccountOpsGroup{{ID: "manual-example1", AccountIDs: []int64{2, 1, 3}}}
			cfg.BalanceThresholds = []AccountOpsBalanceRule{
				{AccountID: 2, Enabled: true, Threshold: 5, Unit: "USD", NotifyAlert: opsBool(false), NotifyRecovery: opsBool(true)},
				{AccountID: 1, Enabled: true, Threshold: 7, Unit: "USD", NotifyAlert: opsBool(true), NotifyRecovery: opsBool(false)},
				{AccountID: 3, Enabled: false, Threshold: 9, Unit: "USD"},
				{AccountID: 4, Enabled: true, Threshold: 1, Unit: "USD"},
			}
			cfg.QuotaThresholds = []AccountOpsQuotaRule{
				{AccountID: 2, Enabled: true, ThresholdPercent: 80, Window: "5h", NotifyAlert: opsBool(false), NotifyRecovery: opsBool(true)},
				{AccountID: 1, Enabled: true, ThresholdPercent: 90, Window: "7d", NotifyAlert: opsBool(true), NotifyRecovery: opsBool(false)},
				{AccountID: 3, Enabled: false, ThresholdPercent: 70, Window: "any"},
				{AccountID: 4, Enabled: true, ThresholdPercent: 50, Window: "any"},
			}
			for _, id := range []int64{1, 2, 3, 4} {
				want, enabled, alert, recovery := cfg.ThresholdCriteria(id, kind)
				got, gotEnabled, gotAlert, gotRecovery := cfg.ThresholdGroupCriteria("account:"+fmt.Sprint(id), kind)
				if !enabled {
					require.Empty(t, got)
				} else {
					require.Equal(t, want, got)
				}
				require.Equal(t, enabled, gotEnabled)
				if enabled {
					require.Equal(t, []bool{alert, recovery}, []bool{gotAlert, gotRecovery})
				}
			}
			old, enabled, _, _ := cfg.ThresholdGroupCriteria("manual-example1", kind)
			require.Empty(t, old)
			require.False(t, enabled)
		})
	}
}
