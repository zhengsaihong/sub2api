package service

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/Wei-Shaw/sub2api/internal/pkg/openai"
)

func TestParseOpenAITwoFALinesValid(t *testing.T) {
	content := "user1@example.com----pass1----JBSWY3DPEHPK3PXP\nuser2@example.com,pwd2,ABCDEF234567\nuser3@example.com----pass3----SECRET3----https://mail.example.test/getcode?id=user3@example.com\n\n"
	entries, err := ParseOpenAITwoFALines(content)
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if len(entries) != 3 {
		t.Fatalf("expected 3 entries, got %d", len(entries))
	}
	if entries[0].Email != "user1@example.com" || entries[0].Password != "pass1" || entries[0].MFASecret != "JBSWY3DPEHPK3PXP" {
		t.Fatalf("entry 0 mismatch: %+v", entries[0])
	}
	if entries[1].Email != "user2@example.com" || entries[1].MFASecret != "ABCDEF234567" {
		t.Fatalf("entry 1 mismatch: %+v", entries[1])
	}
	if entries[2].EmailCodeURL != "https://mail.example.test/getcode?id=user3@example.com" {
		t.Fatalf("entry 2 email code URL mismatch: %+v", entries[2])
	}
}

func TestParseOpenAITwoFALinesRejectsMalformedAndDuplicates(t *testing.T) {
	cases := []struct {
		name    string
		content string
	}{
		{"missing_totp", "user@example.com----pass"},
		{"missing_password", "user@example.com----------secret"},
		{"bad_email", "not-an-email----pass----secret"},
		{"bad_email_code_url", "user@example.com----pass----secret----http://mail.example.test/code"},
		{"email_code_url_credentials", "user@example.com----pass----secret----https://user:pass@mail.example.test/code"},
		{"duplicate", "user@example.com----a----s1\nuser@example.com----b----s2"},
		{"empty", "   \n\n"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if _, err := ParseOpenAITwoFALines(tc.content); err == nil {
				t.Fatalf("expected error for %s", tc.name)
			}
		})
	}
}

func TestParseOpenAITwoFALinesEnforcesBatchLimit(t *testing.T) {
	var lines []string
	for i := 0; i < twoFAMaxEntries+1; i++ {
		lines = append(lines, fmt.Sprintf("user%d@example.com----pw----JBSWY3DPEHPK3PXP", i))
	}
	if _, err := ParseOpenAITwoFALines(strings.Join(lines, "\n")); err == nil {
		t.Fatal("expected batch-size error")
	}
}

func TestValidateOpenAITwoFAEntry(t *testing.T) {
	base := OpenAITwoFAEntry{Email: "a@b.co", Password: "pw", MFASecret: "sec"}
	if err := ValidateOpenAITwoFAEntry(base); err != nil {
		t.Fatalf("valid entry rejected: %v", err)
	}
	noPassword := base
	noPassword.Password = " "
	if err := ValidateOpenAITwoFAEntry(noPassword); err == nil {
		t.Fatal("expected password error")
	}
	noSecret := base
	noSecret.MFASecret = ""
	if err := ValidateOpenAITwoFAEntry(noSecret); err == nil {
		t.Fatal("expected secret error")
	}
	badEmail := base
	badEmail.Email = "ab"
	if err := ValidateOpenAITwoFAEntry(badEmail); err == nil {
		t.Fatal("expected email error")
	}
}

func TestSanitizeTwoFACredentialDropsSecrets(t *testing.T) {
	raw := map[string]any{
		"access_token":  "at",
		"refresh_token": "rt",
		"id_token":      "idt",
		"password":      "leak",
		"mfa_secret":    "leak",
		"model_mapping": map[string]any{"gpt-4": "gpt-4o"},
	}
	got := sanitizeTwoFACredential(raw)
	if got["access_token"] != "at" || got["refresh_token"] != "rt" || got["id_token"] != "idt" {
		t.Fatalf("tokens lost: %+v", got)
	}
	for _, banned := range []string{"password", "mfa_secret", "model_mapping"} {
		if _, ok := got[banned]; ok {
			t.Fatalf("secret field %s survived sanitization", banned)
		}
	}
	if sanitizeTwoFACredential(map[string]any{"refresh_token": "rt"}) != nil {
		t.Fatal("credential without access_token must be rejected")
	}
}

func TestValidateTwoFALoginCredentialRequiresMatchingCodexIdentity(t *testing.T) {
	credential := func(email string, audience string, expiresAt time.Time) map[string]any {
		return map[string]any{
			"access_token":  "access",
			"refresh_token": "refresh",
			"id_token":      twoFATestIDToken(email, []string{audience}, expiresAt),
		}
	}
	valid := credential("user@example.com", openai.ClientID, time.Now().Add(time.Hour))
	if err := validateTwoFALoginCredential("user@example.com", valid); err != nil {
		t.Fatalf("valid Codex credential rejected: %v", err)
	}

	cases := []struct {
		name       string
		email      string
		credential map[string]any
		want       string
	}{
		{
			name:       "wrong_oauth_client",
			email:      "user@example.com",
			credential: credential("user@example.com", "another-client", time.Now().Add(time.Hour)),
			want:       "login_provider_mismatch",
		},
		{
			name:       "wrong_email",
			email:      "other@example.com",
			credential: valid,
			want:       "login_identity_mismatch",
		},
		{
			name:       "expired",
			email:      "user@example.com",
			credential: credential("user@example.com", openai.ClientID, time.Now().Add(-time.Hour)),
			want:       "login_identity_unverified",
		},
		{
			name:  "incomplete",
			email: "user@example.com",
			credential: map[string]any{
				"access_token": "access",
				"id_token":     valid["id_token"],
			},
			want: "login_credentials_incomplete",
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			err := validateTwoFALoginCredential(tc.email, tc.credential)
			if err == nil || err.Error() != tc.want {
				t.Fatalf("error = %v, want %s", err, tc.want)
			}
		})
	}
}

func twoFATestIDToken(email string, audience []string, expiresAt time.Time) string {
	payload, _ := json.Marshal(map[string]any{
		"email": email,
		"aud":   audience,
		"exp":   expiresAt.Unix(),
	})
	encode := base64.RawURLEncoding.EncodeToString
	return encode([]byte(`{"alg":"none"}`)) + "." + encode(payload) + ".test"
}

func TestParseTwoFALoginEventVariants(t *testing.T) {
	result := parseEventLine(t, map[string]any{
		"type": "result",
		"payload": map[string]any{
			"credential": map[string]any{"access_token": "at", "refresh_token": "rt"},
		},
	})
	if result == nil || result.Credential == nil || result.Credential["access_token"] != "at" {
		t.Fatalf("result payload not parsed: %+v", result)
	}

	direct := parseEventLine(t, map[string]any{
		"credential": map[string]any{"access_token": "at2", "id_token": "idt"},
	})
	if direct == nil || direct.Credential == nil || direct.Credential["access_token"] != "at2" {
		t.Fatalf("direct credential not parsed: %+v", direct)
	}

	progress := parseEventLine(t, map[string]any{"type": "progress", "payload": map[string]any{"stage": "password"}})
	if progress != nil {
		t.Fatal("progress event must not yield a credential")
	}

	challenge := parseEventLine(t, map[string]any{
		"type": "result",
		"payload": map[string]any{
			"status": "challenge_required",
			"challenge": map[string]any{
				"id":     "challenge-1",
				"type":   "email_otp",
				"reason": "web_required",
			},
		},
	})
	if challenge == nil || challenge.Challenge == nil ||
		challenge.Challenge.ID != "challenge-1" || challenge.Challenge.Type != "email_otp" {
		t.Fatalf("challenge not parsed: %+v", challenge)
	}

	raw, _ := json.Marshal(map[string]any{
		"type":    "result",
		"payload": map[string]any{"error": map[string]any{"code": "invalid_password"}},
	})
	if _, err := parseTwoFALoginEvent(raw); !errors.Is(err, errTwoFALoginRejected) {
		t.Fatalf("error result must be rejected, got %v", err)
	}
}

func TestNormalizeTwoFARejectionKeepsOnlySafeOAuthDiagnostics(t *testing.T) {
	raw, _ := json.Marshal(map[string]any{
		"type": "result",
		"payload": map[string]any{
			"error": map[string]any{
				"code":            "oauth_authorization_incomplete",
				"message":         "sensitive provider response",
				"oauth_step":      "callback",
				"oauth_reason":    "callback_code_missing",
				"provider_status": 502,
			},
		},
	})
	_, err := parseTwoFALoginEvent(raw)
	if err == nil {
		t.Fatal("expected rejected OAuth event")
	}
	got := normalizeTwoFARejection(err).Error()
	want := "oauth_authorization_incomplete oauth_step=callback oauth_reason=callback_code_missing provider_status=502"
	if got != want {
		t.Fatalf("normalized error = %q, want %q", got, want)
	}
	if strings.Contains(got, "sensitive") {
		t.Fatalf("free-form provider message leaked: %q", got)
	}
}

func parseEventLine(t *testing.T, event map[string]any) *twoFAReloginOutcome {
	t.Helper()
	raw, err := json.Marshal(event)
	if err != nil {
		t.Fatalf("marshal: %v", err)
	}
	outcome, _ := parseTwoFALoginEvent(raw)
	return outcome
}

func newTwoFATestService(t *testing.T, handler http.Handler) *OpenAITwoFAImportService {
	t.Helper()
	srv := httptest.NewTLSServer(handler)
	t.Cleanup(srv.Close)
	svc := NewOpenAITwoFAImportService()
	svc.endpoint = srv.URL
	svc.client = srv.Client()
	return svc
}

func waitTwoFABatchFinished(t *testing.T, svc *OpenAITwoFAImportService, id string) *OpenAITwoFABatchSnapshot {
	t.Helper()
	deadline := time.Now().Add(10 * time.Second)
	for time.Now().Before(deadline) {
		snap, ok := svc.Get(id)
		if ok && snap.Status == "finished" {
			return snap
		}
		time.Sleep(20 * time.Millisecond)
	}
	t.Fatal("batch did not finish in time")
	return nil
}

func TestOpenAITwoFAImportBatchLifecycle(t *testing.T) {
	svc := newTwoFATestService(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var requestBody map[string]any
		if err := json.NewDecoder(r.Body).Decode(&requestBody); err != nil {
			t.Errorf("decode login request: %v", err)
		}
		if _, ok := requestBody["proxy_url"]; ok {
			t.Errorf("Session Studio first login must not send account proxy")
		}
		if r.Header.Get("X-Session-Studio-Relogin") != "1" || r.Header.Get("X-Session-Studio-Client") == "" {
			t.Errorf("Session Studio headers missing")
		}
		w.Header().Set("Content-Type", "application/x-ndjson")
		fmt.Fprintln(w, `{"type":"progress","payload":{"stage":"password"}}`)
		idToken := twoFATestIDToken(
			requestBody["email"].(string),
			[]string{openai.ClientID},
			time.Now().Add(time.Hour),
		)
		_ = json.NewEncoder(w).Encode(map[string]any{
			"type": "result",
			"payload": map[string]any{
				"credential": map[string]any{
					"access_token": "at", "refresh_token": "rt", "id_token": idToken, "password": "x",
				},
			},
		})
	}))

	entries := []OpenAITwoFAEntry{
		{Email: "a@b.co", Password: "pw", MFASecret: "sec"},
		{Email: "c@d.co", Password: "pw", MFASecret: "sec"},
	}
	seen := map[string]bool{}
	var seenMu sync.Mutex
	batch, err := svc.Start(entries, "http://proxy.test:8080", func(ctx context.Context, index int, entry OpenAITwoFAEntry, credential map[string]any) (int64, string, error) {
		email := entry.Email
		seenMu.Lock()
		seen[email] = true
		seenMu.Unlock()
		if _, leaked := credential["password"]; leaked {
			t.Fatalf("password leaked into import credential for %s", email)
		}
		if credential["access_token"] != "at" {
			t.Fatalf("credential missing access token for %s", email)
		}
		if email == "c@d.co" {
			return 0, "skipped", nil
		}
		return 42, "created", nil
	})
	if err != nil {
		t.Fatalf("start: %v", err)
	}
	snap := waitTwoFABatchFinished(t, svc, batch.ID)
	if len(snap.Tasks) != 2 {
		t.Fatalf("expected 2 tasks, got %d", len(snap.Tasks))
	}
	if snap.Tasks[0].Status != TwoFAStatusDone || snap.Tasks[0].AccountID != 42 {
		t.Fatalf("task 0 unexpected: %+v", snap.Tasks[0])
	}
	if snap.Tasks[1].Status != TwoFAStatusSkipped {
		t.Fatalf("task 1 unexpected: %+v", snap.Tasks[1])
	}
	if !seen["a@b.co"] || !seen["c@d.co"] {
		t.Fatal("importer not invoked for every entry")
	}
	if _, ok := svc.Get(batch.ID); !ok {
		t.Fatal("batch should still be cached before TTL expiry")
	}
}

func TestOpenAITwoFAImportLoginFetchesNewEmailCodeAfterChallenge(t *testing.T) {
	email := "email-code@example.invalid"
	var mu sync.Mutex
	challengeStarted := false
	resumeSeen := false
	cookieCarried := false
	clientIDs := make([]string, 0, 2)
	otpServer := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		var code string
		mu.Lock()
		if challengeStarted {
			code = "654321"
		} else {
			code = "111111"
		}
		mu.Unlock()
		_ = json.NewEncoder(w).Encode(map[string]any{"ok": true, "code": code, "kind": "code"})
	}))
	t.Cleanup(otpServer.Close)

	svc := newTwoFATestService(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var body map[string]any
		if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
			t.Errorf("decode login request: %v", err)
			return
		}
		if _, ok := body["email_code_url"]; ok {
			t.Error("email code URL must be fetched by sub2api, not forwarded to Session Studio")
		}
		w.Header().Set("Content-Type", "application/x-ndjson")
		switch body["action"] {
		case "start":
			mu.Lock()
			challengeStarted = true
			clientIDs = append(clientIDs, r.Header.Get("X-Session-Studio-Client"))
			mu.Unlock()
			http.SetCookie(w, &http.Cookie{
				Name:     "ss_session",
				Value:    "fixture",
				Path:     "/",
				Secure:   true,
				HttpOnly: true,
			})
			_ = json.NewEncoder(w).Encode(map[string]any{
				"type": "result",
				"payload": map[string]any{
					"status": "challenge_required",
					"challenge": map[string]any{
						"id":     "mail-challenge-1",
						"type":   "email_otp",
						"reason": "web_required",
					},
				},
			})
		case "resume":
			mu.Lock()
			resumeSeen = true
			clientIDs = append(clientIDs, r.Header.Get("X-Session-Studio-Client"))
			cookie, cookieErr := r.Cookie("ss_session")
			cookieCarried = cookieErr == nil && cookie.Value == "fixture"
			mu.Unlock()
			if body["challenge_id"] != "mail-challenge-1" || body["email_code"] != "654321" {
				t.Errorf("resume body = %#v, want latest email code", body)
			}
			idToken := twoFATestIDToken(email, []string{openai.ClientID}, time.Now().Add(time.Hour))
			_ = json.NewEncoder(w).Encode(map[string]any{
				"type": "result",
				"payload": map[string]any{
					"credential": map[string]any{
						"access_token": "at", "refresh_token": "rt", "id_token": idToken,
					},
				},
			})
		default:
			t.Errorf("unexpected action %v", body["action"])
		}
	}))
	svc.emailCodeClient = otpServer.Client()

	credential, err := svc.login(context.Background(), OpenAITwoFAEntry{
		Email:        email,
		Password:     "synthetic-password",
		MFASecret:    "JBSWY3DPEHPK3PXP",
		EmailCodeURL: otpServer.URL + "/getcode?id=email-code%40example.invalid",
	}, "")
	if err != nil {
		t.Fatalf("login: %v", err)
	}
	if credential["access_token"] != "at" || credential["refresh_token"] != "rt" {
		t.Fatalf("unexpected credential: %+v", credential)
	}
	mu.Lock()
	defer mu.Unlock()
	if !challengeStarted || !resumeSeen {
		t.Fatalf("challenge/resume flow not completed: started=%v resumed=%v", challengeStarted, resumeSeen)
	}
	if len(clientIDs) != 2 || clientIDs[0] == "" || clientIDs[1] != clientIDs[0] {
		t.Fatalf("Session Studio client ID was not reused: %q", clientIDs)
	}
	if !cookieCarried {
		t.Fatal("Session Studio cookie was not carried from start to resume")
	}
}

func TestOpenAITwoFAImportLoginExplainsMissingEmailCodeURL(t *testing.T) {
	svc := newTwoFATestService(t, http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/x-ndjson")
		_ = json.NewEncoder(w).Encode(map[string]any{
			"type": "result",
			"payload": map[string]any{
				"status": "challenge_required",
				"challenge": map[string]any{
					"id": "mail-challenge-1", "type": "email_otp", "reason": "web_required",
				},
			},
		})
	}))

	_, err := svc.login(context.Background(), OpenAITwoFAEntry{
		Email: "missing-url@example.invalid", Password: "pw", MFASecret: "sec",
	}, "")
	if err == nil || err.Error() != "email_verification_required" {
		t.Fatalf("error = %v, want email_verification_required", err)
	}
}

func TestOpenAITwoFAImportLoginUsesBundledLocalRuntime(t *testing.T) {
	email := "local-worker@example.invalid"
	runtimeDir := t.TempDir()
	for _, path := range []string{
		filepath.Join(runtimeDir, "tosub2", "src", "protocol-login.mjs"),
		filepath.Join(runtimeDir, "tosub2", "src", "tls-transport.mjs"),
	} {
		if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
			t.Fatalf("mkdir: %v", err)
		}
		if err := os.WriteFile(path, []byte("fixture"), 0o600); err != nil {
			t.Fatalf("write runtime file: %v", err)
		}
	}
	for _, name := range []string{"worker.py", "node"} {
		if err := os.WriteFile(filepath.Join(runtimeDir, name), []byte("fixture"), 0o600); err != nil {
			t.Fatalf("write runtime file: %v", err)
		}
	}
	idToken := twoFATestIDToken(email, []string{openai.ClientID}, time.Now().Add(time.Hour))
	responseBody, err := json.Marshal(map[string]any{
		"status": "succeeded",
		"credential": map[string]any{
			"access_token": "at", "refresh_token": "rt", "id_token": idToken,
			"account_id": "workspace-1", "plan_type": "plus", "ignored": "drop-me",
		},
	})
	if err != nil {
		t.Fatalf("marshal response: %v", err)
	}
	if err := os.WriteFile(filepath.Join(runtimeDir, "response.json"), responseBody, 0o600); err != nil {
		t.Fatalf("write response: %v", err)
	}
	pythonStub := `#!/bin/sh
set -eu
payload=$(cat)
case "$payload" in
  *'"email":"local-worker@example.invalid"'*'"proxy_url":"http://proxy.test:8080"'*) ;;
  *) echo '{"status":"failed","error_code":"local_login_invalid_request"}'; exit 1 ;;
esac
cat "$(dirname "$0")/response.json"
`
	if err := os.WriteFile(filepath.Join(runtimeDir, "python"), []byte(pythonStub), 0o700); err != nil {
		t.Fatalf("write python stub: %v", err)
	}
	svc := NewOpenAITwoFAImportService()
	svc.endpoint = ""
	svc.localRuntimeDir = runtimeDir

	credential, err := svc.login(context.Background(), OpenAITwoFAEntry{
		Email: email, Password: "synthetic-password", MFASecret: "synthetic-totp",
	}, "http://proxy.test:8080")
	if err != nil {
		t.Fatalf("local login: %v", err)
	}
	if credential["access_token"] != "at" || credential["account_id"] != "workspace-1" {
		t.Fatalf("unexpected local credential: %+v", credential)
	}
	if _, leaked := credential["ignored"]; leaked {
		t.Fatalf("unexpected local credential field survived sanitization: %+v", credential)
	}
}

func TestOpenAITwoFAImportServiceSelectsLocalRuntimeUnlessEndpointIsExplicit(t *testing.T) {
	t.Setenv("SUB2API_REAUTH_RUNTIME_ROOT", t.TempDir())
	t.Setenv("OPENAI_TWO_FA_LOGIN_ENDPOINT", "")
	svc := NewOpenAITwoFAImportService()
	if svc.localRuntimeDir == "" || svc.endpoint != "" || !svc.EndpointConfigured() {
		t.Fatalf("bundled runtime was not selected: runtime=%q endpoint=%q", svc.localRuntimeDir, svc.endpoint)
	}

	t.Setenv("OPENAI_TWO_FA_LOGIN_ENDPOINT", "https://login.example.test/relogin")
	svc = NewOpenAITwoFAImportService()
	if svc.localRuntimeDir != "" || svc.endpoint != "https://login.example.test/relogin" {
		t.Fatalf("explicit endpoint must win: runtime=%q endpoint=%q", svc.localRuntimeDir, svc.endpoint)
	}
}

func TestOpenAITwoFAImportLoginReportsPhoneVerification(t *testing.T) {
	for _, challengeType := range []string{"phone_number", "phone_otp"} {
		t.Run(challengeType, func(t *testing.T) {
			svc := newTwoFATestService(t, http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
				w.Header().Set("Content-Type", "application/x-ndjson")
				_ = json.NewEncoder(w).Encode(map[string]any{
					"type": "result",
					"payload": map[string]any{
						"status": "challenge_required",
						"challenge": map[string]any{
							"id": "phone-challenge-1", "type": challengeType,
						},
					},
				})
			}))
			_, err := svc.login(context.Background(), OpenAITwoFAEntry{
				Email: "phone@example.invalid", Password: "pw", MFASecret: "sec",
			}, "")
			if err == nil || err.Error() != "phone_verification_required" {
				t.Fatalf("error = %v, want phone_verification_required", err)
			}
		})
	}
}

func TestExtractTwoFAEmailCodeFromNestedJSON(t *testing.T) {
	code, ok := extractTwoFAEmailCode([]byte(`{"ok":true,"data":{"email_code":"051312"}}`))
	if !ok || code != "051312" {
		t.Fatalf("code = %q, ok = %v", code, ok)
	}
}

func TestOpenAITwoFAImportBatchFailurePaths(t *testing.T) {
	svc := newTwoFATestService(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var body map[string]any
		_ = json.NewDecoder(r.Body).Decode(&body)
		if body["email"] == "fail@b.co" {
			fmt.Fprintln(w, `{"type":"result","payload":{"error":{"code":"invalid_credentials"}}}`)
			return
		}
		w.WriteHeader(http.StatusInternalServerError)
	}))

	entries := []OpenAITwoFAEntry{
		{Email: "fail@b.co", Password: "pw", MFASecret: "sec"},
		{Email: "boom@b.co", Password: "pw", MFASecret: "sec"},
	}
	batch, err := svc.Start(entries, "", func(ctx context.Context, index int, entry OpenAITwoFAEntry, credential map[string]any) (int64, string, error) {
		return 0, "failed", fmt.Errorf("must not import on login failure")
	})
	if err != nil {
		t.Fatalf("start: %v", err)
	}
	snap := waitTwoFABatchFinished(t, svc, batch.ID)
	for _, task := range snap.Tasks {
		if task.Status != TwoFAStatusFailed {
			t.Fatalf("task %s expected failed, got %+v", task.Email, task)
		}
		if strings.Contains(task.Message, "pw") {
			t.Fatalf("password leaked into failure message: %q", task.Message)
		}
	}
}

func TestOpenAITwoFAImportServiceRequiresEndpointAndImporter(t *testing.T) {
	svc := NewOpenAITwoFAImportService()
	if !svc.EndpointConfigured() || svc.endpoint != defaultOpenAITwoFALoginEndpoint {
		t.Fatal("default Session Studio endpoint must be configured")
	}
	entries := []OpenAITwoFAEntry{{Email: "a@b.co", Password: "pw", MFASecret: "sec"}}
	svc.endpoint = ""
	if _, err := svc.Start(entries, "", func(context.Context, int, OpenAITwoFAEntry, map[string]any) (int64, string, error) {
		return 0, "created", nil
	}); err == nil {
		t.Fatal("expected missing-endpoint error")
	}
	svc.endpoint = "https://login.example.test"
	if _, err := svc.Start(nil, "", func(context.Context, int, OpenAITwoFAEntry, map[string]any) (int64, string, error) {
		return 0, "created", nil
	}); err == nil {
		t.Fatal("expected empty-batch error")
	}
	if _, err := svc.Start(entries, "", nil); err == nil {
		t.Fatal("expected missing-importer error")
	}
}

func TestOpenAITwoFAImportServiceRejectsInvalidEndpointScheme(t *testing.T) {
	svc := NewOpenAITwoFAImportService()
	svc.endpoint = "ftp://login.example.test"
	entries := []OpenAITwoFAEntry{{Email: "a@b.co", Password: "pw", MFASecret: "sec"}}
	if _, err := svc.Start(entries, "", func(context.Context, int, OpenAITwoFAEntry, map[string]any) (int64, string, error) {
		return 0, "created", nil
	}); err == nil {
		t.Fatal("expected endpoint scheme validation to block start")
	}
}
