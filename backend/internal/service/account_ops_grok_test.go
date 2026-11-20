package service

import (
	"context"
	"testing"
	"time"

	"github.com/Wei-Shaw/sub2api/internal/pkg/xai"
	"github.com/stretchr/testify/require"
)

func TestAccountOpsGrokWindowFreshnessAndPartialFailure(t *testing.T) {
	now := time.Now().UTC().Truncate(time.Second)
	low, high := 20.0, 97.0
	billing := &xai.BillingSummary{
		UsagePercent: &high, UsedPercent: &low,
		PeriodEnd:        now.Add(time.Hour).Format(time.RFC3339),
		BillingPeriodEnd: now.Add(24 * time.Hour).Format(time.RFC3339),
		UpdatedAt:        now.Format(time.RFC3339),
		WeeklyUpdatedAt:  now.Format(time.RFC3339), MonthlyUpdatedAt: now.Format(time.RFC3339),
		StatusCode: 200, WeeklyStatusCode: 200, MonthlyStatusCode: 200,
	}
	a := &Account{ID: 1, Platform: PlatformGrok, Type: AccountTypeOAuth, Extra: map[string]any{grokBillingExtraKey: billing}}
	svc := NewAccountOpsService(nil, nil, nil)
	cfg := defaultAccountOpsConfig()
	cfg.QuotaThresholds = []AccountOpsQuotaRule{{AccountID: 1, Enabled: true, ThresholdPercent: 95, Window: "any"}}
	_, state := svc.assessThreshold(context.Background(), a, "quota_threshold", cfg, now)
	require.Equal(t, "active", state)

	// A successful monthly fetch cannot refresh the retained weekly value.
	billing.WeeklyUpdatedAt = now.Add(-16 * time.Minute).Format(time.RFC3339)
	windows := svc.usageWindows(context.Background(), a, now)
	require.Equal(t, "stale", windows[0].Status)
	require.Nil(t, windows[0].UsedPercent)
	require.Equal(t, "ok", windows[1].Status)
	_, state = svc.assessThreshold(context.Background(), a, "quota_threshold", cfg, now)
	require.Equal(t, "suppressed", state)

	// A partial failure must not announce recovery from retained low usage.
	billing.UsagePercent = &low
	billing.WeeklyUpdatedAt = now.Format(time.RFC3339)
	billing.FailedWindows = []string{"weekly"}
	windows = svc.usageWindows(context.Background(), a, now)
	require.Equal(t, "failed", windows[0].Status)
	_, state = svc.assessThreshold(context.Background(), a, "quota_threshold", cfg, now)
	require.Equal(t, "suppressed", state)

	billing.FailedWindows = nil
	billing.WeeklyStatusCode = 503
	_, state = svc.assessThreshold(context.Background(), a, "quota_threshold", cfg, now)
	require.Equal(t, "suppressed", state)
	billing.WeeklyStatusCode = 200
	_, state = svc.assessThreshold(context.Background(), a, "quota_threshold", cfg, now)
	require.Equal(t, "resolved", state)
}
