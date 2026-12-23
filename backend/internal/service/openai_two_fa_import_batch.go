package service

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/cookiejar"
	"net/url"
	"regexp"
	"strings"
	"sync"
	"time"

	"github.com/Wei-Shaw/sub2api/internal/pkg/openai"
	"github.com/google/uuid"
)

const (
	twoFAIdleResponseTimeout       = 60 * time.Second
	twoFAEmailCodeBaselineTimeout  = 5 * time.Second
	twoFAEmailCodeRequestTimeout   = 10 * time.Second
	twoFAEmailCodePollInterval     = 2 * time.Second
	twoFAEmailCodeWaitTimeout      = 90 * time.Second
	twoFAEmailCodeMaxResponseBytes = 64 << 10
	twoFAEmailCodeMaxAttempts      = 3
)

var (
	twoFALabeledCodePattern = regexp.MustCompile(`(?i)(?:code|otp|verification(?:[_ -]?code)?|passcode|验证码)[^0-9]{0,32}([0-9]{6})(?:[^0-9]|$)`)
	twoFAGenericCodePattern = regexp.MustCompile(`\b[0-9]{6}\b`)
)

// OpenAITwoFAImportService coordinates independent per-account login and
// import jobs directly against the configured Session Studio-compatible
// first-login service.
type OpenAITwoFAImportService struct {
	settings                 AccountTokenGuardV2Settings
	client                   *http.Client
	emailCodeClient          *http.Client
	emailCodeBaselineTimeout time.Duration
	emailCodeRequestTimeout  time.Duration
	emailCodePollInterval    time.Duration
	emailCodeWaitTimeout     time.Duration
	loginResponseTimeout     time.Duration

	mu   sync.Mutex
	jobs map[string]*openAITwoFAJobState
}

type openAITwoFAJobState struct {
	mu     sync.Mutex
	job    *OpenAITwoFAImportJob
	cancel context.CancelFunc
	expiry *time.Timer
}

func NewOpenAITwoFAImportService(settings AccountTokenGuardV2Settings) *OpenAITwoFAImportService {
	return &OpenAITwoFAImportService{
		settings:                 settings,
		client:                   &http.Client{Timeout: twoFALoginRequestTimeout},
		emailCodeClient:          newTwoFAEmailCodeClient(),
		emailCodeBaselineTimeout: twoFAEmailCodeBaselineTimeout,
		emailCodeRequestTimeout:  twoFAEmailCodeRequestTimeout,
		emailCodePollInterval:    twoFAEmailCodePollInterval,
		emailCodeWaitTimeout:     twoFAEmailCodeWaitTimeout,
		loginResponseTimeout:     twoFAIdleResponseTimeout,
		jobs:                     make(map[string]*openAITwoFAJobState),
	}
}

func newTwoFAEmailCodeClient() *http.Client {
	return &http.Client{
		CheckRedirect: func(req *http.Request, via []*http.Request) error {
			if len(via) >= 3 {
				return errors.New("too many email code URL redirects")
			}
			if _, err := ValidateOpenAIOAuthReauthURL(req.URL.String()); err != nil {
				return errors.New("email code URL redirect is invalid")
			}
			return nil
		},
	}
}

// Start validates one entry, registers an independent job and runs login,
// import and credential-operations enrollment in the background.
func (s *OpenAITwoFAImportService) Start(ctx context.Context, entry OpenAITwoFAEntry, importer OpenAITwoFAImporter) (*OpenAITwoFAImportJob, error) {
	if importer == nil {
		return nil, errors.New("importer required")
	}
	if err := ValidateOpenAITwoFAEntry(entry); err != nil {
		return nil, err
	}
	cfg, err := s.GetConfig(ctx)
	if err != nil {
		return nil, errors.New("cannot read relogin service configuration")
	}
	if err := validateOpenAIReloginConfig(cfg); err != nil {
		return nil, errors.New("relogin service configuration is invalid")
	}

	id, err := generateTwoFAJobID()
	if err != nil {
		return nil, err
	}

	s.mu.Lock()
	if len(s.jobs) >= twoFAMaxJobs {
		s.mu.Unlock()
		return nil, errors.New("too many login jobs; retry later")
	}
	if s.jobs == nil {
		s.jobs = make(map[string]*openAITwoFAJobState)
	}
	job := &OpenAITwoFAImportJob{
		ID:        id,
		Email:     entry.Email,
		Status:    OpenAITwoFAJobRunning,
		Stage:     "logging_in",
		CreatedAt: time.Now().UTC(),
	}
	jobCtx, cancel := context.WithTimeout(context.Background(), twoFALoginRequestTimeout)
	state := &openAITwoFAJobState{job: job, cancel: cancel}
	state.expiry = time.AfterFunc(twoFAJobTTL, func() {
		cancel()
		s.deleteJob(id)
	})
	s.jobs[id] = state
	s.mu.Unlock()

	go s.runJob(jobCtx, state, entry, importer)
	return state.snapshot(), nil
}

// Get returns a point-in-time snapshot of one login job, if present.
func (s *OpenAITwoFAImportService) Get(id string) (*OpenAITwoFAImportJob, bool) {
	s.mu.Lock()
	state, ok := s.jobs[id]
	s.mu.Unlock()
	if !ok {
		return nil, false
	}
	return state.snapshot(), true
}

func (s *OpenAITwoFAImportService) Delete(id string) {
	s.mu.Lock()
	state, ok := s.jobs[id]
	if ok {
		delete(s.jobs, id)
	}
	s.mu.Unlock()
	if ok {
		state.cancel()
	}
	if ok && state.expiry != nil {
		state.expiry.Stop()
	}
}

func (s *OpenAITwoFAImportService) deleteJob(id string) {
	s.mu.Lock()
	state, ok := s.jobs[id]
	if ok {
		delete(s.jobs, id)
	}
	s.mu.Unlock()
	if ok && state.expiry != nil {
		state.expiry.Stop()
	}
}

func (s *openAITwoFAJobState) snapshot() *OpenAITwoFAImportJob {
	s.mu.Lock()
	defer s.mu.Unlock()
	copy := *s.job
	return &copy
}

func generateTwoFAJobID() (string, error) {
	buf := make([]byte, 16)
	if _, err := rand.Read(buf); err != nil {
		return "", err
	}
	return "2fa_" + hex.EncodeToString(buf), nil
}

func (s *OpenAITwoFAImportService) runJob(ctx context.Context, state *openAITwoFAJobState, entry OpenAITwoFAEntry, importer OpenAITwoFAImporter) {
	defer func() {
		if recover() != nil {
			s.finishJob(state, OpenAITwoFAJobFailed, "importing", "internal_error", "", 0)
		}
	}()

	credential, err := s.loginWithProgress(ctx, entry, func(progress twoFAProgress) {
		s.setJobProgress(state, progress)
	})
	if err != nil {
		s.finishJob(state, OpenAITwoFAJobFailed, "logging_in", sanitizeTwoFALoginError(err), "", 0)
		return
	}
	if !s.setStage(state, "importing") {
		return
	}
	accountID, action, err := importer(ctx, 0, entry, credential)
	if err != nil {
		s.finishJob(state, OpenAITwoFAJobFailed, "importing", sanitizeTwoFALoginError(err), "", 0)
		return
	}
	switch action {
	case "created", "updated", "skipped":
		s.finishJob(state, OpenAITwoFAJobSucceeded, "", "", action, accountID)
	default:
		s.finishJob(state, OpenAITwoFAJobFailed, "importing", "import_failed", "", 0)
	}
}

func (s *OpenAITwoFAImportService) setStage(state *openAITwoFAJobState, stage string) bool {
	state.mu.Lock()
	defer state.mu.Unlock()
	if state.job.Status != OpenAITwoFAJobRunning {
		return false
	}
	state.job.Stage = stage
	return true
}

func (s *OpenAITwoFAImportService) finishJob(state *openAITwoFAJobState, status, stage, message, action string, accountID int64) {
	s.mu.Lock()
	defer s.mu.Unlock()
	state.mu.Lock()
	defer state.mu.Unlock()
	if state.job.Status != OpenAITwoFAJobRunning {
		return
	}
	state.job.Status = status
	state.job.Stage = stage
	state.job.Message = message
	state.job.Action = action
	state.job.AccountID = accountID
	state.job.QueuePosition = 0
	state.job.WaitingSeconds = 0
}

// login performs the HTTP exchange with Session Studio using its relogin
// protocol. A password/TOTP login may transition to an email-code challenge;
// when a fourth credential field is present, the verification code is fetched
// directly from that URL and submitted through the resume action.
func (s *OpenAITwoFAImportService) login(ctx context.Context, entry OpenAITwoFAEntry) (map[string]any, error) {
	return s.loginWithProgress(ctx, entry, nil)
}

func (s *OpenAITwoFAImportService) loginWithProgress(ctx context.Context, entry OpenAITwoFAEntry, onProgress func(twoFAProgress)) (map[string]any, error) {
	cfg, err := s.GetConfig(ctx)
	if err != nil {
		return nil, errors.New("login_service_config_unavailable")
	}
	requestJar, err := cookiejar.New(nil)
	if err != nil {
		return nil, errors.New("login_session_init_failed")
	}
	requestHeaders := resolveOpenAIReloginHeaders(cfg.ReloginHeaders)
	baselineCode := ""
	if entry.EmailCodeURL != "" {
		baselineCode = s.baselineEmailCode(ctx, entry.EmailCodeURL)
	}
	outcome, err := s.requestTwoFALogin(ctx, map[string]any{
		"action":     "start",
		"email":      entry.Email,
		"auth_mode":  "password_2fa",
		"password":   entry.Password,
		"mfa_secret": entry.MFASecret,
	}, cfg, requestHeaders, requestJar, onProgress)
	if err != nil {
		return nil, err
	}

	seenCodes := make(map[string]bool)
	if baselineCode != "" {
		seenCodes[baselineCode] = true
	}
	for attempt := 0; outcome.Challenge != nil; attempt++ {
		challenge := outcome.Challenge
		challengeType := strings.ToLower(strings.TrimSpace(challenge.Type))
		if strings.Contains(challengeType, "phone") {
			return nil, errors.New("phone_verification_required")
		}
		if challengeType != "email_otp" {
			return nil, errors.New("unsupported_verification_required")
		}
		if entry.EmailCodeURL == "" {
			return nil, errors.New("email_verification_required")
		}
		if attempt >= twoFAEmailCodeMaxAttempts {
			return nil, errors.New("email_code_rejected")
		}
		code, waitErr := s.waitForEmailCode(ctx, entry.EmailCodeURL, seenCodes)
		if waitErr != nil {
			return nil, waitErr
		}
		seenCodes[code] = true
		outcome, err = s.requestTwoFALogin(ctx, map[string]any{
			"action":       "resume",
			"challenge_id": challenge.ID,
			"email_code":   code,
		}, cfg, requestHeaders, requestJar, onProgress)
		if err != nil {
			return nil, err
		}
	}
	if outcome.Credential == nil {
		return nil, errors.New("login_no_result")
	}
	if err := validateTwoFALoginCredential(entry.Email, outcome.Credential); err != nil {
		return nil, err
	}
	return outcome.Credential, nil
}

func resolveOpenAIReloginHeaders(configured map[string]string) map[string]string {
	clientID := uuid.NewString()
	resolved := make(map[string]string, len(configured))
	for name, value := range configured {
		resolved[name] = strings.ReplaceAll(value, "{{uuid}}", clientID)
	}
	return resolved
}

type twoFAChallenge struct {
	ID     string
	Type   string
	Reason string
}

type twoFAProgress struct {
	Status         string
	Position       int
	WaitingSeconds int
}

type twoFAReloginOutcome struct {
	Credential map[string]any
	Challenge  *twoFAChallenge
}

func (s *OpenAITwoFAImportService) requestTwoFALogin(ctx context.Context, requestBody map[string]any, cfg OpenAIReloginConfig, headers map[string]string, jar http.CookieJar, onProgress func(twoFAProgress)) (*twoFAReloginOutcome, error) {
	parsedEndpoint, err := url.Parse(cfg.ReloginEndpoint)
	if err != nil || parsedEndpoint.Scheme != "https" || parsedEndpoint.Host == "" {
		return nil, errors.New("login_service_unreachable")
	}
	origin := parsedEndpoint.Scheme + "://" + parsedEndpoint.Host
	body, err := json.Marshal(requestBody)
	if err != nil {
		return nil, errors.New("build_request_failed")
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, cfg.ReloginEndpoint, bytes.NewReader(body))
	if err != nil {
		return nil, errors.New("build_request_failed")
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Accept", "application/x-ndjson")
	req.Header.Set("Origin", origin)
	req.Header.Set("Referer", origin+"/")
	req.Header.Set("User-Agent", "Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/131.0")
	for name, value := range headers {
		req.Header.Set(name, value)
	}

	requestClient := *s.client
	requestClient.Jar = jar
	resp, err := requestClient.Do(req)
	if err != nil {
		return nil, errors.New("login_service_unreachable")
	}
	defer resp.Body.Close()

	if resp.StatusCode >= 400 {
		return nil, fmt.Errorf("login_service_error_%d", resp.StatusCode)
	}

	return s.readTwoFALoginResponse(ctx, resp.Body, onProgress)
}

var errTwoFALoginRejected = errors.New("login_rejected")

type twoFADecodeResult struct {
	event map[string]any
	err   error
}

type twoFAReadingLimiter struct {
	reader io.Reader
	read   int64
}

func (r *twoFAReadingLimiter) Read(buffer []byte) (int, error) {
	n, err := r.reader.Read(buffer)
	r.read += int64(n)
	return n, err
}

// readTwoFALoginResponse incrementally decodes ordinary JSON and NDJSON alike.
// It returns as soon as a terminal result object is complete instead of waiting
// for the server to close the connection. If no complete event arrives within
// the idle window, the job fails visibly instead of remaining "logging in".
func (s *OpenAITwoFAImportService) readTwoFALoginResponse(ctx context.Context, body io.ReadCloser, onProgress func(twoFAProgress)) (*twoFAReloginOutcome, error) {
	limiter := &twoFAReadingLimiter{reader: io.LimitReader(body, twoFAMaxResponseBytes+1)}
	decoder := json.NewDecoder(limiter)
	idleTimeout := s.loginResponseTimeout
	if idleTimeout <= 0 {
		idleTimeout = twoFAIdleResponseTimeout
	}
	for {
		resultCh := make(chan twoFADecodeResult, 1)
		go func() {
			var event map[string]any
			err := decoder.Decode(&event)
			resultCh <- twoFADecodeResult{event: event, err: err}
		}()
		timer := time.NewTimer(idleTimeout)
		var decoded twoFADecodeResult
		select {
		case decoded = <-resultCh:
			if !timer.Stop() {
				select {
				case <-timer.C:
				default:
				}
			}
		case <-ctx.Done():
			_ = body.Close()
			timer.Stop()
			if errors.Is(ctx.Err(), context.DeadlineExceeded) {
				return nil, errors.New("login_service_timeout")
			}
			return nil, errors.New("login_cancelled")
		case <-timer.C:
			_ = body.Close()
			return nil, errors.New("login_response_timeout")
		}
		if limiter.read > twoFAMaxResponseBytes {
			return nil, errors.New("login_response_too_large")
		}
		if decoded.err != nil {
			if errors.Is(decoded.err, io.EOF) {
				return nil, errors.New("login_no_result")
			}
			if ctx.Err() != nil {
				if errors.Is(ctx.Err(), context.DeadlineExceeded) {
					return nil, errors.New("login_service_timeout")
				}
				return nil, errors.New("login_cancelled")
			}
			return nil, errors.New("login_read_error")
		}
		outcome, parseErr := parseTwoFALoginEventMap(decoded.event)
		if parseErr != nil {
			if errors.Is(parseErr, errTwoFALoginRejected) {
				return nil, normalizeTwoFARejection(parseErr)
			}
			return nil, errors.New("login_read_error")
		}
		if outcome != nil {
			return outcome, nil
		}
		if progress, ok := parseTwoFAProgressEvent(decoded.event); ok && onProgress != nil {
			onProgress(progress)
		}
	}
}

func parseTwoFAProgressEvent(event map[string]any) (twoFAProgress, bool) {
	if twoFAStringValue(event["type"]) != "progress" {
		return twoFAProgress{}, false
	}
	return twoFAProgress{
		Status:         twoFAStringValue(event["status"]),
		Position:       twoFAIntValue(event["position"]),
		WaitingSeconds: twoFAIntValue(event["waiting_seconds"]),
	}, true
}

func twoFAIntValue(value any) int {
	switch typed := value.(type) {
	case float64:
		return int(typed)
	case json.Number:
		parsed, _ := typed.Int64()
		return int(parsed)
	default:
		return 0
	}
}

func (s *OpenAITwoFAImportService) setJobProgress(state *openAITwoFAJobState, progress twoFAProgress) {
	state.mu.Lock()
	defer state.mu.Unlock()
	if state.job.Status != OpenAITwoFAJobRunning {
		return
	}
	if strings.EqualFold(progress.Status, "queued") {
		state.job.Stage = "queued"
		state.job.QueuePosition = progress.Position
		state.job.WaitingSeconds = progress.WaitingSeconds
		return
	}
	state.job.Stage = "logging_in"
	state.job.QueuePosition = 0
	state.job.WaitingSeconds = 0
}

// parseTwoFALoginEvent decodes one JSON event for tests and non-streaming
// callers, then delegates to the shared event mapper.
func parseTwoFALoginEvent(line []byte) (*twoFAReloginOutcome, error) {
	var event map[string]any
	if err := json.Unmarshal(line, &event); err != nil {
		return nil, err
	}
	return parseTwoFALoginEventMap(event)
}

func parseTwoFALoginEventMap(event map[string]any) (*twoFAReloginOutcome, error) {
	if event == nil {
		return nil, nil
	}
	eventType := twoFAStringValue(event["type"])
	payload, _ := event["payload"].(map[string]any)
	credential, _ := event["credential"].(map[string]any)
	if payload == nil {
		if _, exists := event["error"]; exists {
			if eventType == "" {
				eventType = "error"
			}
			payload = event
		} else if status := twoFAStringValue(event["status"]); status != "" {
			if eventType == "" {
				eventType = "result"
			}
			payload = event
		}
	}

	if cred := credentialFromTwoFAEvent(credential, payload); cred != nil {
		return &twoFAReloginOutcome{Credential: cred}, nil
	}

	if eventType == "result" || eventType == "error" {
		if strings.EqualFold(twoFAStringValue(payload["status"]), "challenge_required") {
			challengeRaw, _ := payload["challenge"].(map[string]any)
			challenge := &twoFAChallenge{
				ID:     twoFAStringValue(challengeRaw["id"]),
				Type:   twoFAStringValue(challengeRaw["type"]),
				Reason: twoFAStringValue(challengeRaw["reason"]),
			}
			if challenge.ID == "" || challenge.Type == "" {
				return nil, fmt.Errorf("%w: invalid_challenge", errTwoFALoginRejected)
			}
			return &twoFAReloginOutcome{Challenge: challenge}, nil
		}
		if code := twoFAEventErrorCode(payload); code != "" {
			return nil, fmt.Errorf("%w: %s", errTwoFALoginRejected, code)
		}
		return nil, errTwoFALoginRejected
	}
	return nil, nil
}

func credentialFromTwoFAEvent(credential, payload map[string]any) map[string]any {
	if hasTwoFACredentialToken(credential) {
		return sanitizeTwoFACredential(credential)
	}
	if payload != nil {
		if inner, ok := payload["credential"].(map[string]any); ok && hasTwoFACredentialToken(inner) {
			return sanitizeTwoFACredential(inner)
		}
		if hasTwoFACredentialToken(payload) {
			return sanitizeTwoFACredential(payload)
		}
	}
	return nil
}

func hasTwoFACredentialToken(m map[string]any) bool {
	if m == nil {
		return false
	}
	v, ok := m["access_token"].(string)
	return ok && v != ""
}

// sanitizeTwoFACredential strips everything except the OAuth token fields the
// account importer consumes. Login secrets and arbitrary worker payloads are
// never persisted.
func sanitizeTwoFACredential(raw map[string]any) map[string]any {
	allowed := []string{
		"access_token", "refresh_token", "id_token", "email", "client_id",
		"plan_type", "expires_at", "account_id", "chatgpt_account_id",
		"user_id", "chatgpt_user_id",
	}
	out := make(map[string]any, len(allowed))
	for _, key := range allowed {
		if v, ok := raw[key]; ok {
			out[key] = v
		}
	}
	if !hasTwoFACredentialToken(out) {
		return nil
	}
	return out
}

// Login succeeded only when the provider-issued identity belongs to the
// requested email and was issued to the Codex OAuth client used by this
// application. A token from another OpenAI OAuth client cannot be relabeled
// locally without breaking refresh and upstream access.
func validateTwoFALoginCredential(expectedEmail string, credential map[string]any) error {
	for _, key := range []string{"access_token", "refresh_token", "id_token"} {
		if value, _ := credential[key].(string); strings.TrimSpace(value) == "" {
			return errors.New("login_credentials_incomplete")
		}
	}
	idToken, _ := credential["id_token"].(string)
	claims, err := openai.ParseIDToken(idToken)
	if err != nil || claims == nil {
		return errors.New("login_identity_unverified")
	}
	if !strings.EqualFold(strings.TrimSpace(claims.Email), strings.TrimSpace(expectedEmail)) {
		return errors.New("login_identity_mismatch")
	}
	for _, audience := range claims.Aud {
		if strings.TrimSpace(audience) == openai.ClientID {
			return nil
		}
	}
	return errors.New("login_provider_mismatch")
}

func twoFAEventErrorCode(payload map[string]any) string {
	if payload == nil {
		return ""
	}
	code := ""
	if errMap, ok := payload["error"].(map[string]any); ok {
		code = safeTwoFAErrorToken(twoFAStringValue(errMap["code"]))
		if code == "" {
			code = safeTwoFAErrorToken(twoFAStringValue(errMap["detail"]))
		}
	}
	if code == "" {
		for _, key := range []string{"code", "detail", "error", "reason"} {
			if code = safeTwoFAErrorToken(twoFAStringValue(payload[key])); code != "" {
				break
			}
		}
	}
	if code == "" {
		return ""
	}
	if diagnostics := twoFAEventErrorDiagnostics(payload); diagnostics != "" {
		return code + " " + diagnostics
	}
	return code
}

// keepTwoFAEventErrorDiagnostics retains only bounded enum-like fields returned
// by Session Studio. Free-form messages are deliberately dropped because they
// may echo provider responses or account data.
func twoFAEventErrorDiagnostics(payload map[string]any) string {
	if payload == nil {
		return ""
	}
	sources := []map[string]any{payload}
	if errMap, ok := payload["error"].(map[string]any); ok {
		sources = append(sources, errMap)
	}
	if diagnostics, ok := payload["diagnostics"].(map[string]any); ok {
		sources = append(sources, diagnostics)
	}
	seen := make(map[string]bool)
	parts := make([]string, 0, 4)
	for _, source := range sources {
		for _, field := range []string{"stage", "oauth_step", "oauth_reason"} {
			if seen[field] {
				continue
			}
			token := safeTwoFAErrorToken(twoFAStringValue(source[field]))
			if token == "" {
				continue
			}
			seen[field] = true
			parts = append(parts, field+"="+token)
		}
		if seen["provider_status"] {
			continue
		}
		if status, ok := twoFAProviderStatus(source["provider_status"]); ok {
			seen["provider_status"] = true
			parts = append(parts, "provider_status="+status)
		}
	}
	return strings.Join(parts, " ")
}

func twoFAProviderStatus(value any) (string, bool) {
	status, ok := value.(float64)
	if !ok || status < 100 || status > 599 || status != float64(int(status)) {
		return "", false
	}
	return fmt.Sprintf("%d", int(status)), true
}

func twoFAStringValue(value any) string {
	text, _ := value.(string)
	return strings.TrimSpace(text)
}

func safeTwoFAErrorToken(raw string) string {
	token := strings.ToLower(strings.TrimSpace(raw))
	if token == "" || len(token) > 80 {
		return ""
	}
	for _, char := range token {
		if (char < 'a' || char > 'z') && (char < '0' || char > '9') && char != '_' && char != '-' {
			return ""
		}
	}
	return token
}

func normalizeTwoFARejection(err error) error {
	raw := strings.TrimSpace(strings.TrimPrefix(err.Error(), errTwoFALoginRejected.Error()))
	raw = strings.TrimSpace(strings.TrimPrefix(raw, ":"))
	fields := strings.Fields(raw)
	if len(fields) == 0 {
		return err
	}
	code := fields[0]
	diagnostics := strings.TrimSpace(strings.TrimPrefix(raw, code))
	if strings.Contains(code, "phone") {
		return errors.New("phone_verification_required")
	}
	switch code {
	case "challenge_not_found", "challenge_expired", "challenge_cancelled":
		return errors.New("challenge_not_found")
	case "email_code_invalid", "email_code_expired", "email_code_failed",
		"email_otp_incorrect", "email_otp_expired", "email_otp_verification_failed",
		"wrong_email_otp_code":
		return errors.New("email_code_rejected")
	case "oauth_authorization_incomplete":
		if diagnostics != "" {
			return errors.New(code + " " + diagnostics)
		}
		return errors.New(code)
	case "oauth_login_required":
		if diagnostics != "" {
			return errors.New(code + " " + diagnostics)
		}
		return errors.New(code)
	case "security_challenge", "security_challenge_required",
		"human_verification", "human_verification_required":
		return errors.New("human_verification_required")
	default:
		return err
	}
}

func (s *OpenAITwoFAImportService) baselineEmailCode(ctx context.Context, rawURL string) string {
	requestCtx, cancel := context.WithTimeout(ctx, s.emailCodeBaselineTimeout)
	defer cancel()
	code, err := s.fetchEmailCodeOnce(requestCtx, rawURL)
	if err != nil {
		return ""
	}
	return code
}

func (s *OpenAITwoFAImportService) waitForEmailCode(ctx context.Context, rawURL string, seen map[string]bool) (string, error) {
	deadline := time.Now().Add(s.emailCodeWaitTimeout)
	failures := 0
	for {
		code, err := s.fetchEmailCodeOnce(ctx, rawURL)
		if err == nil {
			failures = 0
			if code != "" && !seen[code] {
				return code, nil
			}
		} else {
			failures++
			if failures >= 5 {
				return "", errors.New("email_code_request_failed")
			}
		}
		remaining := time.Until(deadline)
		if remaining <= 0 {
			if failures > 0 {
				return "", errors.New("email_code_request_failed")
			}
			return "", errors.New("email_code_timeout")
		}
		wait := s.emailCodePollInterval
		if wait > remaining {
			wait = remaining
		}
		timer := time.NewTimer(wait)
		select {
		case <-ctx.Done():
			timer.Stop()
			return "", ctx.Err()
		case <-timer.C:
		}
	}
}

func (s *OpenAITwoFAImportService) fetchEmailCodeOnce(ctx context.Context, rawURL string) (string, error) {
	validated, err := ValidateOpenAIOAuthReauthURL(rawURL)
	if err != nil {
		return "", errors.New("email_code_url_invalid")
	}
	requestCtx, cancel := context.WithTimeout(ctx, s.emailCodeRequestTimeout)
	defer cancel()
	req, err := http.NewRequestWithContext(requestCtx, http.MethodGet, validated.String(), nil)
	if err != nil {
		return "", errors.New("email_code_request_failed")
	}
	req.Header.Set("Accept", "application/json, text/plain")
	resp, err := s.emailCodeClient.Do(req)
	if err != nil {
		return "", errors.New("email_code_request_failed")
	}
	defer resp.Body.Close()
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return "", errors.New("email_code_request_failed")
	}
	body, err := io.ReadAll(io.LimitReader(resp.Body, twoFAEmailCodeMaxResponseBytes+1))
	if err != nil || len(body) > twoFAEmailCodeMaxResponseBytes {
		return "", errors.New("email_code_request_failed")
	}
	code, _ := extractTwoFAEmailCode(body)
	return code, nil
}

func extractTwoFAEmailCode(body []byte) (string, bool) {
	trimmed := bytes.TrimSpace(body)
	if code, ok := twoFASixDigitCode(string(trimmed)); ok {
		return code, true
	}
	decoder := json.NewDecoder(bytes.NewReader(trimmed))
	decoder.UseNumber()
	var value any
	if err := decoder.Decode(&value); err == nil {
		if code, ok := findTwoFAEmailCode(value); ok {
			return code, true
		}
	}
	return extractTwoFAEmailCodeFromText(string(trimmed))
}

func findTwoFAEmailCode(value any) (string, bool) {
	switch current := value.(type) {
	case string:
		return extractTwoFAEmailCodeFromText(current)
	case map[string]any:
		for _, key := range []string{
			"code", "email_code", "emailCode", "otp", "verification_code", "verificationCode",
		} {
			if code, ok := twoFASixDigitCode(current[key]); ok {
				return code, true
			}
		}
		for _, key := range []string{"data", "result", "message", "mail", "latest"} {
			if nested, ok := current[key]; ok {
				if code, found := findTwoFAEmailCode(nested); found {
					return code, true
				}
			}
		}
		for _, nested := range current {
			if code, found := findTwoFAEmailCode(nested); found {
				return code, true
			}
		}
	case []any:
		for _, item := range current {
			if code, found := findTwoFAEmailCode(item); found {
				return code, true
			}
		}
	}
	return "", false
}

func extractTwoFAEmailCodeFromText(text string) (string, bool) {
	if match := twoFALabeledCodePattern.FindStringSubmatch(text); len(match) == 2 {
		return match[1], true
	}
	if match := twoFAGenericCodePattern.FindString(text); match != "" && strings.TrimSpace(text) == match {
		return match, true
	}
	return "", false
}

func twoFASixDigitCode(value any) (string, bool) {
	var raw string
	switch current := value.(type) {
	case string:
		raw = strings.TrimSpace(current)
	case json.Number:
		raw = current.String()
	default:
		return "", false
	}
	if len(raw) != 6 {
		return "", false
	}
	for _, char := range raw {
		if char < '0' || char > '9' {
			return "", false
		}
	}
	return raw, true
}

// sanitizeTwoFALoginError reduces any error to a short, non-sensitive token so
// passwords or upstream bodies never leak into job status output.
func sanitizeTwoFALoginError(err error) string {
	if err == nil {
		return ""
	}
	msg := err.Error()
	if len(msg) > 200 {
		msg = msg[:200]
	}
	return msg
}
