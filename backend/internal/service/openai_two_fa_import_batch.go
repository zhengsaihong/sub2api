package service

import (
	"bufio"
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
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"github.com/Wei-Shaw/sub2api/internal/pkg/openai"
	"github.com/google/uuid"
)

const defaultOpenAITwoFALoginEndpoint = "https://session.ameng2027.xyz/api/v1/relogin"

const (
	twoFAEmailCodeBaselineTimeout  = 5 * time.Second
	twoFAEmailCodeRequestTimeout   = 10 * time.Second
	twoFAEmailCodePollInterval     = 2 * time.Second
	twoFAEmailCodeWaitTimeout      = 90 * time.Second
	twoFAEmailCodeMaxResponseBytes = 64 << 10
	twoFAEmailCodeMaxAttempts      = 3
)

// OpenAITwoFAImportService coordinates batch login jobs directly against the
// configured Session Studio-compatible first-login service.
type OpenAITwoFAImportService struct {
	endpoint                 string
	authToken                string // optional bearer token for OPENAI_TWO_FA_LOGIN_TOKEN
	client                   *http.Client
	emailCodeClient          *http.Client
	localRuntimeDir          string
	emailCodeBaselineTimeout time.Duration
	emailCodeRequestTimeout  time.Duration
	emailCodePollInterval    time.Duration
	emailCodeWaitTimeout     time.Duration

	mu      sync.Mutex
	batches map[string]*openAITwoFABatchState
}

type openAITwoFABatchState struct {
	mu     sync.Mutex
	batch  *openAITwoFABatchInternal
	cancel context.CancelFunc
	expiry *time.Timer
}

type openAITwoFABatchInternal struct {
	ID        string
	Status    string
	CreatedAt time.Time
	Tasks     []*openAITwoFATaskInternal
}

type openAITwoFATaskInternal struct {
	Index     int
	Email     string
	Status    OpenAITwoFATaskStatus
	Message   string
	AccountID int64
}

// NewOpenAITwoFAImportService selects one deterministic login engine:
// explicit OPENAI_TWO_FA_LOGIN_ENDPOINT wins, otherwise the bundled local
// runtime is used, otherwise the legacy Session Studio endpoint is retained
// for non-container development.
func NewOpenAITwoFAImportService() *OpenAITwoFAImportService {
	runtimeDir := strings.TrimSpace(os.Getenv("SUB2API_REAUTH_RUNTIME_ROOT"))
	endpoint := strings.TrimSpace(os.Getenv("OPENAI_TWO_FA_LOGIN_ENDPOINT"))
	if endpoint == "" && runtimeDir == "" {
		endpoint = defaultOpenAITwoFALoginEndpoint
	}
	if endpoint != "" {
		if u, err := url.Parse(endpoint); err != nil || (u.Scheme != "https" && u.Scheme != "http") {
			endpoint = ""
		}
	}
	if endpoint != "" {
		runtimeDir = ""
	} else if runtimeDir != "" {
		if absolute, err := filepath.Abs(runtimeDir); err == nil {
			runtimeDir = absolute
		}
	}
	authToken := strings.TrimSpace(os.Getenv("OPENAI_TWO_FA_LOGIN_TOKEN"))
	return &OpenAITwoFAImportService{
		endpoint:                 endpoint,
		authToken:                authToken,
		client:                   &http.Client{Timeout: twoFALoginRequestTimeout},
		emailCodeClient:          newTwoFAEmailCodeClient(),
		localRuntimeDir:          runtimeDir,
		emailCodeBaselineTimeout: twoFAEmailCodeBaselineTimeout,
		emailCodeRequestTimeout:  twoFAEmailCodeRequestTimeout,
		emailCodePollInterval:    twoFAEmailCodePollInterval,
		emailCodeWaitTimeout:     twoFAEmailCodeWaitTimeout,
		batches:                  make(map[string]*openAITwoFABatchState),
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

// EndpointConfigured reports whether a login endpoint is available.
func (s *OpenAITwoFAImportService) EndpointConfigured() bool {
	return s.localRuntimeDir != "" || s.endpoint != ""
}

// Start validates entries, registers a batch and launches background login workers.
// The returned snapshot reflects the initial state; poll with Get.
func (s *OpenAITwoFAImportService) Start(entries []OpenAITwoFAEntry, loginProxyURL string, importer OpenAITwoFAImporter) (*OpenAITwoFABatchSnapshot, error) {
	if !s.EndpointConfigured() {
		return nil, errors.New("login endpoint not configured")
	}
	if s.localRuntimeDir == "" {
		if u, err := url.Parse(s.endpoint); err != nil || (u.Scheme != "https" && u.Scheme != "http") {
			return nil, errors.New("login endpoint must be an http or https URL")
		}
	}
	if importer == nil {
		return nil, errors.New("importer required")
	}
	if len(entries) == 0 {
		return nil, errors.New("no entries")
	}
	if len(entries) > twoFAMaxEntries {
		return nil, fmt.Errorf("batch too large: maximum %d entries", twoFAMaxEntries)
	}
	for _, e := range entries {
		if err := ValidateOpenAITwoFAEntry(e); err != nil {
			return nil, err
		}
	}

	id, err := generateTwoFABatchID()
	if err != nil {
		return nil, err
	}

	batch := &openAITwoFABatchInternal{
		ID:        id,
		Status:    "running",
		CreatedAt: time.Now().UTC(),
		Tasks:     make([]*openAITwoFATaskInternal, len(entries)),
	}
	for i := range entries {
		batch.Tasks[i] = &openAITwoFATaskInternal{
			Index:  i,
			Email:  entries[i].Email,
			Status: TwoFAStatusWaiting,
		}
	}

	ctx, cancel := context.WithCancel(context.Background())
	state := &openAITwoFABatchState{batch: batch, cancel: cancel}
	state.expiry = time.AfterFunc(twoFABatchTTL, func() {
		cancel()
		s.deleteBatch(id)
	})

	s.mu.Lock()
	s.batches[id] = state
	s.mu.Unlock()

	go s.runBatch(ctx, state, append([]OpenAITwoFAEntry(nil), entries...), loginProxyURL, importer)
	return state.snapshot(), nil
}

// Get returns a point-in-time snapshot of a batch, if present.
func (s *OpenAITwoFAImportService) Get(id string) (*OpenAITwoFABatchSnapshot, bool) {
	s.mu.Lock()
	state, ok := s.batches[id]
	s.mu.Unlock()
	if !ok {
		return nil, false
	}
	return state.snapshot(), true
}

func (s *OpenAITwoFAImportService) deleteBatch(id string) {
	s.mu.Lock()
	state, ok := s.batches[id]
	if ok {
		delete(s.batches, id)
	}
	s.mu.Unlock()
	if ok && state.expiry != nil {
		state.expiry.Stop()
	}
}

func (s *openAITwoFABatchState) snapshot() *OpenAITwoFABatchSnapshot {
	s.mu.Lock()
	defer s.mu.Unlock()
	snap := &OpenAITwoFABatchSnapshot{
		ID:        s.batch.ID,
		Status:    s.batch.Status,
		CreatedAt: s.batch.CreatedAt,
		Tasks:     make([]OpenAITwoFATaskSnapshot, len(s.batch.Tasks)),
	}
	for i, t := range s.batch.Tasks {
		snap.Tasks[i] = OpenAITwoFATaskSnapshot{
			Index:     t.Index,
			Email:     t.Email,
			Status:    t.Status,
			Message:   t.Message,
			AccountID: t.AccountID,
		}
	}
	return snap
}

func generateTwoFABatchID() (string, error) {
	buf := make([]byte, 16)
	if _, err := rand.Read(buf); err != nil {
		return "", err
	}
	return "2fa_" + hex.EncodeToString(buf), nil
}

func (s *OpenAITwoFAImportService) runBatch(ctx context.Context, state *openAITwoFABatchState, entries []OpenAITwoFAEntry, loginProxyURL string, importer OpenAITwoFAImporter) {
	defer func() {
		state.mu.Lock()
		state.batch.Status = "finished"
		state.mu.Unlock()
	}()

	batch := state.batch
	sem := make(chan struct{}, twoFAMaxConcurrent)
	var wg sync.WaitGroup
	for i := range entries {
		select {
		case <-ctx.Done():
			for _, t := range batch.Tasks {
				state.mu.Lock()
				if t.Status == TwoFAStatusWaiting {
					t.Status = TwoFAStatusFailed
					if t.Message == "" {
						t.Message = "cancelled"
					}
				}
				state.mu.Unlock()
			}
			wg.Wait()
			return
		case sem <- struct{}{}:
		}
		wg.Add(1)
		task := batch.Tasks[i]
		entry := entries[i]
		entries[i] = OpenAITwoFAEntry{}
		go func() {
			defer wg.Done()
			defer func() { <-sem }()
			defer func() {
				if r := recover(); r != nil {
					state.mu.Lock()
					task.Status = TwoFAStatusFailed
					task.Message = "internal_error"
					state.mu.Unlock()
				}
			}()
			s.processEntry(ctx, state, task, entry, loginProxyURL, importer)
		}()
	}
	wg.Wait()
}

func (s *OpenAITwoFAImportService) processEntry(ctx context.Context, state *openAITwoFABatchState, task *openAITwoFATaskInternal, entry OpenAITwoFAEntry, loginProxyURL string, importer OpenAITwoFAImporter) {
	setStatus := func(st OpenAITwoFATaskStatus, msg string) {
		state.mu.Lock()
		task.Status = st
		task.Message = msg
		state.mu.Unlock()
	}

	setStatus(TwoFAStatusLoggingIn, "")
	credential, err := s.login(ctx, entry, loginProxyURL)
	if err != nil {
		setStatus(TwoFAStatusFailed, sanitizeTwoFALoginError(err))
		return
	}

	setStatus(TwoFAStatusImporting, "")
	accountID, action, err := importer(ctx, task.Index, entry, credential)
	if err != nil {
		setStatus(TwoFAStatusImportFailed, sanitizeTwoFALoginError(err))
		return
	}
	switch action {
	case "created", "updated":
		state.mu.Lock()
		task.Status = TwoFAStatusDone
		task.AccountID = accountID
		task.Message = ""
		state.mu.Unlock()
	case "skipped":
		setStatus(TwoFAStatusSkipped, "")
	default:
		setStatus(TwoFAStatusImportFailed, "import_failed")
	}
}

// login performs the HTTP exchange with Session Studio using its relogin
// protocol. A password/TOTP login may transition to an email-code challenge;
// when a fourth credential field is present, the verification code is fetched
// directly from that URL and submitted through the resume action.
func (s *OpenAITwoFAImportService) login(ctx context.Context, entry OpenAITwoFAEntry, loginProxyURL string) (map[string]any, error) {
	if s.localRuntimeDir != "" {
		return s.loginWithLocalRuntime(ctx, entry, loginProxyURL)
	}
	_ = loginProxyURL // Session Studio first-login uses the service-side egress.
	requestJar, err := cookiejar.New(nil)
	if err != nil {
		return nil, errors.New("login_session_init_failed")
	}
	requestClientID := uuid.NewString()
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
	}, requestClientID, requestJar)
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
		}, requestClientID, requestJar)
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

type localTwoFALoginRequest struct {
	Email      string `json:"email"`
	Password   string `json:"password"`
	TOTPSecret string `json:"totp_secret"`
	ProxyURL   string `json:"proxy_url,omitempty"`
}

type localTwoFALoginResponse struct {
	Status     string         `json:"status"`
	ErrorCode  string         `json:"error_code"`
	Credential map[string]any `json:"credential"`
}

func (s *OpenAITwoFAImportService) loginWithLocalRuntime(ctx context.Context, entry OpenAITwoFAEntry, loginProxyURL string) (map[string]any, error) {
	runtimePython := filepath.Join(s.localRuntimeDir, "python")
	runtimeWorker := filepath.Join(s.localRuntimeDir, "worker.py")
	runtimeNode := filepath.Join(s.localRuntimeDir, "node")
	runtimeToSub2 := filepath.Join(s.localRuntimeDir, "tosub2")
	required := []string{
		runtimePython,
		runtimeWorker,
		runtimeNode,
		filepath.Join(runtimeToSub2, "src", "protocol-login.mjs"),
		filepath.Join(runtimeToSub2, "src", "tls-transport.mjs"),
	}
	for _, path := range required {
		info, err := os.Stat(path)
		if err != nil || info.IsDir() {
			return nil, errors.New("local_login_runtime_unavailable")
		}
	}
	requestBody, err := json.Marshal(localTwoFALoginRequest{
		Email:      entry.Email,
		Password:   entry.Password,
		TOTPSecret: entry.MFASecret,
		ProxyURL:   strings.TrimSpace(loginProxyURL),
	})
	if err != nil {
		return nil, errors.New("local_login_invalid_request")
	}
	runCtx, cancel := context.WithTimeout(ctx, twoFALoginRequestTimeout)
	defer cancel()
	cmd := exec.CommandContext(runCtx, runtimePython, runtimeWorker, "--isolated-login")
	cmd.Dir = s.localRuntimeDir
	cmd.Env = []string{
		"PATH=/usr/local/bin:/usr/bin:/bin",
		"LANG=C.UTF-8",
		"PYTHONUNBUFFERED=1",
		"PYTHONDONTWRITEBYTECODE=1",
		"TOSUB2_ROOT=" + runtimeToSub2,
		"TOSUB2_PYTHON=" + runtimePython,
		"NODE_EXECUTABLE=" + runtimeNode,
	}
	cmd.Stdin = bytes.NewReader(requestBody)
	var stdout bytes.Buffer
	cmd.Stdout = &stdout
	cmd.Stderr = io.Discard
	runErr := cmd.Run()
	if errors.Is(runCtx.Err(), context.DeadlineExceeded) {
		return nil, errors.New("local_login_timeout")
	}
	if ctx.Err() != nil {
		return nil, ctx.Err()
	}
	var response localTwoFALoginResponse
	if stdout.Len() > 0 && stdout.Len() <= twoFAMaxResponseBytes && json.Unmarshal(stdout.Bytes(), &response) == nil {
		if response.Status == "succeeded" {
			credential := sanitizeTwoFACredential(response.Credential)
			if credential == nil {
				return nil, errors.New("local_login_credentials_incomplete")
			}
			if err := validateTwoFALoginCredential(entry.Email, credential); err != nil {
				return nil, err
			}
			return credential, nil
		}
		if code := safeTwoFAErrorToken(response.ErrorCode); strings.HasPrefix(code, "local_login_") {
			return nil, errors.New(code)
		}
	}
	if runErr != nil {
		return nil, errors.New("local_login_failed")
	}
	return nil, errors.New("local_login_no_result")
}

type twoFAChallenge struct {
	ID     string
	Type   string
	Reason string
}

type twoFAReloginOutcome struct {
	Credential map[string]any
	Challenge  *twoFAChallenge
}

func (s *OpenAITwoFAImportService) requestTwoFALogin(ctx context.Context, requestBody map[string]any, clientID string, jar http.CookieJar) (*twoFAReloginOutcome, error) {
	parsedEndpoint, err := url.Parse(s.endpoint)
	if err != nil || parsedEndpoint.Scheme != "https" || parsedEndpoint.Host == "" {
		return nil, errors.New("login_service_unreachable")
	}
	origin := parsedEndpoint.Scheme + "://" + parsedEndpoint.Host
	body, err := json.Marshal(requestBody)
	if err != nil {
		return nil, errors.New("build_request_failed")
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, s.endpoint, bytes.NewReader(body))
	if err != nil {
		return nil, errors.New("build_request_failed")
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Accept", "application/x-ndjson")
	req.Header.Set("Origin", origin)
	req.Header.Set("Referer", origin+"/")
	req.Header.Set("User-Agent", "Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/131.0")
	req.Header.Set("X-Session-Studio-Relogin", "1")
	req.Header.Set("X-Session-Studio-Client", clientID)
	if s.authToken != "" {
		req.Header.Set("Authorization", "Bearer "+s.authToken)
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

	reader := bufio.NewReader(io.LimitReader(resp.Body, twoFAMaxResponseBytes))
	for {
		line, err := reader.ReadBytes('\n')
		if len(bytes.TrimSpace(line)) > 0 {
			outcome, parseErr := parseTwoFALoginEvent(line)
			if parseErr != nil {
				if errors.Is(parseErr, errTwoFALoginRejected) {
					return nil, normalizeTwoFARejection(parseErr)
				}
				return nil, errors.New("login_read_error")
			}
			if outcome != nil {
				return outcome, nil
			}
		}
		if err != nil {
			if errors.Is(err, io.EOF) {
				break
			}
			return nil, errors.New("login_read_error")
		}
	}
	return nil, errors.New("login_no_result")
}

var errTwoFALoginRejected = errors.New("login_rejected")

// parseTwoFALoginEvent decodes one NDJSON line and returns either a sanitized
// credential or an interactive verification challenge.
func parseTwoFALoginEvent(line []byte) (*twoFAReloginOutcome, error) {
	var event struct {
		Type       string         `json:"type"`
		Status     string         `json:"status"`
		Payload    map[string]any `json:"payload"`
		Credential map[string]any `json:"credential"`
	}
	if err := json.Unmarshal(line, &event); err != nil {
		return nil, err
	}

	if cred := credentialFromTwoFAEvent(event.Credential, event.Payload); cred != nil {
		return &twoFAReloginOutcome{Credential: cred}, nil
	}

	if event.Type == "result" || event.Type == "error" {
		if strings.EqualFold(twoFAStringValue(event.Payload["status"]), "challenge_required") {
			challengeRaw, _ := event.Payload["challenge"].(map[string]any)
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
		if code := twoFAEventErrorCode(event.Payload); code != "" {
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
	if err := decoder.Decode(&value); err != nil {
		return "", false
	}
	return findTwoFAEmailCode(value)
}

func findTwoFAEmailCode(value any) (string, bool) {
	switch current := value.(type) {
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
	case []any:
		for _, item := range current {
			if code, found := findTwoFAEmailCode(item); found {
				return code, true
			}
		}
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
