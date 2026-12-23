package service

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/Wei-Shaw/sub2api/internal/pkg/openai"
)

type twoFAImportSettings struct {
	mu     sync.Mutex
	values map[string]string
}

func (s *twoFAImportSettings) GetValue(_ context.Context, key string) (string, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	value, ok := s.values[key]
	if !ok {
		return "", ErrSettingNotFound
	}
	return value, nil
}

func (s *twoFAImportSettings) Set(_ context.Context, key, value string) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.values == nil {
		s.values = make(map[string]string)
	}
	s.values[key] = value
	return nil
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
	cfg := defaultOpenAIReloginConfig()
	cfg.ReloginEndpoint = srv.URL
	raw, err := json.Marshal(cfg)
	if err != nil {
		t.Fatalf("marshal config: %v", err)
	}
	svc := NewOpenAITwoFAImportService(&twoFAImportSettings{
		values: map[string]string{openAIReloginSettingsKey: string(raw)},
	})
	svc.client = srv.Client()
	return svc
}

func waitTwoFAJobFinished(t *testing.T, svc *OpenAITwoFAImportService, id string) *OpenAITwoFAImportJob {
	t.Helper()
	deadline := time.Now().Add(10 * time.Second)
	for time.Now().Before(deadline) {
		snap, ok := svc.Get(id)
		if ok && snap.Status != OpenAITwoFAJobRunning {
			return snap
		}
		time.Sleep(20 * time.Millisecond)
	}
	t.Fatal("job did not finish in time")
	return nil
}

func TestOpenAITwoFAImportJobLifecycle(t *testing.T) {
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

	seen := make(map[string]bool, 2)
	var seenMu sync.Mutex
	importer := func(_ context.Context, _ int, entry OpenAITwoFAEntry, credential map[string]any) (int64, string, error) {
		if _, leaked := credential["password"]; leaked {
			t.Fatalf("password leaked into import credential for %s", entry.Email)
		}
		if credential["access_token"] != "at" {
			t.Fatalf("credential missing access token for %s", entry.Email)
		}
		seenMu.Lock()
		seen[entry.Email] = true
		seenMu.Unlock()
		if entry.Email == "c@d.co" {
			return 0, "skipped", nil
		}
		return 42, "created", nil
	}

	jobA, err := svc.Start(context.Background(), OpenAITwoFAEntry{Email: "a@b.co", Password: "pw", MFASecret: "sec"}, importer)
	if err != nil {
		t.Fatalf("start A: %v", err)
	}
	jobC, err := svc.Start(context.Background(), OpenAITwoFAEntry{Email: "c@d.co", Password: "pw", MFASecret: "sec"}, importer)
	if err != nil {
		t.Fatalf("start C: %v", err)
	}
	resultA := waitTwoFAJobFinished(t, svc, jobA.ID)
	if resultA.Status != OpenAITwoFAJobSucceeded || resultA.Action != "created" || resultA.AccountID != 42 {
		t.Fatalf("job A unexpected: %+v", resultA)
	}
	resultC := waitTwoFAJobFinished(t, svc, jobC.ID)
	if resultC.Status != OpenAITwoFAJobSucceeded || resultC.Action != "skipped" {
		t.Fatalf("job C unexpected: %+v", resultC)
	}
	seenMu.Lock()
	defer seenMu.Unlock()
	if !seen["a@b.co"] || !seen["c@d.co"] {
		t.Fatal("importer not invoked for every entry")
	}
	svc.Delete(jobA.ID)
	if _, ok := svc.Get(jobA.ID); ok {
		t.Fatal("deleted job is still cached")
	}
}

func TestOpenAITwoFAImportCompletesJSONWithoutWaitingForEOF(t *testing.T) {
	email := "stream@example.invalid"
	svc := newTwoFATestService(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		idToken := twoFATestIDToken(email, []string{openai.ClientID}, time.Now().Add(time.Hour))
		body, _ := json.Marshal(map[string]any{
			"type": "result",
			"payload": map[string]any{
				"credential": map[string]any{
					"access_token": "at", "refresh_token": "rt", "id_token": idToken,
				},
			},
		})
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write(body)
		w.(http.Flusher).Flush()
		<-r.Context().Done()
	}))
	svc.loginResponseTimeout = 2 * time.Second
	started := time.Now()
	credential, err := svc.login(context.Background(), OpenAITwoFAEntry{
		Email: email, Password: "pw", MFASecret: "sec",
	})
	if err != nil {
		t.Fatalf("login: %v", err)
	}
	if credential["access_token"] != "at" {
		t.Fatalf("unexpected credential: %+v", credential)
	}
	if elapsed := time.Since(started); elapsed >= time.Second {
		t.Fatalf("login waited for EOF for %s", elapsed)
	}
}

func TestOpenAITwoFAImportReportsIdleResponseTimeout(t *testing.T) {
	svc := newTwoFATestService(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/x-ndjson")
		_, _ = w.Write([]byte(`{"type":"progress","payload":{"stage":"password"}}`))
		w.(http.Flusher).Flush()
		<-r.Context().Done()
	}))
	svc.loginResponseTimeout = 50 * time.Millisecond
	started := time.Now()
	_, err := svc.login(context.Background(), OpenAITwoFAEntry{
		Email: "timeout@example.invalid", Password: "pw", MFASecret: "sec",
	})
	if err == nil || err.Error() != "login_response_timeout" {
		t.Fatalf("error = %v, want login_response_timeout", err)
	}
	if elapsed := time.Since(started); elapsed > time.Second {
		t.Fatalf("idle timeout took too long: %s", elapsed)
	}
}

func TestOpenAITwoFAImportReportsQueuedProgress(t *testing.T) {
	reader, writer := io.Pipe()
	svc := NewOpenAITwoFAImportService(&twoFAImportSettings{})
	svc.loginResponseTimeout = 2 * time.Second
	progressCh := make(chan twoFAProgress, 1)
	release := make(chan struct{})
	go func() {
		_, _ = writer.Write([]byte(`{"type":"progress","status":"queued","position":32,"waiting_seconds":17}` + "\n"))
		<-release
		_, _ = writer.Write([]byte(`{"type":"result","payload":{"credential":{"access_token":"at"}}}` + "\n"))
		_ = writer.Close()
	}()
	resultCh := make(chan error, 1)
	go func() {
		_, err := svc.readTwoFALoginResponse(context.Background(), reader, func(progress twoFAProgress) {
			progressCh <- progress
		})
		resultCh <- err
	}()

	select {
	case progress := <-progressCh:
		if progress.Status != "queued" || progress.Position != 32 || progress.WaitingSeconds != 17 {
			t.Fatalf("unexpected progress: %+v", progress)
		}
	case <-time.After(time.Second):
		t.Fatal("queued progress was not reported")
	}
	close(release)
	if err := <-resultCh; err != nil {
		t.Fatalf("read result: %v", err)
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
	})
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
	})
	if err == nil || err.Error() != "email_verification_required" {
		t.Fatalf("error = %v, want email_verification_required", err)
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
			})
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

func TestExtractTwoFAEmailCodeFromTextResponse(t *testing.T) {
	code, ok := extractTwoFAEmailCode([]byte(`Your verification code is 482913`))
	if !ok || code != "482913" {
		t.Fatalf("code = %q, ok = %v", code, ok)
	}
}

func TestOpenAITwoFAImportJobFailurePaths(t *testing.T) {
	svc := newTwoFATestService(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var body map[string]any
		_ = json.NewDecoder(r.Body).Decode(&body)
		if body["email"] == "fail@b.co" {
			fmt.Fprintln(w, `{"type":"result","payload":{"error":{"code":"invalid_credentials"}}}`)
			return
		}
		w.WriteHeader(http.StatusInternalServerError)
	}))

	for _, entry := range []OpenAITwoFAEntry{
		{Email: "fail@b.co", Password: "pw", MFASecret: "sec"},
		{Email: "boom@b.co", Password: "pw", MFASecret: "sec"},
	} {
		job, err := svc.Start(context.Background(), entry, func(context.Context, int, OpenAITwoFAEntry, map[string]any) (int64, string, error) {
			return 0, "failed", fmt.Errorf("must not import on login failure")
		})
		if err != nil {
			t.Fatalf("start %s: %v", entry.Email, err)
		}
		result := waitTwoFAJobFinished(t, svc, job.ID)
		if result.Status != OpenAITwoFAJobFailed {
			t.Fatalf("task %s expected failed, got %+v", entry.Email, result)
		}
		if strings.Contains(result.Message, "pw") {
			t.Fatalf("password leaked into failure message: %q", result.Message)
		}
	}
}

func TestOpenAITwoFAImportServiceRequiresImporterAndValidConfig(t *testing.T) {
	svc := NewOpenAITwoFAImportService(&twoFAImportSettings{})
	cfg, err := svc.GetConfig(context.Background())
	if err != nil || cfg.ReloginEndpoint != defaultOpenAIReloginConfig().ReloginEndpoint {
		t.Fatalf("default config = %+v, err = %v", cfg, err)
	}
	entry := OpenAITwoFAEntry{Email: "a@b.co", Password: "pw", MFASecret: "sec"}
	importer := func(context.Context, int, OpenAITwoFAEntry, map[string]any) (int64, string, error) {
		return 0, "created", nil
	}
	if _, err := svc.Start(context.Background(), entry, nil); err == nil {
		t.Fatal("expected missing-importer error")
	}
	invalid := `{"relogin_endpoint":"ftp://login.example.test","relogin_headers":{}}`
	invalidSvc := NewOpenAITwoFAImportService(&twoFAImportSettings{
		values: map[string]string{openAIReloginSettingsKey: invalid},
	})
	if _, err := invalidSvc.Start(context.Background(), entry, importer); err == nil {
		t.Fatal("expected invalid endpoint scheme to block start")
	}
}
