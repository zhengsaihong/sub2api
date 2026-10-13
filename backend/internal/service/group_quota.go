package service

import (
	"context"
	"encoding/json"
	"sort"
	"time"
)

// GroupQuotaWindow contains the recorded provider usage for one window.
type GroupQuotaWindow struct {
	Utilization float64    `json:"utilization"`
	ResetsAt    *time.Time `json:"resets_at"`
}

// GroupQuotaAccount exposes the account email, availability and provider usage.
type GroupQuotaAccount struct {
	ID         int64             `json:"id"`
	Email      string            `json:"email"`
	Status     string            `json:"status"`
	ResetCount *int              `json:"reset_count,omitempty"`
	FiveHour   *GroupQuotaWindow `json:"five_hour"`
	SevenDay   *GroupQuotaWindow `json:"seven_day"`
}

// GroupQuotaSummary is the quota visible to one authenticated API-key group.
type GroupQuotaSummary struct {
	Accounts             []GroupQuotaAccount `json:"accounts"`
	GroupID              int64               `json:"group_id"`
	AccountCount         int                 `json:"account_count"`
	CooldownAccountCount int                 `json:"cooldown_account_count"`
	Remaining5hPercent   *float64            `json:"remaining_5h_percent,omitempty"`
	Remaining7dPercent   *float64            `json:"remaining_7d_percent,omitempty"`
}

// GetGroupQuotaSummary reads the latest persisted account quota snapshots for a group.
func (s *GatewayService) GetGroupQuotaSummary(ctx context.Context, groupID int64) (GroupQuotaSummary, error) {
	if s == nil || s.accountRepo == nil || groupID <= 0 {
		return GroupQuotaSummary{}, ErrAccountNotFound
	}
	accounts, err := s.accountRepo.ListAllWithFilters(ctx, PlatformOpenAI, "", "", "", groupID, "")
	if err != nil {
		return GroupQuotaSummary{}, err
	}
	parentIDs := make([]int64, 0)
	for _, account := range accounts {
		if account.ParentAccountID != nil {
			parentIDs = append(parentIDs, *account.ParentAccountID)
		}
	}
	if len(parentIDs) > 0 {
		if parents, parentErr := s.accountRepo.GetByIDs(ctx, parentIDs); parentErr == nil {
			parentEmails := make(map[int64]string, len(parents))
			for _, parent := range parents {
				if parent == nil {
					continue
				}
				parentEmails[parent.ID] = firstStringValue(parent.Extra, "email_address", "email")
				if parentEmails[parent.ID] == "" {
					parentEmails[parent.ID] = parent.GetCredential("email")
				}
			}
			for i := range accounts {
				if accounts[i].ParentAccountID == nil || firstStringValue(accounts[i].Extra, "email_address", "email") != "" || accounts[i].GetCredential("email") != "" {
					continue
				}
				if email := parentEmails[*accounts[i].ParentAccountID]; email != "" {
					if accounts[i].Extra == nil {
						accounts[i].Extra = make(map[string]any)
					}
					accounts[i].Extra["email"] = email
				}
			}
		}
	}
	sort.Slice(accounts, func(i, j int) bool { return accounts[i].ID < accounts[j].ID })
	summary := summarizeGroupQuota(accounts, time.Now())
	summary.GroupID = groupID
	return summary, nil
}

func summarizeGroupQuota(accounts []Account, now time.Time) GroupQuotaSummary {
	var remaining5h, remaining7d float64
	var known5h, known7d int
	summary := GroupQuotaSummary{Accounts: make([]GroupQuotaAccount, 0, len(accounts))}
	for _, account := range accounts {
		status := "available"
		if !isGroupQuotaAccount(account, now) {
			status = "unavailable"
		} else if account.RateLimitResetAt != nil && now.Before(*account.RateLimitResetAt) {
			status = "cooldown"
		}
		email := firstStringValue(account.Extra, "email_address", "email")
		if email == "" {
			email = account.GetCredential("email")
		}
		snapshot := GroupQuotaAccount{
			ID: account.ID, Email: email, Status: status,
			ResetCount: accountResetCount(account, now),
			FiveHour:   accountQuotaSnapshot(account, "5h", now),
			SevenDay:   accountQuotaSnapshot(account, "7d", now),
		}
		summary.Accounts = append(summary.Accounts, snapshot)
		if !isGroupQuotaAccount(account, now) {
			continue
		}
		summary.AccountCount++
		if account.RateLimitResetAt != nil && now.Before(*account.RateLimitResetAt) {
			summary.CooldownAccountCount++
		}
		if snapshot.FiveHour != nil {
			remaining5h += remainingQuotaPercent(snapshot.FiveHour.Utilization)
			known5h++
		}
		if snapshot.SevenDay != nil {
			remaining7d += remainingQuotaPercent(snapshot.SevenDay.Utilization)
			known7d++
		}
	}
	if known5h > 0 {
		remaining5h /= float64(known5h)
		summary.Remaining5hPercent = &remaining5h
	}
	if known7d > 0 {
		remaining7d /= float64(known7d)
		summary.Remaining7dPercent = &remaining7d
	}
	return summary
}

func accountResetCount(account Account, now time.Time) *int {
	key := ""
	switch account.Platform {
	case PlatformOpenAI:
		key = openaiQuotaResetCreditsKey
	default:
		return nil
	}
	raw, ok := account.Extra[key]
	if !ok || raw == nil {
		return nil
	}
	var snapshot struct {
		AvailableCount *int `json:"available_count"`
		Credits        []struct {
			ExpiresAt string `json:"expires_at"`
		} `json:"credits"`
	}
	encoded, err := json.Marshal(raw)
	if err != nil || json.Unmarshal(encoded, &snapshot) != nil || snapshot.AvailableCount == nil || *snapshot.AvailableCount < 0 {
		return nil
	}
	count := *snapshot.AvailableCount
	if account.Platform == PlatformOpenAI && snapshot.Credits != nil {
		validCredits := 0
		for _, credit := range snapshot.Credits {
			if credit.ExpiresAt == "" {
				validCredits++
				continue
			}
			expiresAt, parseErr := time.Parse(time.RFC3339, credit.ExpiresAt)
			if parseErr != nil || now.Before(expiresAt) {
				validCredits++
			}
		}
		if count > 0 && validCredits == 0 {
			return nil
		}
		if count > validCredits {
			count = validCredits
		}
	} else if account.Platform == PlatformOpenAI && count > 0 {
		return nil
	}
	return &count
}

func isGroupQuotaAccount(account Account, now time.Time) bool {
	if account.Status != StatusActive || !account.Schedulable {
		return false
	}
	if account.AutoPauseOnExpired && account.ExpiresAt != nil && !now.Before(*account.ExpiresAt) {
		return false
	}
	if account.TempUnschedulableUntil != nil && now.Before(*account.TempUnschedulableUntil) {
		return false
	}
	return true
}

func remainingQuotaPercent(used float64) float64 {
	if used < 0 {
		used = 0
	}
	if used > 100 {
		used = 100
	}
	return 100 - used
}

// accountQuotaSnapshot keeps the recorded utilization, including expired snapshots;
// the UI shows an expired reset as pending until upstream supplies a fresh value.
func accountQuotaSnapshot(account Account, window string, now time.Time) *GroupQuotaWindow {
	switch account.Platform {
	case PlatformOpenAI:
		progress := buildCodexUsageProgressFromExtra(account.Extra, window, now)
		if progress == nil {
			return nil
		}
		resetAt := progress.ResetsAt
		if account.Extra["codex_"+window+"_reset_at"] == nil && account.Extra["codex_usage_updated_at"] == nil {
			resetAt = nil
		}
		return &GroupQuotaWindow{
			Utilization: parseExtraFloat64(account.Extra["codex_"+window+"_used_percent"]),
			ResetsAt:    resetAt,
		}
	default:
		return nil
	}
}
