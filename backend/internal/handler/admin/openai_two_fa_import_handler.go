package admin

import (
	"context"
	"errors"
	"time"

	"github.com/Wei-Shaw/sub2api/internal/pkg/response"
	"github.com/Wei-Shaw/sub2api/internal/service"
	"github.com/gin-gonic/gin"
)

// OpenAITwoFAImportHandler coordinates batch email/password/TOTP logins through
// an external login worker and imports the returned OAuth credentials as
// OpenAI OAuth accounts, reusing the Codex session import pipeline.
type OpenAITwoFAImportHandler struct {
	svc           *service.OpenAITwoFAImportService
	account       *AccountHandler
	credentialOps *service.AccountTokenGuardV2Service
}

func NewOpenAITwoFAImportHandler(
	svc *service.OpenAITwoFAImportService,
	account *AccountHandler,
	credentialOps *service.AccountTokenGuardV2Service,
) *OpenAITwoFAImportHandler {
	return &OpenAITwoFAImportHandler{svc: svc, account: account, credentialOps: credentialOps}
}

// OpenAITwoFAImportStartRequest mirrors CodexSessionImportRequest for account
// configuration, but takes raw email----password----totp lines in Content.
type OpenAITwoFAImportStartRequest struct {
	Content              string         `json:"content"`
	Notes                *string        `json:"notes"`
	GroupIDs             []int64        `json:"group_ids"`
	ProxyID              *int64         `json:"proxy_id"`
	Concurrency          *int           `json:"concurrency"`
	Priority             *int           `json:"priority"`
	RateMultiplier       *float64       `json:"rate_multiplier"`
	LoadFactor           *int           `json:"load_factor"`
	ExpiresAt            *int64         `json:"expires_at"`
	AutoPauseOnExpired   *bool          `json:"auto_pause_on_expired"`
	CredentialExtras     map[string]any `json:"credential_extras"`
	Extra                map[string]any `json:"extra"`
	SkipDefaultGroupBind *bool          `json:"skip_default_group_bind"`
}

type OpenAITwoFAImportStartResponse struct {
	ID string `json:"id"`
}

// Start parses the credential batch, validates configuration and launches the
// asynchronous login+import job. Poll Status with the returned batch ID.
func (h *OpenAITwoFAImportHandler) Start(c *gin.Context) {
	var req OpenAITwoFAImportStartRequest
	if err := c.ShouldBindJSON(&req); err != nil {
		response.BadRequest(c, err.Error())
		return
	}
	if !h.svc.EndpointConfigured() {
		response.BadRequest(c, "2FA login endpoint not configured (OPENAI_TWO_FA_LOGIN_ENDPOINT)")
		return
	}

	entries, err := service.ParseOpenAITwoFALines(req.Content)
	if err != nil {
		response.BadRequest(c, err.Error())
		return
	}

	var loginProxyURL string
	if req.ProxyID != nil {
		proxy, getErr := h.account.adminService.GetProxy(c.Request.Context(), *req.ProxyID)
		if getErr != nil || proxy == nil || !proxy.IsActive() || proxy.IsExpired(time.Now()) {
			response.BadRequest(c, "selected proxy is unavailable")
			return
		}
		loginProxyURL = proxy.URL()
	}

	updateExisting := true
	importReq := CodexSessionImportRequest{
		Notes:                req.Notes,
		GroupIDs:             req.GroupIDs,
		ProxyID:              req.ProxyID,
		Concurrency:          req.Concurrency,
		Priority:             req.Priority,
		RateMultiplier:       req.RateMultiplier,
		LoadFactor:           req.LoadFactor,
		ExpiresAt:            req.ExpiresAt,
		AutoPauseOnExpired:   req.AutoPauseOnExpired,
		CredentialExtras:     req.CredentialExtras,
		Extra:                req.Extra,
		UpdateExisting:       &updateExisting,
		SkipDefaultGroupBind: req.SkipDefaultGroupBind,
	}

	importer := buildOpenAITwoFAImporter(h.account, h.credentialOps, importReq)

	batch, err := h.svc.Start(entries, loginProxyURL, importer)
	if err != nil {
		response.BadRequest(c, err.Error())
		return
	}
	response.Success(c, OpenAITwoFAImportStartResponse{ID: batch.ID})
}

// Status returns the current batch snapshot.
func (h *OpenAITwoFAImportHandler) Status(c *gin.Context) {
	id := c.Param("id")
	snap, ok := h.svc.Get(id)
	if !ok {
		response.NotFound(c, "batch not found or expired")
		return
	}
	response.Success(c, snap)
}

// Config reports whether the 2FA login endpoint is configured so the frontend
// can hint the operator instead of failing at submit time.
func (h *OpenAITwoFAImportHandler) Config(c *gin.Context) {
	response.Success(c, gin.H{"enabled": h.svc.EndpointConfigured()})
}

// buildOpenAITwoFAImporter adapts the Codex session import pipeline to the
// per-entry importer callback used by the login batch runner.
func buildOpenAITwoFAImporter(account *AccountHandler, credentialOps *service.AccountTokenGuardV2Service, req CodexSessionImportRequest) service.OpenAITwoFAImporter {
	return func(ctx context.Context, index int, entry service.OpenAITwoFAEntry, credential map[string]any) (int64, string, error) {
		entries := []codexImportEntry{{Index: index, Value: credential}}
		entryReq := req
		entryReq.Name = entry.Email
		result, err := account.importCodexSessions(ctx, entryReq, entries)
		if err != nil {
			return 0, "failed", err
		}
		if len(result.Items) == 0 {
			return 0, "failed", nil
		}
		item := result.Items[0]
		if credentialOps == nil {
			return 0, "failed", errors.New("credential_operations_unavailable")
		}
		if item.AccountID <= 0 {
			return 0, "failed", errors.New("account_id_missing")
		}
		enrollment := service.AccountTokenGuardV2AccountInput{
			LoginEmail:         entry.Email,
			ProxySource:        service.OpenAIOAuthReauthProxySourceAccount,
			Enabled:            true,
			AutoReloginEnabled: true,
		}
		if entry.AuthMode == service.OpenAITwoFAAuthModeEmailOTP {
			enrollment.CredentialMode = service.OpenAIOAuthReauthModeEmailOTPURL
			enrollment.Engine = service.OpenAIOAuthReauthEngineLocal
			enrollment.OTPURL = entry.EmailCodeURL
		} else {
			enrollment.CredentialMode = service.OpenAIOAuthReauthModePasswordTOTP
			enrollment.Engine = service.OpenAIOAuthReauthEngineSessionStudio
			enrollment.Password = entry.Password
			enrollment.TOTPSecret = entry.MFASecret
		}
		if _, err := credentialOps.SaveAccount(ctx, item.AccountID, enrollment); err != nil {
			return 0, "failed", err
		}
		return item.AccountID, item.Action, nil
	}
}
