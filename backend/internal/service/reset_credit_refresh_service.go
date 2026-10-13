package service

import (
	"context"
	"log/slog"
	"sync"
	"time"

	"github.com/google/uuid"
)

const (
	resetCreditRefreshInterval = 24 * time.Hour
	resetCreditRefreshLockKey  = "jobs:reset-credit-refresh"
)

type resetCreditRefreshOpenAI interface {
	QueryUsage(context.Context, int64) (*OpenAIQuotaUsage, error)
	CacheResetCreditsSnapshot(context.Context, int64, *OpenAIRateLimitResetCredits) error
}

// OpenAIResetCreditRefreshService keeps the sanitized reset-credit snapshots current
// for the public key-usage page without making public requests call upstreams.
type OpenAIResetCreditRefreshService struct {
	accountRepo AccountRepository
	openAI      resetCreditRefreshOpenAI
	leaderLock  LeaderLockCache
	owner       string

	ctx    context.Context
	cancel context.CancelFunc
	start  sync.Once
	stop   sync.Once
	wg     sync.WaitGroup
}

func NewOpenAIResetCreditRefreshService(accountRepo AccountRepository, openAI resetCreditRefreshOpenAI, leaderLock LeaderLockCache) *OpenAIResetCreditRefreshService {
	ctx, cancel := context.WithCancel(context.Background())
	return &OpenAIResetCreditRefreshService{
		accountRepo: accountRepo,
		openAI:      openAI,
		leaderLock:  leaderLock,
		owner:       uuid.NewString(),
		ctx:         ctx,
		cancel:      cancel,
	}
}

func (s *OpenAIResetCreditRefreshService) Start() {
	if s == nil || s.accountRepo == nil || s.openAI == nil {
		return
	}
	s.start.Do(func() {
		s.wg.Add(1)
		go s.run()
	})
}

func (s *OpenAIResetCreditRefreshService) Stop() {
	if s == nil {
		return
	}
	s.stop.Do(func() {
		s.cancel()
		s.wg.Wait()
	})
}

func (s *OpenAIResetCreditRefreshService) run() {
	defer s.wg.Done()
	timer := time.NewTimer(10 * time.Second)
	defer timer.Stop()
	select {
	case <-s.ctx.Done():
		return
	case <-timer.C:
		s.refreshOnce(s.ctx)
	}
	ticker := time.NewTicker(resetCreditRefreshInterval)
	defer ticker.Stop()
	for {
		select {
		case <-s.ctx.Done():
			return
		case <-ticker.C:
			s.refreshOnce(s.ctx)
		}
	}
}

func (s *OpenAIResetCreditRefreshService) refreshOnce(ctx context.Context) {
	release, acquired := s.acquireLock(ctx)
	if !acquired {
		return
	}
	defer release()

	accounts, err := s.accountRepo.ListAllWithFilters(ctx, PlatformOpenAI, AccountTypeOAuth, "", "", 0, "")
	if err != nil {
		slog.Warn("reset_credit_refresh_list_failed", "error", err)
		return
	}
	for _, account := range accounts {
		if account.Platform != PlatformOpenAI || account.Type != AccountTypeOAuth {
			continue
		}
		accountCtx, cancel := context.WithTimeout(ctx, 30*time.Second)
		s.refreshAccount(accountCtx, account)
		cancel()
	}
}

func (s *OpenAIResetCreditRefreshService) refreshAccount(ctx context.Context, account Account) {
	usage, err := s.openAI.QueryUsage(ctx, account.ID)
	if err != nil {
		slog.Warn("openai_reset_credit_refresh_query_failed", "account_id", account.ID, "error", err)
		return
	}
	if usage == nil || usage.RateLimitResetCredits == nil {
		return
	}
	if err := s.openAI.CacheResetCreditsSnapshot(ctx, account.ID, usage.RateLimitResetCredits); err != nil {
		slog.Warn("openai_reset_credit_refresh_cache_failed", "account_id", account.ID, "error", err)
	}
}

func (s *OpenAIResetCreditRefreshService) acquireLock(ctx context.Context) (func(), bool) {
	if s.leaderLock == nil {
		return func() {}, true
	}
	ok, err := s.leaderLock.TryAcquireLeaderLock(ctx, resetCreditRefreshLockKey, s.owner, 10*time.Minute)
	if err != nil || !ok {
		return nil, false
	}
	return func() {
		releaseCtx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
		defer cancel()
		_ = s.leaderLock.ReleaseLeaderLock(releaseCtx, resetCreditRefreshLockKey, s.owner)
	}, true
}
