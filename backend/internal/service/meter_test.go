package service

import (
	"context"
	"encoding/json"
	"testing"
	"time"

	"github.com/stretchr/testify/require"
)

type meterRepo struct {
	AccountRepository
	groupID  int64
	accounts []Account
}

func (r *meterRepo) ListAllWithFilters(_ context.Context, _, _, _, _ string, groupID int64, _ string) ([]Account, error) {
	r.groupID = groupID
	return r.accounts, nil
}

func TestMeterScope(t *testing.T) {
	repo := &meterRepo{}
	svc := &GatewayService{accountRepo: repo}
	group := &Group{Platform: PlatformOpenAI, Status: StatusActive}
	key := &APIKey{GroupID: &group.ID, Group: group}
	for _, id := range []int64{0, -1} {
		group.ID = id
		_, err := svc.MeterPool(context.Background(), key)
		require.ErrorIs(t, err, ErrMeterForbidden)
	}
	group.ID = 42
	group.ModelRoutingEnabled = true
	_, err := svc.MeterPool(context.Background(), key)
	require.ErrorIs(t, err, ErrMeterForbidden)
	require.Zero(t, repo.groupID)
	group.ModelRoutingEnabled = false
	repo.accounts = []Account{{ID: 3, Name: "private-name", Platform: PlatformOpenAI, Type: AccountTypeOAuth, Status: StatusActive, Schedulable: true,
		Credentials: map[string]any{"token": "private-secret"}, Extra: map[string]any{"email": "private-name@example.com", "codex_5h_used_percent": 25, "codex_7d_used_percent": 100}}}
	pool, err := svc.MeterPool(context.Background(), key)
	require.NoError(t, err)
	require.Equal(t, int64(42), repo.groupID)
	require.Len(t, pool.Accounts, 1)
	require.Equal(t, 75.0, *pool.Accounts[0].FiveHour.Remaining)
	require.Equal(t, "cooling", pool.Accounts[0].Status)
	raw, err := json.Marshal(pool)
	require.NoError(t, err)
	require.NotContains(t, string(raw), "private")
	repo.accounts[0].ParentAccountID = &group.ID
	_, err = svc.MeterPool(context.Background(), key)
	require.ErrorIs(t, err, ErrMeterForbidden)
}

func TestMeterExpiredWindow(t *testing.T) {
	extra := map[string]any{"codex_5h_used_percent": 15, "codex_usage_updated_at": "2025-01-01T00:00:00Z", "codex_5h_reset_after_seconds": 3600}
	require.Nil(t, meterQuota(extra, "5h", 300, time.Date(2025, 1, 1, 1, 0, 0, 0, time.UTC)).Remaining)
	require.Nil(t, meterQuota(extra, "7d", 10080, time.Now()).Remaining)
}

func TestBuildMeterPoolUsesRefreshedUsage(t *testing.T) {
	now := time.Now().UTC()
	account := Account{ID: 3, Platform: PlatformOpenAI, Type: AccountTypeOAuth, Status: StatusActive, Schedulable: true,
		Extra: map[string]any{"codex_5h_used_percent": 80, "codex_5h_reset_at": now.Add(-time.Hour).Format(time.RFC3339)}}
	updated := now.Add(-time.Second)
	pool := buildMeterPool([]Account{account}, map[int64]*UsageInfo{
		3: {UpdatedAt: &updated,
			FiveHour: &UsageProgress{Utilization: 25, ResetsAt: meterTestTime(now.Add(time.Hour))},
			SevenDay: &UsageProgress{Utilization: 10, ResetsAt: meterTestTime(now.Add(24 * time.Hour))}},
	}, nil, now)
	require.Equal(t, 75.0, *pool.Accounts[0].FiveHour.Remaining)
	require.Equal(t, 90.0, *pool.Accounts[0].Weekly.Remaining)
	require.NotEmpty(t, pool.Accounts[0].SyncAttemptAt)
	require.Empty(t, pool.Accounts[0].SyncError)
}

func TestBuildMeterPoolReportsSyncErrorWithoutOldQuota(t *testing.T) {
	now := time.Now().UTC()
	account := Account{ID: 3, Platform: PlatformOpenAI, Type: AccountTypeOAuth, Status: StatusActive, Schedulable: true}
	pool := buildMeterPool([]Account{account}, map[int64]*UsageInfo{
		3: {ErrorCode: "quota_refresh_failed"},
	}, nil, now)
	require.Nil(t, pool.Accounts[0].FiveHour.Remaining)
	require.Equal(t, "upstream_unavailable", pool.Accounts[0].SyncError)
}

func meterTestTime(value time.Time) *time.Time {
	return &value
}
