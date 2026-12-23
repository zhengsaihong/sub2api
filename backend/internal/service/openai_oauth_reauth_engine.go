package service

import (
	"context"
)

// Only the authenticated worker receives these headers. Account views expose
// the engine name, never the remote service's authentication material.
func (s *OpenAIOAuthReauthService) sessionStudioConfig(ctx context.Context) (string, map[string]string, error) {
	cfg, err := loadOpenAIReloginConfig(ctx, s.settings)
	if err != nil {
		return "", nil, err
	}
	return cfg.ReloginEndpoint, cfg.ReloginHeaders, nil
}
