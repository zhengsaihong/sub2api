package service

import (
	"context"
	"encoding/json"
	"testing"

	"github.com/stretchr/testify/require"
)

type accountOpsGroupPersistenceSettings struct {
	accountOpsSettingsStub
	writes int
}

func (s *accountOpsGroupPersistenceSettings) Set(ctx context.Context, key, value string) error {
	s.writes++
	return s.accountOpsSettingsStub.Set(ctx, key, value)
}

type accountOpsGroupPersistenceAccounts struct {
	accountOpsGroupAccounts
	reads int
	lists int
}

func (r *accountOpsGroupPersistenceAccounts) GetByID(ctx context.Context, id int64) (*Account, error) {
	r.reads++
	return r.accountOpsGroupAccounts.GetByID(ctx, id)
}

func (r *accountOpsGroupPersistenceAccounts) ListAllWithFilters(ctx context.Context, platform, accountType, status, search string, groupID int64, privacyMode string) ([]Account, error) {
	r.lists++
	return r.accountOpsGroupAccounts.ListAllWithFilters(ctx, platform, accountType, status, search, groupID, privacyMode)
}

func TestAccountOpsEnsureGroupsDoesNotRewritePersistedEmptyUngroupedAccounts(t *testing.T) {
	ctx := context.Background()
	accounts := &accountOpsGroupPersistenceAccounts{accountOpsGroupAccounts: accountOpsGroupAccounts{items: map[int64]*Account{
		1: {ID: 1, Name: "key", Type: AccountTypeAPIKey, Platform: PlatformOpenAI, Credentials: map[string]any{"base_url": "https://example.com/v1"}},
	}}}
	settings := &accountOpsGroupPersistenceSettings{}
	svc := NewAccountOpsService(settings, &accountOpsRepoStub{}, nil)
	svc.SetNotificationDependencies(accounts, nil, false, "UTC")
	cfg := defaultAccountOpsConfig()
	cfg.BalanceThresholds = []AccountOpsBalanceRule{{AccountID: 1, Enabled: true, Threshold: 5, Unit: "USD"}}
	require.NoError(t, svc.SaveConfig(ctx, cfg))
	first, err := svc.ensureManualAccountOpsGroups(ctx)
	require.NoError(t, err)
	require.Len(t, first.Groups, 1)
	require.Equal(t, []int64{1}, first.Groups[0].AccountIDs)

	// Exercise the actual JSON persistence boundary: omitempty removes an empty
	// ungrouped list, so loading the saved config produces a nil slice again.
	var persisted map[string]json.RawMessage
	require.NoError(t, json.Unmarshal([]byte(settings.raw), &persisted))
	require.NotContains(t, persisted, "ungrouped_account_ids")
	raw, writes, reads := settings.raw, settings.writes, accounts.reads
	svc = NewAccountOpsService(settings, &accountOpsRepoStub{}, nil)
	svc.SetNotificationDependencies(accounts, nil, false, "UTC")
	for range 3 {
		got, err := svc.ensureManualAccountOpsGroups(ctx)
		require.NoError(t, err)
		require.Equal(t, first.Groups, got.Groups)
		require.Equal(t, first.BalanceThresholds, got.BalanceThresholds)
	}
	require.Equal(t, writes, settings.writes, "unchanged groups must not rewrite the persisted JSON")
	require.Equal(t, reads, accounts.reads, "unchanged groups must not revalidate every rule account")
	require.Equal(t, raw, settings.raw)
}

func TestAccountOpsThresholdAccountsReusesGroupAccountRead(t *testing.T) {
	accounts := &accountOpsGroupPersistenceAccounts{accountOpsGroupAccounts: accountOpsGroupAccounts{items: map[int64]*Account{
		1: {ID: 1, Name: "key", Type: AccountTypeAPIKey, Platform: PlatformOpenAI, Credentials: map[string]any{"base_url": "https://example.com/v1"}},
	}}}
	svc := NewAccountOpsService(&accountOpsSettingsStub{}, &accountOpsRepoStub{}, nil)
	svc.SetNotificationDependencies(accounts, nil, false, "UTC")
	items, err := svc.ThresholdAccounts(context.Background())
	require.NoError(t, err)
	require.Len(t, items, 1)
	require.NotEmpty(t, items[0].GroupID)
	require.Len(t, svc.currentConfig().Groups, 1)
	require.Equal(t, 2, accounts.lists, "initial group persistence requires a fresh account snapshot")

	_, err = svc.ThresholdAccounts(context.Background())
	require.NoError(t, err)
	require.Equal(t, 3, accounts.lists, "unchanged groups reuse the account list loaded for the page")
}
