package service

import (
	"context"
	"errors"
	"net/mail"
	"strings"
	"time"
)

const (
	twoFALoginRequestTimeout = 25 * time.Minute
	twoFAJobTTL              = 30 * time.Minute
	twoFAMaxJobs             = 32
	twoFAMaxResponseBytes    = 8 << 20 // 8 MiB
)

const (
	OpenAITwoFAJobRunning   = "running"
	OpenAITwoFAJobSucceeded = "succeeded"
	OpenAITwoFAJobFailed    = "failed"
)

// OpenAITwoFAEntry holds parsed credentials for a single login attempt.
type OpenAITwoFAEntry struct {
	Email        string
	Password     string
	MFASecret    string
	EmailCodeURL string
}

// ValidateOpenAITwoFAEntry returns a user-visible error when an entry is malformed.
func ValidateOpenAITwoFAEntry(e OpenAITwoFAEntry) error {
	email := strings.TrimSpace(e.Email)
	address, err := mail.ParseAddress(email)
	if err != nil || !strings.EqualFold(address.Address, email) || len(email) > 320 {
		return errors.New("请填写有效的邮箱地址")
	}
	password := strings.TrimSpace(e.Password)
	if password == "" || len(password) > 4096 {
		return errors.New("请填写有效的登录密码")
	}
	secret := strings.TrimSpace(e.MFASecret)
	if secret == "" || len(secret) > 4096 {
		return errors.New("请填写有效的 2FA 密钥")
	}
	if rawURL := strings.TrimSpace(e.EmailCodeURL); rawURL != "" {
		if len(rawURL) > 2048 {
			return errors.New("email code URL is too long")
		}
		if _, err := ValidateOpenAIOAuthReauthURL(rawURL); err != nil {
			return errors.New("email code URL must use HTTPS without credentials or fragments")
		}
	}
	return nil
}

// OpenAITwoFAImporter is a callback supplied by the handler to persist a credential
// after a successful login. It returns (accountID, action, err).
// action is one of "created", "updated", "skipped", "failed".
type OpenAITwoFAImporter func(ctx context.Context, index int, entry OpenAITwoFAEntry, credential map[string]any) (accountID int64, action string, err error)

// OpenAITwoFAImportJob is a stable, copyable view of one account's login and
// import pipeline for HTTP polling. Login credentials are never returned.
type OpenAITwoFAImportJob struct {
	ID             string    `json:"id"`
	Email          string    `json:"email"`
	Status         string    `json:"status"`
	Stage          string    `json:"stage,omitempty"`
	Message        string    `json:"message,omitempty"`
	Action         string    `json:"action,omitempty"`
	QueuePosition  int       `json:"queue_position,omitempty"`
	WaitingSeconds int       `json:"waiting_seconds,omitempty"`
	AccountID      int64     `json:"account_id,omitempty"`
	CreatedAt      time.Time `json:"created_at"`
}
