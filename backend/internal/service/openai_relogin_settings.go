package service

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/url"
	"strings"
)

const openAIReloginSettingsKey = "openai_relogin_service_config"

// OpenAIReloginConfig is shared by first-time 2FA login and scheduled
// Session Studio re-login.
type OpenAIReloginConfig struct {
	ReloginEndpoint string            `json:"relogin_endpoint"`
	ReloginHeaders  map[string]string `json:"relogin_headers"`
}

func defaultOpenAIReloginConfig() OpenAIReloginConfig {
	return OpenAIReloginConfig{
		ReloginEndpoint: "https://session.ameng2027.xyz/api/v1/relogin",
		ReloginHeaders: map[string]string{
			"X-Session-Studio-Relogin": "1",
			"X-Session-Studio-Client":  "{{uuid}}",
		},
	}
}

func loadOpenAIReloginConfig(ctx context.Context, settings AccountTokenGuardV2Settings) (OpenAIReloginConfig, error) {
	cfg := defaultOpenAIReloginConfig()
	if settings == nil {
		return cfg, nil
	}
	raw, err := settings.GetValue(ctx, openAIReloginSettingsKey)
	if errors.Is(err, ErrSettingNotFound) || (err == nil && strings.TrimSpace(raw) == "") {
		return cfg, nil
	}
	if err != nil {
		return cfg, err
	}
	if err := json.Unmarshal([]byte(raw), &cfg); err != nil {
		return defaultOpenAIReloginConfig(), err
	}
	return cfg, nil
}

func (s *OpenAITwoFAImportService) GetConfig(ctx context.Context) (OpenAIReloginConfig, error) {
	return loadOpenAIReloginConfig(ctx, s.settings)
}

func (s *OpenAITwoFAImportService) SaveConfig(ctx context.Context, cfg OpenAIReloginConfig) (OpenAIReloginConfig, error) {
	if s == nil || s.settings == nil {
		return cfg, errors.New("relogin settings are unavailable")
	}
	cfg.ReloginEndpoint = strings.TrimSpace(cfg.ReloginEndpoint)
	if err := validateOpenAIReloginConfig(cfg); err != nil {
		return cfg, err
	}
	raw, err := json.Marshal(cfg)
	if err != nil {
		return cfg, err
	}
	if err := s.settings.Set(ctx, openAIReloginSettingsKey, string(raw)); err != nil {
		return cfg, err
	}
	return cfg, nil
}

func validateOpenAIReloginConfig(cfg OpenAIReloginConfig) error {
	endpoint, err := url.Parse(strings.TrimSpace(cfg.ReloginEndpoint))
	if err != nil || endpoint.Scheme != "https" || endpoint.Hostname() == "" ||
		endpoint.User != nil || endpoint.RawQuery != "" || endpoint.Fragment != "" || endpoint.Opaque != "" {
		return errors.New("invalid HTTPS relogin endpoint")
	}
	if err := validateGuardHeaders(cfg.ReloginHeaders, "relogin_headers"); err != nil {
		return err
	}
	for key := range cfg.ReloginHeaders {
		switch strings.ToLower(key) {
		case "host", "content-length", "transfer-encoding", "connection", "x-openai-reauth-worker-token":
			return errors.New("reserved relogin header")
		}
	}
	return nil
}

func validateGuardHeaders(headers map[string]string, field string) error {
	for name, value := range headers {
		if !validGuardHeaderName(name) {
			return fmt.Errorf("%s contains invalid header name: %s", field, name)
		}
		if strings.ContainsAny(value, "\r\n") {
			return fmt.Errorf("%s header %s cannot contain line breaks", field, name)
		}
	}
	return nil
}

func validGuardHeaderName(name string) bool {
	if name == "" {
		return false
	}
	for _, char := range name {
		switch {
		case char >= 'a' && char <= 'z', char >= 'A' && char <= 'Z', char >= '0' && char <= '9':
		case strings.ContainsRune("!#$%&'*+-.^_`|~", char):
		default:
			return false
		}
	}
	return true
}
