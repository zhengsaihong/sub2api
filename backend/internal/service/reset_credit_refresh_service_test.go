package service

import (
	"context"
	"testing"

	"github.com/stretchr/testify/require"
)

type resetCreditRefreshRepo struct {
	AccountRepository
	accounts []Account
}

func (r *resetCreditRefreshRepo) ListAllWithFilters(context.Context, string, string, string, string, int64, string) ([]Account, error) {
	return r.accounts, nil
}

type resetCreditRefreshOpenAIFake struct {
	queried []int64
	cached  []int64
}

func (s *resetCreditRefreshOpenAIFake) QueryUsage(context.Context, int64) (*OpenAIQuotaUsage, error) {
	return &OpenAIQuotaUsage{RateLimitResetCredits: &OpenAIRateLimitResetCredits{AvailableCount: 2}}, nil
}

func (s *resetCreditRefreshOpenAIFake) CacheResetCreditsSnapshot(_ context.Context, accountID int64, _ *OpenAIRateLimitResetCredits) error {
	s.cached = append(s.cached, accountID)
	return nil
}

func TestResetCreditRefreshRefreshesActiveOAuthProviders(t *testing.T) {
	repo := &resetCreditRefreshRepo{accounts: []Account{
		{ID: 11, Platform: PlatformOpenAI, Type: AccountTypeOAuth, Status: StatusActive},
		{ID: 13, Platform: PlatformOpenAI, Type: AccountTypeAPIKey, Status: StatusActive},
	}}
	openAI := &resetCreditRefreshOpenAIFake{}
	service := NewOpenAIResetCreditRefreshService(repo, openAI, nil)

	service.refreshOnce(context.Background())

	require.Equal(t, []int64{11}, openAI.cached)
}
