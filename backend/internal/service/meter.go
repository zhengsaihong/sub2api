package service

import (
	"context"
	"errors"
	"fmt"
	"math"
	"sort"
	"strconv"
	"time"
)

var ErrMeterForbidden = errors.New("key has no dedicated OpenAI account pool")

type MeterPool struct {
	Name           string         `json:"name"`
	PurchasedCount int            `json:"purchasedCount"`
	UpdatedAt      string         `json:"updatedAt,omitempty"`
	Accounts       []meterAccount `json:"accounts"`
}

// Only display fields may cross the customer API boundary.
type meterAccount struct {
	ID            string      `json:"id"`
	Label         string      `json:"label"`
	Status        string      `json:"status"`
	FiveHour      meterWindow `json:"fiveHour"`
	Weekly        meterWindow `json:"weekly"`
	UpdatedAt     string      `json:"updatedAt,omitempty"`
	ResetCount    *int        `json:"resetCount"`
	SyncError     string      `json:"syncError,omitempty"`
	SyncAttemptAt string      `json:"syncAttemptAt,omitempty"`
}

type meterWindow struct {
	Remaining *float64 `json:"remainingPercent"`
	ResetAt   string   `json:"resetAt,omitempty"`
}

func (s *GatewayService) MeterPool(ctx context.Context, key *APIKey) (*MeterPool, error) {
	accounts, err := s.meterAccounts(ctx, key)
	if err != nil {
		return nil, err
	}
	return buildMeterPool(accounts, nil, nil, time.Now()), nil
}

// RefreshMeterPool refreshes stale OpenAI quota snapshots before building the
// customer-facing pool. AccountUsageService keeps its existing probe cache, so
// repeated manual refreshes do not necessarily contact OpenAI.
func (s *GatewayService) RefreshMeterPool(ctx context.Context, key *APIKey, usageService *AccountUsageService) (*MeterPool, error) {
	if usageService == nil {
		return nil, errors.New("account usage service is not configured")
	}
	accounts, err := s.meterAccounts(ctx, key)
	if err != nil {
		return nil, err
	}
	ids := make([]int64, 0, len(accounts))
	for i := range accounts {
		ids = append(ids, accounts[i].ID)
	}
	usageByAccount, errorsByAccount, err := usageService.GetUsageBatch(ctx, ids, false)
	if err != nil {
		return nil, err
	}
	return buildMeterPool(accounts, usageByAccount, errorsByAccount, time.Now()), nil
}

func (s *GatewayService) meterAccounts(ctx context.Context, key *APIKey) ([]Account, error) {
	g := key.Group
	// A zero group ID would disable filtering in ListAllWithFilters.
	if key.GroupID == nil || *key.GroupID <= 0 || g == nil || g.ID != *key.GroupID || !g.IsActive() ||
		g.Platform != PlatformOpenAI || g.ModelRoutingEnabled || g.FallbackGroupID != nil || g.FallbackGroupIDOnInvalidRequest != nil {
		return nil, ErrMeterForbidden
	}
	accounts, err := s.accountRepo.ListAllWithFilters(ctx, "", "", "", "", g.ID, "")
	if err != nil {
		return nil, err
	}
	sort.Slice(accounts, func(i, j int) bool { return accounts[i].ID < accounts[j].ID })
	for i := range accounts {
		if !accounts[i].IsOpenAIOAuth() || accounts[i].IsShadow() {
			return nil, ErrMeterForbidden
		}
	}
	return accounts, nil
}

func buildMeterPool(accounts []Account, usageByAccount map[int64]*UsageInfo, errorsByAccount map[int64]string, now time.Time) *MeterPool {
	pool := &MeterPool{Name: "我的账号包", PurchasedCount: len(accounts), Accounts: make([]meterAccount, 0, len(accounts))}
	for i := range accounts {
		a := &accounts[i]
		item := meterAccount{ID: strconv.FormatInt(a.ID, 10), Label: fmt.Sprintf("账号 %02d", i+1), Status: "available",
			FiveHour: meterQuota(a.Extra, "5h", 300, now), Weekly: meterQuota(a.Extra, "7d", 10080, now), ResetCount: meterResetCount(a.Extra, now)}
		if usage := usageByAccount[a.ID]; usage != nil {
			item.FiveHour = meterWindowFromUsage(usage.FiveHour, now)
			item.Weekly = meterWindowFromUsage(usage.SevenDay, now)
			item.SyncError = meterSyncError(usage.ErrorCode)
			if usage.UpdatedAt != nil {
				item.UpdatedAt = usage.UpdatedAt.UTC().Format(time.RFC3339)
			}
		}
		if message := errorsByAccount[a.ID]; message != "" {
			item.SyncError = "internal_error"
		}
		if len(usageByAccount) > 0 || len(errorsByAccount) > 0 {
			item.SyncAttemptAt = now.UTC().Format(time.RFC3339)
		}
		if t, err := parseTime(a.GetExtraString("codex_usage_updated_at")); err == nil {
			if item.UpdatedAt == "" {
				item.UpdatedAt = t.UTC().Format(time.RFC3339)
			}
		}
		if item.UpdatedAt != "" && (pool.UpdatedAt == "" || item.UpdatedAt < pool.UpdatedAt) {
			pool.UpdatedAt = item.UpdatedAt
		}
		if !a.IsActive() || !a.Schedulable || (a.AutoPauseOnExpired && a.ExpiresAt != nil && !now.Before(*a.ExpiresAt)) {
			item.Status = "unavailable"
		} else if !a.IsSchedulable() || (item.FiveHour.Remaining != nil && *item.FiveHour.Remaining == 0) || (item.Weekly.Remaining != nil && *item.Weekly.Remaining == 0) {
			item.Status = "cooling"
		}
		pool.Accounts = append(pool.Accounts, item)
	}
	return pool
}

func meterWindowFromUsage(progress *UsageProgress, now time.Time) meterWindow {
	if progress == nil || progress.UtilizationUnknown || progress.ResetsAt == nil || !progress.ResetsAt.After(now) {
		return meterWindow{}
	}
	remaining := math.Max(0, 100-progress.Utilization)
	return meterWindow{Remaining: &remaining, ResetAt: progress.ResetsAt.UTC().Format(time.RFC3339)}
}

func meterSyncError(code string) string {
	switch code {
	case "unauthenticated", "access_token_expired":
		return "authentication"
	case "forbidden":
		return "forbidden"
	case "rate_limited":
		return "rate_limited"
	case "network_error":
		return "network"
	case "quota_refresh_failed":
		return "upstream_unavailable"
	default:
		return ""
	}
}

func meterQuota(extra map[string]any, window string, minutes int, now time.Time) meterWindow {
	var result meterWindow
	if duration := parseExtraInt(extra["codex_"+window+"_window_minutes"]); duration > 0 && duration != minutes {
		return result
	}
	if reset, ok := openAICodexWindowResetAt(extra, window); ok {
		result.ResetAt = reset.UTC().Format(time.RFC3339)
		if !reset.After(now) {
			return result
		}
	}
	if used, ok := resolveAccountExtraNumber(extra, "codex_"+window+"_used_percent"); ok && used >= 0 && !math.IsInf(used, 0) {
		remaining := math.Max(0, 100-used)
		result.Remaining = &remaining
	}
	return result
}

func meterResetCount(extra map[string]any, now time.Time) *int {
	snapshot, _ := extra[openaiQuotaResetCreditsKey].(map[string]any)
	declared, ok := resolveAccountExtraNumber(snapshot, "available_count")
	if !ok || declared < 0 || declared > 9999 || math.Trunc(declared) != declared {
		return nil
	}
	credits, _ := snapshot["credits"].([]any)
	available := 0
	for _, v := range credits {
		credit, _ := v.(map[string]any)
		expiry, _ := credit["expires_at"].(string)
		if t, err := parseTime(expiry); err == nil && t.After(now) {
			available++
		}
	}
	if declared > 0 && available == 0 {
		return nil
	}
	count := min(available, int(declared))
	return &count
}
