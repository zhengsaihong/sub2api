//go:build integration

package repository

import (
	"context"
	"encoding/json"
	"testing"
	"time"

	"github.com/Wei-Shaw/sub2api/internal/service"
	"github.com/stretchr/testify/require"
)

func TestAccountOpsSameNameRouteSnapshots(t *testing.T) {
	ctx := context.Background()
	var dialog, image, channel, first, second int64
	rowID := func(query string, args ...any) int64 {
		t.Helper()
		var id int64
		require.NoError(t, integrationDB.QueryRowContext(ctx, query, args...).Scan(&id))
		return id
	}
	exec := func(query string, args ...any) {
		t.Helper()
		_, err := integrationDB.ExecContext(ctx, query, args...)
		require.NoError(t, err)
	}
	dialog = rowID("INSERT INTO groups(name) VALUES('A-dialog') RETURNING id")
	defer exec("DELETE FROM groups WHERE id=$1", dialog)
	image = rowID("INSERT INTO groups(name) VALUES('B-image') RETURNING id")
	defer exec("DELETE FROM groups WHERE id=$1", image)
	channel = rowID("INSERT INTO channels(name) VALUES('Production') RETURNING id")
	defer exec("DELETE FROM channels WHERE id=$1", channel)
	exec("INSERT INTO channel_groups(channel_id,group_id) VALUES($1,$2)", channel, dialog)
	const account = "INSERT INTO accounts(name,platform,type) VALUES('same-name',$1,'apikey') RETURNING id"
	first = rowID(account, "openai")
	defer cleanupOnce(t, first)
	second = rowID(account, "grok")
	defer cleanupOnce(t, second)
	exec("INSERT INTO account_groups(account_id,group_id) VALUES($1,$2),($1,$3),($4,$3)", first, dialog, image, second)

	repo := NewAccountOpsRepository(integrationDB).(*accountOpsRepository)
	now := time.Now()
	event := service.AccountOpsEvent{AccountID: first, AccountName: "same-name", Kind: "quota_threshold", Criteria: "rule"}
	require.NoError(t, repo.ObserveThreshold(ctx, event, "active", now, true, true))
	require.NoError(t, repo.Record(ctx, service.AccountOpsEvent{AccountID: second, AccountName: "same-name", Kind: "balance_low"}))
	exec("DELETE FROM account_groups WHERE account_id=$1", first)
	require.NoError(t, repo.ObserveThreshold(ctx, event, "resolved", now.Add(time.Second), true, true))
	require.NoError(t, repo.ObserveThreshold(ctx, event, "resolved", now.Add(time.Minute), true, true))

	items, err := repo.List(ctx, 0, 100)
	require.NoError(t, err)
	got := map[string]string{}
	for _, item := range items {
		if item.AccountID == first || item.AccountID == second {
			require.Equal(t, "same-name", item.AccountName)
			require.NotNil(t, item.Details)
			got[item.Kind+item.Phase] = item.Details.AccountRoute
		}
	}
	require.Equal(t, map[string]string{
		"quota_thresholdalert":    "openai · Production / A-dialog、B-image",
		"quota_thresholdrecovery": "openai",
		"balance_low":             "grok · B-image",
	}, got)
}

func TestAccountOpsDeliveryNamesRoundTripAndExplicitReset(t *testing.T) {
	ctx := context.Background()
	for _, kind := range []string{"balance_low", "balance_threshold"} {
		t.Run(kind, func(t *testing.T) {
			var id int64
			require.NoError(t, integrationDB.QueryRowContext(ctx, `INSERT INTO accounts(name,platform,type,status,schedulable) VALUES('channel-name-fixture','openai','apikey','active',true) RETURNING id`).Scan(&id))
			defer cleanupOnce(t, id)
			repo := NewAccountOpsRepository(integrationDB).(*accountOpsRepository)
			event := service.AccountOpsEvent{AccountID: id, Kind: kind, Criteria: "name-rule"}
			if kind == "balance_threshold" {
				require.NoError(t, repo.ObserveThreshold(ctx, event, "active", time.Now(), true, true))
			} else {
				require.NoError(t, repo.Record(ctx, event))
			}
			claimed, err := repo.Claim(ctx)
			require.NoError(t, err)
			require.NotNil(t, claimed)
			var delivery service.AccountOpsDelivery
			require.NoError(t, json.Unmarshal([]byte(`{"provider":"email","name":"原值班邮箱","status":"failed","attempts":1}`), &delivery))
			owned, err := repo.SaveDelivery(ctx, claimed, "email:stable-identity", delivery)
			require.NoError(t, err)
			require.True(t, owned)
			require.NoError(t, repo.Complete(ctx, claimed, "failed", 0))
			retry, err := repo.Claim(ctx)
			require.NoError(t, err)
			require.NotNil(t, retry)
			raw, err := json.Marshal(retry.Deliveries["email:stable-identity"])
			require.NoError(t, err)
			require.Contains(t, string(raw), `"name":"原值班邮箱"`)
			require.NoError(t, json.Unmarshal([]byte(`{"provider":"email","name":"","status":"sent","attempts":2}`), &delivery))
			owned, err = repo.SaveDelivery(ctx, retry, "email:stable-identity", delivery)
			require.NoError(t, err)
			require.True(t, owned)
			require.NoError(t, repo.Complete(ctx, retry, "sent", time.Hour))
			items, err := repo.List(ctx, 0, 100)
			require.NoError(t, err)
			found := false
			for _, item := range items {
				if item.AccountID != id {
					continue
				}
				found = true
				raw, err := json.Marshal(item.Deliveries["email:stable-identity"])
				require.NoError(t, err)
				require.Contains(t, string(raw), `"provider":"email"`)
				require.Contains(t, string(raw), `"name":""`)
				require.NotContains(t, string(raw), "原值班邮箱")
			}
			require.True(t, found)
		})
	}
}
