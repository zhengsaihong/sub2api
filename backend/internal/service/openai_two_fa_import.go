package service

import (
	"context"
	"errors"
	"fmt"
	"strings"
	"time"
)

const (
	twoFALoginRequestTimeout = 25 * time.Minute
	twoFABatchTTL            = 2 * time.Hour
	twoFAMaxEntries          = 100
	twoFAMaxConcurrent       = 3
	twoFAMaxResponseBytes    = 8 << 20 // 8 MiB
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
	if !strings.Contains(e.Email, "@") || len(e.Email) < 5 {
		return errors.New("invalid email address")
	}
	if strings.TrimSpace(e.Password) == "" {
		return errors.New("password required")
	}
	if strings.TrimSpace(e.MFASecret) == "" {
		return errors.New("TOTP secret required")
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

// ParseOpenAITwoFALines parses "email----password----totp" entries and an
// optional fourth email-code URL field.
// Lines are separated by newlines; separator may be "----" or ",".
// Duplicate emails and malformed lines are rejected.
func ParseOpenAITwoFALines(content string) ([]OpenAITwoFAEntry, error) {
	var entries []OpenAITwoFAEntry
	seen := make(map[string]bool)
	for lineNum, raw := range strings.Split(strings.TrimSpace(content), "\n") {
		line := strings.TrimSpace(raw)
		if line == "" {
			continue
		}
		sep := "----"
		if !strings.Contains(line, sep) {
			sep = ","
		}
		parts := strings.SplitN(line, sep, 4)
		if len(parts) < 3 || len(parts) > 4 {
			return nil, fmt.Errorf("line %d: expected format email----password----totp_secret[----email_code_url]", lineNum+1)
		}
		e := OpenAITwoFAEntry{
			Email:        strings.ToLower(strings.TrimSpace(parts[0])),
			Password:     strings.TrimSpace(parts[1]),
			MFASecret:    strings.TrimSpace(parts[2]),
			EmailCodeURL: "",
		}
		if len(parts) == 4 {
			e.EmailCodeURL = strings.TrimSpace(parts[3])
		}
		if err := ValidateOpenAITwoFAEntry(e); err != nil {
			return nil, fmt.Errorf("line %d (%s): %w", lineNum+1, e.Email, err)
		}
		if seen[e.Email] {
			return nil, fmt.Errorf("line %d: duplicate email %s", lineNum+1, e.Email)
		}
		seen[e.Email] = true
		entries = append(entries, e)
	}
	if len(entries) == 0 {
		return nil, errors.New("no valid entries found")
	}
	if len(entries) > twoFAMaxEntries {
		return nil, fmt.Errorf("batch too large: maximum %d entries", twoFAMaxEntries)
	}
	return entries, nil
}

// OpenAITwoFATaskStatus represents per-entry states visible to the frontend.
type OpenAITwoFATaskStatus string

const (
	TwoFAStatusWaiting      OpenAITwoFATaskStatus = "waiting"
	TwoFAStatusLoggingIn    OpenAITwoFATaskStatus = "logging_in"
	TwoFAStatusImporting    OpenAITwoFATaskStatus = "importing"
	TwoFAStatusDone         OpenAITwoFATaskStatus = "done"
	TwoFAStatusSkipped      OpenAITwoFATaskStatus = "skipped"
	TwoFAStatusFailed       OpenAITwoFATaskStatus = "failed"
	TwoFAStatusImportFailed OpenAITwoFATaskStatus = "import_failed"
)

// OpenAITwoFAImporter is a callback supplied by the handler to persist a credential
// after a successful login. It returns (accountID, action, err).
// action is one of "created", "updated", "skipped", "failed".
type OpenAITwoFAImporter func(ctx context.Context, index int, entry OpenAITwoFAEntry, credential map[string]any) (accountID int64, action string, err error)

// OpenAITwoFABatchSnapshot is a stable, copyable view of batch state for HTTP responses.
type OpenAITwoFABatchSnapshot struct {
	ID        string                    `json:"id"`
	Status    string                    `json:"status"`
	Tasks     []OpenAITwoFATaskSnapshot `json:"tasks"`
	CreatedAt time.Time                 `json:"created_at"`
}

// OpenAITwoFATaskSnapshot holds per-entry status.
type OpenAITwoFATaskSnapshot struct {
	Index     int                   `json:"index"`
	Email     string                `json:"email"`
	Status    OpenAITwoFATaskStatus `json:"status"`
	Message   string                `json:"message,omitempty"`
	AccountID int64                 `json:"account_id,omitempty"`
}
