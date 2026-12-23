package admin

import (
	"context"
	"errors"
	"net/http"
	"strings"
	"time"

	"github.com/Wei-Shaw/sub2api/internal/pkg/response"
	"github.com/Wei-Shaw/sub2api/internal/service"
	"github.com/gin-gonic/gin"
)

// OpenAITwoFAImportHandler exposes relogin-service settings and independent
// per-account 2FA login/import jobs.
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

// OpenAITwoFAImportStartRequest starts one account job and inherits the same
// account configuration as CodexSessionImportRequest.
type OpenAITwoFAImportStartRequest struct {
	Email                string         `json:"email"`
	Password             string         `json:"password"`
	MFASecret            string         `json:"mfa_secret"`
	EmailCodeURL         string         `json:"email_code_url"`
	CredentialTarget     string         `json:"credential_target"`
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

// Start validates one credential, verifies credential encryption and launches
// its independent asynchronous login/import job.
func (h *OpenAITwoFAImportHandler) Start(c *gin.Context) {
	c.Header("Cache-Control", "no-store")
	c.Request.Body = http.MaxBytesReader(c.Writer, c.Request.Body, 64<<10)
	var req OpenAITwoFAImportStartRequest
	if err := c.ShouldBindJSON(&req); err != nil {
		response.BadRequest(c, "登录凭据格式不正确")
		return
	}
	if req.CredentialTarget != "" && req.CredentialTarget != "operations" {
		response.BadRequest(c, "登录凭据仅支持凭证运营")
		return
	}
	entry := service.OpenAITwoFAEntry{
		Email:        strings.ToLower(strings.TrimSpace(req.Email)),
		Password:     strings.TrimSpace(req.Password),
		MFASecret:    strings.TrimSpace(req.MFASecret),
		EmailCodeURL: strings.TrimSpace(req.EmailCodeURL),
	}
	if err := service.ValidateOpenAITwoFAEntry(entry); err != nil {
		response.BadRequest(c, err.Error())
		return
	}
	if h.credentialOps == nil {
		response.Error(c, http.StatusServiceUnavailable, "凭证运营不可用")
		return
	}
	encryption, err := h.credentialOps.CredentialEncryptionStatus()
	if err != nil {
		response.ErrorFrom(c, err)
		return
	}
	if !encryption.Configured {
		response.BadRequest(c, "请先在凭证运营中启用凭据加密，再进行 2FA 导入")
		return
	}

	if req.ProxyID != nil {
		proxy, getErr := h.account.adminService.GetProxy(c.Request.Context(), *req.ProxyID)
		if getErr != nil || proxy == nil || !proxy.IsActive() || proxy.IsExpired(time.Now()) {
			response.BadRequest(c, "selected proxy is unavailable")
			return
		}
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

	job, err := h.svc.Start(c.Request.Context(), entry, importer)
	if err != nil {
		response.Error(c, http.StatusServiceUnavailable, err.Error())
		return
	}
	response.Accepted(c, job)
}

// Status returns one account job snapshot.
func (h *OpenAITwoFAImportHandler) Status(c *gin.Context) {
	c.Header("Cache-Control", "no-store")
	id := c.Param("id")
	snap, ok := h.svc.Get(id)
	if !ok {
		response.NotFound(c, "登录任务不存在或已过期")
		return
	}
	response.Success(c, snap)
}

// Delete cancels and removes a job.
func (h *OpenAITwoFAImportHandler) Delete(c *gin.Context) {
	c.Header("Cache-Control", "no-store")
	h.svc.Delete(c.Param("id"))
	response.Success(c, gin.H{"deleted": true})
}

// Config returns the shared relogin-service configuration.
func (h *OpenAITwoFAImportHandler) Config(c *gin.Context) {
	c.Header("Cache-Control", "no-store")
	cfg, err := h.svc.GetConfig(c.Request.Context())
	if err != nil {
		response.Error(c, http.StatusServiceUnavailable, "无法读取重登服务配置")
		return
	}
	response.Success(c, cfg)
}

// SaveConfig validates and persists relogin-service configuration.
func (h *OpenAITwoFAImportHandler) SaveConfig(c *gin.Context) {
	c.Header("Cache-Control", "no-store")
	c.Request.Body = http.MaxBytesReader(c.Writer, c.Request.Body, 32<<10)
	var cfg service.OpenAIReloginConfig
	if err := c.ShouldBindJSON(&cfg); err != nil {
		response.BadRequest(c, "重登服务配置格式不正确")
		return
	}
	saved, err := h.svc.SaveConfig(c.Request.Context(), cfg)
	if err != nil {
		response.BadRequest(c, "无法保存重登服务配置，请检查地址与请求头")
		return
	}
	response.Success(c, saved)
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
		if _, err := credentialOps.SaveAccount(ctx, item.AccountID, service.AccountTokenGuardV2AccountInput{
			LoginEmail:         entry.Email,
			CredentialMode:     service.OpenAIOAuthReauthModePasswordTOTP,
			Engine:             service.OpenAIOAuthReauthEngineSessionStudio,
			ProxySource:        service.OpenAIOAuthReauthProxySourceAccount,
			Password:           entry.Password,
			TOTPSecret:         entry.MFASecret,
			Enabled:            true,
			AutoReloginEnabled: true,
		}); err != nil {
			return 0, "failed", err
		}
		return item.AccountID, item.Action, nil
	}
}
