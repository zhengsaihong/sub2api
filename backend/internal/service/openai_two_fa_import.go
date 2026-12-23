package service

import (
	"context"
	"encoding/json"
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

const (
	OpenAITwoFAAuthModePassword2FA = "password_2fa"
	OpenAITwoFAAuthModeEmailOTP    = "email_otp"
)

// OpenAITwoFAEntry holds one normalized account record.
type OpenAITwoFAEntry struct {
	Email        string
	Password     string
	MFASecret    string
	EmailCodeURL string
	AuthMode     string
}

func ValidateOpenAITwoFAEntry(e OpenAITwoFAEntry) error {
	_, err := NormalizeOpenAITwoFAEntry(e)
	return err
}

// NormalizeOpenAITwoFAEntry applies the same automatic mode selection as
// Session Studio: a password + 2FA record uses password_2fa, while an
// email-only record with a mailbox URL uses email_otp.
func NormalizeOpenAITwoFAEntry(e OpenAITwoFAEntry) (OpenAITwoFAEntry, error) {
	e.Email = strings.ToLower(strings.TrimSpace(e.Email))
	e.Password = strings.TrimSpace(e.Password)
	e.MFASecret = strings.TrimSpace(e.MFASecret)
	e.EmailCodeURL = strings.TrimSpace(e.EmailCodeURL)
	e.AuthMode = strings.ToLower(strings.TrimSpace(e.AuthMode))
	if !strings.Contains(e.Email, "@") || len(e.Email) < 5 {
		return e, errors.New("invalid email address")
	}
	if e.AuthMode == "" || e.AuthMode == "auto" {
		if e.Password == "" && e.EmailCodeURL != "" {
			e.AuthMode = OpenAITwoFAAuthModeEmailOTP
		} else {
			e.AuthMode = OpenAITwoFAAuthModePassword2FA
		}
	}
	switch e.AuthMode {
	case OpenAITwoFAAuthModePassword2FA:
		if e.Password == "" {
			return e, errors.New("password required")
		}
		if e.MFASecret == "" {
			return e, errors.New("TOTP secret required")
		}
	case OpenAITwoFAAuthModeEmailOTP:
		if e.EmailCodeURL == "" {
			return e, errors.New("email code URL required")
		}
	default:
		return e, errors.New("invalid login mode")
	}
	if rawURL := strings.TrimSpace(e.EmailCodeURL); rawURL != "" {
		if len(rawURL) > 2048 {
			return e, errors.New("email code URL is too long")
		}
		if _, err := ValidateOpenAIOAuthReauthURL(rawURL); err != nil {
			return e, errors.New("email code URL must use HTTPS without credentials or fragments")
		}
	}
	return e, nil
}

// ParseOpenAITwoFALines auto-detects text lines, JSON objects/arrays and JSONL.
// Supported text forms:
//   - email----password----TOTP[----email_code_url]
//   - email----email_code_url
//   - comma-separated equivalents
func ParseOpenAITwoFALines(content string) ([]OpenAITwoFAEntry, error) {
	trimmed := strings.TrimSpace(content)
	if strings.HasPrefix(trimmed, "[") || strings.HasPrefix(trimmed, "{") {
		var value any
		if err := json.Unmarshal([]byte(trimmed), &value); err == nil {
			records, parseErr := collectTwoFAJSONRecords(value)
			if parseErr != nil {
				return nil, parseErr
			}
			if len(records) > 0 {
				return finishTwoFAEntries(records, make(map[string]bool))
			}
		}
	}

	var entries []OpenAITwoFAEntry
	for lineNum, raw := range strings.Split(trimmed, "\n") {
		line := strings.TrimSpace(raw)
		if line == "" {
			continue
		}
		if strings.HasPrefix(line, "{") {
			var value any
			if err := json.Unmarshal([]byte(line), &value); err != nil {
				return nil, fmt.Errorf("line %d: invalid JSON record", lineNum+1)
			}
			records, err := collectTwoFAJSONRecords(value)
			if err != nil {
				return nil, fmt.Errorf("line %d: %w", lineNum+1, err)
			}
			if len(records) == 0 {
				return nil, fmt.Errorf("line %d: no account credentials found", lineNum+1)
			}
			entries = append(entries, records...)
			continue
		}
		entry, err := parseTwoFATextLine(line)
		if err != nil {
			return nil, fmt.Errorf("line %d: %w", lineNum+1, err)
		}
		entries = append(entries, entry)
	}
	return finishTwoFAEntries(entries, make(map[string]bool))
}

func finishTwoFAEntries(entries []OpenAITwoFAEntry, seen map[string]bool) ([]OpenAITwoFAEntry, error) {
	out := make([]OpenAITwoFAEntry, 0, len(entries))
	for _, raw := range entries {
		e, err := NormalizeOpenAITwoFAEntry(raw)
		if err != nil {
			return nil, fmt.Errorf("%s: %w", e.Email, err)
		}
		if seen[e.Email] {
			return nil, fmt.Errorf("duplicate email %s", e.Email)
		}
		seen[e.Email] = true
		out = append(out, e)
	}
	if len(out) == 0 {
		return nil, errors.New("no valid entries found")
	}
	if len(out) > twoFAMaxEntries {
		return nil, fmt.Errorf("batch too large: maximum %d entries", twoFAMaxEntries)
	}
	return out, nil
}

func parseTwoFATextLine(line string) (OpenAITwoFAEntry, error) {
	sep := "----"
	if !strings.Contains(line, sep) {
		sep = ","
	}
	parts := strings.SplitN(line, sep, 4)
	if len(parts) < 2 || len(parts) > 4 {
		return OpenAITwoFAEntry{}, errors.New("expected email----password----totp_secret[----email_code_url] or email----email_code_url")
	}
	e := OpenAITwoFAEntry{Email: strings.ToLower(strings.TrimSpace(parts[0]))}
	if len(parts) == 2 {
		e.EmailCodeURL = strings.TrimSpace(parts[1])
		if !strings.HasPrefix(strings.ToLower(e.EmailCodeURL), "https://") {
			return OpenAITwoFAEntry{}, errors.New("two-column format requires an HTTPS email code URL")
		}
		e.AuthMode = OpenAITwoFAAuthModeEmailOTP
	} else {
		e.Password = strings.TrimSpace(parts[1])
		e.MFASecret = strings.TrimSpace(parts[2])
		e.AuthMode = OpenAITwoFAAuthModePassword2FA
		if len(parts) == 4 {
			e.EmailCodeURL = strings.TrimSpace(parts[3])
		}
	}
	return NormalizeOpenAITwoFAEntry(e)
}

func collectTwoFAJSONRecords(value any) ([]OpenAITwoFAEntry, error) {
	switch current := value.(type) {
	case []any:
		var out []OpenAITwoFAEntry
		for _, item := range current {
			records, err := collectTwoFAJSONRecords(item)
			if err != nil {
				return nil, err
			}
			out = append(out, records...)
		}
		return out, nil
	case map[string]any:
		if record, ok := twoFAJSONRecord(current); ok {
			return []OpenAITwoFAEntry{record}, nil
		}
		var out []OpenAITwoFAEntry
		for key, item := range current {
			if key == "credentials" {
				continue
			}
			records, err := collectTwoFAJSONRecords(item)
			if err != nil {
				return nil, err
			}
			out = append(out, records...)
		}
		return out, nil
	default:
		return nil, nil
	}
}

func twoFAJSONRecord(record map[string]any) (OpenAITwoFAEntry, bool) {
	credentials, _ := record["credentials"].(map[string]any)
	pick := func(keys ...string) string {
		for _, key := range keys {
			if value, ok := record[key].(string); ok && strings.TrimSpace(value) != "" {
				return strings.TrimSpace(value)
			}
			if value, ok := credentials[key].(string); ok && strings.TrimSpace(value) != "" {
				return strings.TrimSpace(value)
			}
		}
		return ""
	}
	e := OpenAITwoFAEntry{
		Email:        pick("email", "email_address", "user_email", "username"),
		Password:     pick("password", "passwd", "pwd", "account_password"),
		MFASecret:    pick("mfa_secret", "totp_secret", "otp_secret", "mfaSecret", "totpSecret"),
		EmailCodeURL: pick("email_code_url", "inbox_url", "inboxUrl", "mailbox_url"),
		AuthMode:     pick("auth_mode", "authMode", "login_mode"),
	}
	if e.Email == "" {
		return OpenAITwoFAEntry{}, false
	}
	if e.Password == "" && e.MFASecret == "" && e.EmailCodeURL == "" && e.AuthMode == "" {
		return OpenAITwoFAEntry{}, false
	}
	return e, true
}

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

// OpenAITwoFAImporter persists one successfully logged-in account.
type OpenAITwoFAImporter func(ctx context.Context, index int, entry OpenAITwoFAEntry, credential map[string]any) (accountID int64, action string, err error)

type OpenAITwoFABatchSnapshot struct {
	ID        string                    `json:"id"`
	Status    string                    `json:"status"`
	Tasks     []OpenAITwoFATaskSnapshot `json:"tasks"`
	CreatedAt time.Time                 `json:"created_at"`
}

type OpenAITwoFATaskSnapshot struct {
	Index     int                   `json:"index"`
	Email     string                `json:"email"`
	Status    OpenAITwoFATaskStatus `json:"status"`
	Message   string                `json:"message,omitempty"`
	AccountID int64                 `json:"account_id,omitempty"`
}
