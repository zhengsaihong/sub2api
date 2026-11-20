package service

import (
	"context"
	"errors"
	"fmt"
	"testing"
	"time"

	"github.com/stretchr/testify/require"
)

type accountOpsBatchAccounts struct {
	AccountRepository
	items         []Account
	err           error
	waitForCancel bool
	calls         int
	ids           []int64
}

func (r *accountOpsBatchAccounts) ListAccountOpsSnapshots(ctx context.Context, ids []int64) ([]Account, error) {
	r.calls++
	r.ids = append([]int64(nil), ids...)
	if r.waitForCancel {
		<-ctx.Done()
		return r.items, ctx.Err()
	}
	return r.items, r.err
}

func accountOpsBatchBalanceAccount(id int64, balance float64) Account {
	now := time.Now()
	until := now.Add(time.Hour)
	return Account{ID: id, Name: "key", Platform: PlatformOpenAI, Type: AccountTypeAPIKey, Extra: map[string]any{
		UpstreamBillingProbeExtraKey: &UpstreamBillingProbeSnapshot{Status: "ok", Balance: &UpstreamBalanceSnapshot{
			Status: "ok", ReceivedAt: &now, FreshUntil: &until, Data: map[string]any{"remaining": balance, "unit": "USD"},
		}},
	}}
}

func TestAccountOpsBatchScanKeepsRuleOrderAcrossMetrics(t *testing.T) {
	now := time.Now()
	accounts := &accountOpsBatchAccounts{items: []Account{
		accountOpsBatchBalanceAccount(42, 2),
		{ID: 43, Platform: PlatformOpenAI, Type: AccountTypeOAuth, Extra: map[string]any{
			"codex_usage_updated_at": now, "codex_5h_used_percent": 95, "codex_5h_reset_at": now.Add(time.Hour),
		}},
		accountOpsBatchBalanceAccount(41, 8),
	}}
	repo := &opsOnceRepoStub{}
	svc := NewAccountOpsService(&accountOpsSettingsStub{}, repo, nil)
	svc.SetNotificationDependencies(accounts, nil, false, "UTC")
	cfg := defaultAccountOpsConfig()
	cfg.Enabled = true
	cfg.Groups = []AccountOpsGroup{{ID: "manual-example", Name: "shared", AccountIDs: []int64{41, 42}}}
	cfg.BalanceThresholds = []AccountOpsBalanceRule{
		{AccountID: 41, Enabled: true, Threshold: 5, Unit: "USD"},
		{AccountID: 42, Enabled: true, Threshold: 5, Unit: "USD"},
	}
	cfg.QuotaThresholds = []AccountOpsQuotaRule{{AccountID: 43, Enabled: true, ThresholdPercent: 80, Window: "5h"}}
	svc.config.Store(cfg)

	svc.scanBalances(context.Background())

	require.Equal(t, 1, accounts.calls, "balance and quota rules share one batch read")
	require.Equal(t, []int64{41, 42, 43}, accounts.ids)
	require.Len(t, repo.events, 3)
	require.Equal(t, []string{"resolved", "active", "active"}, repo.observations)
	for i, id := range []int64{41, 42, 43} {
		require.Equal(t, id, repo.events[i].AccountID)
		require.Equal(t, "account:"+fmt.Sprint(id), repo.events[i].GroupID)
	}
	require.Equal(t, 8.0, *repo.events[0].Details.Balance)
	require.Equal(t, 2.0, *repo.events[1].Details.Balance)
}

func TestAccountOpsBatchLookupFailureStillPersistsUnknown(t *testing.T) {
	for _, tc := range []struct {
		name          string
		items         []Account
		err           error
		waitForCancel bool
	}{
		{name: "partial data with error", items: []Account{accountOpsBatchBalanceAccount(41, 8)}, err: errors.New("synthetic batch failure")},
		{name: "missing account"},
		{name: "lookup timeout", items: []Account{accountOpsBatchBalanceAccount(41, 8)}, waitForCancel: true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			accounts := &accountOpsBatchAccounts{items: tc.items, err: tc.err, waitForCancel: tc.waitForCancel}
			repo := &opsLiveObservationRepo{}
			svc := NewAccountOpsService(&accountOpsSettingsStub{}, repo, nil)
			svc.thresholdLookupTimeout = time.Millisecond
			svc.SetNotificationDependencies(accounts, nil, false, "UTC")
			cfg := defaultAccountOpsConfig()
			cfg.Enabled = true
			cfg.BalanceThresholds = []AccountOpsBalanceRule{{AccountID: 41, Enabled: true, Threshold: 5, Unit: "USD"}}
			svc.config.Store(cfg)

			svc.scanBalances(context.Background())

			require.Equal(t, 1, accounts.calls)
			require.NoError(t, repo.writeErr, "the observation must use a live context after the lookup expires")
			if tc.name == "missing account" {
				require.Equal(t, []string{"invalid"}, repo.observations)
			} else {
				require.Equal(t, []string{"unknown"}, repo.observations)
			}
		})
	}
}

func TestAccountOpsBatchScanWithoutRulesDoesNotReadAccounts(t *testing.T) {
	accounts := &accountOpsBatchAccounts{}
	repo := &opsOnceRepoStub{}
	svc := NewAccountOpsService(&accountOpsSettingsStub{}, repo, nil)
	svc.SetNotificationDependencies(accounts, nil, false, "UTC")
	cfg := defaultAccountOpsConfig()
	cfg.Enabled = true
	svc.config.Store(cfg)

	svc.scanBalances(context.Background())

	require.Zero(t, accounts.calls, "an empty rule set must not become an all-account batch")
	require.Empty(t, repo.events)
}

func TestAccountOpsMissingAccountsInvalidateTheirOwnMonitors(t *testing.T) {
	accounts := &accountOpsBatchAccounts{}
	repo := &opsOnceRepoStub{}
	svc := NewAccountOpsService(&accountOpsSettingsStub{}, repo, nil)
	svc.SetNotificationDependencies(accounts, nil, false, "UTC")
	cfg := defaultAccountOpsConfig()
	cfg.Enabled = true
	cfg.Groups = []AccountOpsGroup{{ID: "manual-missing", AccountIDs: []int64{41, 42}}}
	cfg.BalanceThresholds = []AccountOpsBalanceRule{
		{AccountID: 42, Enabled: true, Threshold: 5, Unit: "USD"},
		{AccountID: 41, Enabled: true, Threshold: 5, Unit: "USD"},
	}
	svc.config.Store(cfg)
	svc.scanBalances(context.Background())
	require.Equal(t, []string{"invalid", "invalid"}, repo.observations)
	require.Len(t, repo.events, 2)
	require.Equal(t, "account:42", repo.events[0].GroupID)
	require.Equal(t, "account:41", repo.events[1].GroupID)
}
