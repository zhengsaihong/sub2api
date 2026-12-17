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
	"net/url"
	"os"
	"strings"
	"sync"
	"time"

	"github.com/Wei-Shaw/sub2api/internal/pkg/openai"
	"github.com/google/uuid"
)

const defaultOpenAITwoFALoginEndpoint = "https://session.ameng2027.xyz/api/v1/relogin"

// OpenAITwoFAImportService coordinates batch login jobs directly against the
// configured Session Studio-compatible first-login service.
type OpenAITwoFAImportService struct {
	endpoint  string
	authToken string // optional bearer token for OPENAI_TWO_FA_LOGIN_TOKEN
	client    *http.Client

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

// NewOpenAITwoFAImportService reads the endpoint from the environment.
func NewOpenAITwoFAImportService() *OpenAITwoFAImportService {
	endpoint := strings.TrimSpace(os.Getenv("OPENAI_TWO_FA_LOGIN_ENDPOINT"))
	if endpoint == "" {
		endpoint = defaultOpenAITwoFALoginEndpoint
	}
	if endpoint != "" {
		if u, err := url.Parse(endpoint); err != nil || (u.Scheme != "https" && u.Scheme != "http") {
			endpoint = ""
		}
	}
	authToken := strings.TrimSpace(os.Getenv("OPENAI_TWO_FA_LOGIN_TOKEN"))
	return &OpenAITwoFAImportService{
		endpoint:  endpoint,
		authToken: authToken,
		client:    &http.Client{Timeout: twoFALoginRequestTimeout},
		batches:   make(map[string]*openAITwoFABatchState),
	}
}

// EndpointConfigured reports whether a login endpoint is available.
func (s *OpenAITwoFAImportService) EndpointConfigured() bool {
	return s.endpoint != ""
}

// Start validates entries, registers a batch and launches background login workers.
// The returned snapshot reflects the initial state; poll with Get.
func (s *OpenAITwoFAImportService) Start(entries []OpenAITwoFAEntry, loginProxyURL string, importer OpenAITwoFAImporter) (*OpenAITwoFABatchSnapshot, error) {
	if s.endpoint == "" {
		return nil, errors.New("login endpoint not configured")
	}
	if u, err := url.Parse(s.endpoint); err != nil || (u.Scheme != "https" && u.Scheme != "http") {
		return nil, errors.New("login endpoint must be an http or https URL")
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

// login performs the HTTP exchange with the external login worker using the
// relogin protocol: POST {action:start,...} and read streaming NDJSON events
// until a result payload containing an OAuth credential appears.
func (s *OpenAITwoFAImportService) login(ctx context.Context, entry OpenAITwoFAEntry, loginProxyURL string) (map[string]any, error) {
	_ = loginProxyURL // Session Studio first-login uses the service-side egress.
	parsedEndpoint, err := url.Parse(s.endpoint)
	if err != nil || parsedEndpoint.Scheme != "https" || parsedEndpoint.Host == "" {
		return nil, errors.New("login_service_unreachable")
	}
	origin := parsedEndpoint.Scheme + "://" + parsedEndpoint.Host
	requestBody := map[string]any{
		"action":     "start",
		"email":      entry.Email,
		"auth_mode":  "password_2fa",
		"password":   entry.Password,
		"mfa_secret": entry.MFASecret,
	}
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
	req.Header.Set("X-Session-Studio-Client", uuid.NewString())
	if s.authToken != "" {
		req.Header.Set("Authorization", "Bearer "+s.authToken)
	}

	resp, err := s.client.Do(req)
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
			if credential, perr := parseTwoFALoginEvent(line); perr == nil && credential != nil {
				if verr := validateTwoFALoginCredential(entry.Email, credential); verr != nil {
					return nil, verr
				}
				return credential, nil
			} else if perr != nil && errors.Is(perr, errTwoFALoginRejected) {
				return nil, perr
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

// parseTwoFALoginEvent decodes one NDJSON line and returns a sanitized
// credential when the line carries a successful result payload.
func parseTwoFALoginEvent(line []byte) (map[string]any, error) {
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
		return cred, nil
	}

	if event.Type == "result" || event.Type == "error" {
		if detail := twoFAEventErrorDetail(event.Payload); detail != "" {
			return nil, fmt.Errorf("%w: %s", errTwoFALoginRejected, detail)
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

func twoFAEventErrorDetail(payload map[string]any) string {
	if payload == nil {
		return ""
	}
	if detail, ok := payload["detail"].(string); ok && detail != "" {
		return detail
	}
	if errMsg, ok := payload["error"].(string); ok && errMsg != "" {
		return errMsg
	}
	if errMap, ok := payload["error"].(map[string]any); ok {
		if code, ok := errMap["code"].(string); ok && code != "" {
			return code
		}
		if msg, ok := errMap["message"].(string); ok && msg != "" {
			return msg
		}
	}
	return ""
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
