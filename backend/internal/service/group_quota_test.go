package service

import (
	"context"
	"encoding/json"
	"testing"
	"time"

	"github.com/stretchr/testify/require"
)

type groupQuotaRepoStub struct {
	AccountRepository
	accounts []*Account
	parents  []*Account
}

func (r *groupQuotaRepoStub) ListAllWithFilters(context.Context, string, string, string, string, int64, string) ([]Account, error) {
	result := make([]Account, 0, len(r.accounts))
	for _, account := range r.accounts {
		result = append(result, *account)
	}
	return result, nil
}

func (r *groupQuotaRepoStub) GetByIDs(context.Context, []int64) ([]*Account, error) {
	return r.parents, nil
}

func TestSummarizeGroupQuotaIncludesCooldownAndExcludesUnavailableAccounts(t *testing.T) {
	now := time.Date(2026, 9, 25, 12, 0, 0, 0, time.UTC)
	cooldownUntil := now.Add(time.Hour)
	expired := now.Add(-time.Minute)

	accounts := []Account{
		{Platform: PlatformOpenAI, Status: StatusActive, Schedulable: true, Extra: map[string]any{
			"codex_5h_used_percent": 20,
			"codex_5h_reset_at":     now.Add(time.Hour).Format(time.RFC3339),
			"codex_7d_used_percent": 40,
			"codex_7d_reset_at":     now.Add(24 * time.Hour).Format(time.RFC3339),
		}},
		{Platform: PlatformOpenAI, Status: StatusActive, Schedulable: true, RateLimitResetAt: &cooldownUntil, Extra: map[string]any{
			"codex_5h_used_percent": 50,
			"codex_5h_reset_at":     now.Add(time.Hour).Format(time.RFC3339),
			"codex_7d_used_percent": 10,
			"codex_7d_reset_at":     now.Add(24 * time.Hour).Format(time.RFC3339),
		}},
		{Status: StatusError, Schedulable: true, Extra: map[string]any{"codex_5h_used_percent": 0}},
		{Status: StatusDisabled, Schedulable: true, Extra: map[string]any{"codex_5h_used_percent": 0}},
		{Platform: PlatformOpenAI, Status: StatusActive, Schedulable: false, Extra: map[string]any{"codex_5h_used_percent": 0}},
		{Platform: PlatformOpenAI, Status: StatusActive, Schedulable: true, AutoPauseOnExpired: true, ExpiresAt: &expired, Extra: map[string]any{"codex_5h_used_percent": 0}},
	}

	got := summarizeGroupQuota(accounts, now)

	require.Equal(t, 2, got.AccountCount)
	require.Equal(t, 1, got.CooldownAccountCount)
	require.NotNil(t, got.Remaining5hPercent)
	require.NotNil(t, got.Remaining7dPercent)
	require.InDelta(t, 65, *got.Remaining5hPercent, 0.001)
	require.InDelta(t, 75, *got.Remaining7dPercent, 0.001)
}

func TestSummarizeGroupQuotaLeavesUnknownWindowsUnset(t *testing.T) {
	now := time.Date(2026, 9, 25, 12, 0, 0, 0, time.UTC)
	got := summarizeGroupQuota([]Account{{Platform: PlatformOpenAI, Status: StatusActive, Schedulable: true}}, now)

	require.Equal(t, 1, got.AccountCount)
	require.Nil(t, got.Remaining5hPercent)
	require.Nil(t, got.Remaining7dPercent)
}

func TestGroupQuotaExposesIndividualProviderSnapshots(t *testing.T) {
	now := time.Date(2026, 10, 10, 12, 0, 0, 0, time.UTC)
	reset5h := now.Add(128 * time.Minute)
	reset7d := now.Add(160 * time.Hour)
	expired := now.Add(-time.Minute)
	accounts := []Account{
		{ID: 11, Platform: PlatformOpenAI, Status: StatusActive, Schedulable: true,
			Name: "private@example.com", Credentials: map[string]any{"access_token": "private-token", "email": "account11@example.com"},
			Extra: map[string]any{"codex_5h_used_percent": 10, "codex_5h_reset_at": reset5h.Format(time.RFC3339), "codex_7d_used_percent": 18, "codex_7d_reset_at": reset7d.Format(time.RFC3339)}},
		{ID: 12, Platform: PlatformOpenAI, Status: StatusActive, Schedulable: true, RateLimitResetAt: &reset5h,
			Extra: map[string]any{"codex_5h_used_percent": 100, "codex_5h_reset_at": reset5h.Format(time.RFC3339)}},
		{ID: 13, Platform: PlatformOpenAI, Status: StatusDisabled,
			Extra: map[string]any{"codex_5h_used_percent": 90, "codex_5h_reset_at": expired.Format(time.RFC3339)}},
	}
	raw, err := json.Marshal(summarizeGroupQuota(accounts, now))
	require.NoError(t, err)
	var result struct {
		Accounts []struct {
			ID       int64  `json:"id"`
			Email    string `json:"email"`
			Status   string `json:"status"`
			FiveHour *struct {
				Utilization float64    `json:"utilization"`
				ResetsAt    *time.Time `json:"resets_at"`
			} `json:"five_hour"`
			SevenDay *struct {
				Utilization float64    `json:"utilization"`
				ResetsAt    *time.Time `json:"resets_at"`
			} `json:"seven_day"`
		} `json:"accounts"`
	}
	require.NoError(t, json.Unmarshal(raw, &result))
	require.Len(t, result.Accounts, 3)
	require.Equal(t, int64(11), result.Accounts[0].ID)
	require.Equal(t, "account11@example.com", result.Accounts[0].Email)
	require.NotNil(t, result.Accounts[0].FiveHour)
	require.Equal(t, 10.0, result.Accounts[0].FiveHour.Utilization)
	require.Equal(t, reset5h, *result.Accounts[0].FiveHour.ResetsAt)
	require.Equal(t, 18.0, result.Accounts[0].SevenDay.Utilization)
	require.Equal(t, reset7d, *result.Accounts[0].SevenDay.ResetsAt)
	require.Equal(t, "cooldown", result.Accounts[1].Status)
	require.Equal(t, "unavailable", result.Accounts[2].Status)
	// An expired snapshot remains a snapshot until new upstream data arrives.
	require.Equal(t, 90.0, result.Accounts[2].FiveHour.Utilization)
	require.Equal(t, expired, *result.Accounts[2].FiveHour.ResetsAt)
	require.NotContains(t, string(raw), "private@example.com")
	require.NotContains(t, string(raw), "private-token")
}

func TestSummarizeGroupQuotaExposesCachedResetCounts(t *testing.T) {

	now := time.Date(2026, 10, 10, 12, 0, 0, 0, time.UTC)
	openAIExpiry := now.Add(time.Hour).Format(time.RFC3339)
	accounts := []Account{
		{ID: 31, Platform: PlatformOpenAI, Status: StatusActive, Schedulable: true, Extra: map[string]any{
			openaiQuotaResetCreditsKey: map[string]any{
				"available_count": float64(3),
				"credits":         []any{map[string]any{"expires_at": openAIExpiry}},
			},
		}},
	}

	got := summarizeGroupQuota(accounts, now)
	require.NotNil(t, got.Accounts[0].ResetCount)
	require.Equal(t, 1, *got.Accounts[0].ResetCount)
}

func TestSummarizeGroupQuotaOmitsExpiredOpenAIResetSnapshot(t *testing.T) {
	now := time.Date(2026, 10, 10, 12, 0, 0, 0, time.UTC)
	account := Account{Platform: PlatformOpenAI, Status: StatusActive, Schedulable: true, Extra: map[string]any{
		openaiQuotaResetCreditsKey: map[string]any{
			"available_count": float64(1),
			"credits":         []any{map[string]any{"expires_at": now.Add(-time.Minute).Format(time.RFC3339)}},
		},
	}}

	got := summarizeGroupQuota([]Account{account}, now)
	require.Nil(t, got.Accounts[0].ResetCount)
}

func TestSummarizeGroupQuotaOmitsOpenAIResetSnapshotWithoutCreditDetails(t *testing.T) {
	account := Account{Platform: PlatformOpenAI, Status: StatusActive, Schedulable: true, Extra: map[string]any{
		openaiQuotaResetCreditsKey: map[string]any{"available_count": float64(2)},
	}}

	got := summarizeGroupQuota([]Account{account}, time.Now())
	require.Nil(t, got.Accounts[0].ResetCount)
}

func TestGetGroupQuotaSummaryUsesParentEmailForShadowAccount(t *testing.T) {
	parentID := int64(21)
	groupID := int64(7)
	repo := &groupQuotaRepoStub{accounts: []*Account{
		{ID: 22, ParentAccountID: &parentID, Platform: PlatformOpenAI, Status: StatusActive, Schedulable: true,
			Extra: map[string]any{"codex_5h_used_percent": 10}},
	}, parents: []*Account{{ID: 21, Credentials: map[string]any{"email": "owner@example.com"}}}}
	got, err := (&GatewayService{accountRepo: repo}).GetGroupQuotaSummary(context.Background(), groupID)
	require.NoError(t, err)
	require.Equal(t, "owner@example.com", got.Accounts[0].Email)
}
