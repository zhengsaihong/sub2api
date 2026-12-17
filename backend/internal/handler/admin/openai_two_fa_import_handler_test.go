package admin

import (
	"context"
	"testing"

	"github.com/Wei-Shaw/sub2api/internal/service"
)

func TestOpenAITwoFAImporterUsesLoginEmailAsAccountName(t *testing.T) {
	svc := newCodexImportMemoryAdminService(nil)
	handler := NewAccountHandler(svc, nil, nil, nil, nil, nil, nil, nil, nil, nil, nil, nil, nil, nil)
	updateExisting := false
	skipDefaultGroupBind := true
	importer := buildOpenAITwoFAImporter(handler, nil, CodexSessionImportRequest{
		UpdateExisting:       &updateExisting,
		SkipDefaultGroupBind: &skipDefaultGroupBind,
	})
	email := "auto-name@example.invalid"
	credential := buildCodexRefreshImportValue(t, "workspace-1", "user-1", "refresh-1")

	accountID, action, err := importer(context.Background(), 0, service.OpenAITwoFAEntry{Email: email}, credential)
	if err == nil || err.Error() != "credential_operations_unavailable" {
		t.Fatalf("error = %v, want unavailable credential operations", err)
	}
	if accountID != 0 || action != "failed" {
		t.Fatalf("result = (%d, %q), want failed enrollment", accountID, action)
	}
	if len(svc.createdAccounts) != 1 {
		t.Fatalf("created accounts = %d, want 1", len(svc.createdAccounts))
	}
	if got := svc.createdAccounts[0].Name; got != email {
		t.Fatalf("account name = %q, want login email %q", got, email)
	}
}
