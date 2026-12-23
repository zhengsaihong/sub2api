package service

import (
	"context"
)

// Only the authenticated worker receives these headers. Account views expose
// the engine name, never the remote service's authentication material.
func (s *OpenAIOAuthReauthService) sessionStudioConfig(ctx context.Context) (string, map[string]string, error) {
	_ = ctx
	return OpenAIOAuthReauthDefaultSessionStudioEndpoint, map[string]string{
		"X-Session-Studio-Relogin": "1",
		"X-Session-Studio-Client":  "{{uuid}}",
	}, nil
}
