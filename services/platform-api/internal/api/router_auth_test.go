package api

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/mattboback/stageflow/libs/go/httputil"
)

const literalBrowserAuthBody = `{
	"urls":["https://example.com/dashboard"],
	"auth":{
		"mode":"form",
		"form":{
			"login_url":"https://example.com/login",
			"steps":[
				{"type":"fill","selector":"#email","value":"demo@example.com"},
				{"type":"fill","selector":"#password","value":"throwaway-password"},
				{"type":"click","selector":"button[type=submit]"}
			],
			"success":{"type":"selector","selector":"[data-test=dashboard]"}
		}
	}
}`

const testAPIToken = "caller-token"

// routeCall sends one request through the full router, optionally with the API
// token, from a fixed client address.
func routeCall(t *testing.T, server *Server, method, path, body, apiKey string) *httptest.ResponseRecorder {
	t.Helper()

	req := httptest.NewRequest(method, path, strings.NewReader(body))
	if body != "" {
		req.Header.Set("Content-Type", "application/json")
	}

	if apiKey != "" {
		req.Header.Set("X-Api-Key", apiKey)
	}

	rr := httptest.NewRecorder()
	server.Router().ServeHTTP(rr, req)

	return rr
}

func TestRouterPublicRoutesIgnoreMissingOrWrongKey(t *testing.T) {
	t.Setenv(publicSubmissionBurstEnv, "20")

	tests := []struct {
		name       string
		method     string
		path       string
		body       string
		wantStatus int
	}{
		{
			name:       "URL intake",
			method:     http.MethodPost,
			path:       "/api/v1/jobs/urls",
			body:       `{"urls":["https://example.com"]}`,
			wantStatus: http.StatusCreated,
		},
		{
			name:       "URL intake with storage state",
			method:     http.MethodPost,
			path:       "/api/v1/jobs/urls",
			body:       storageStateBody,
			wantStatus: http.StatusCreated,
		},
		{
			name:       "URL intake with literal form auth",
			method:     http.MethodPost,
			path:       "/api/v1/jobs/urls",
			body:       literalBrowserAuthBody,
			wantStatus: http.StatusCreated,
		},
		{
			name:       "page discovery",
			method:     http.MethodPost,
			path:       "/api/v1/discover",
			body:       `{`,
			wantStatus: http.StatusBadRequest,
		},
		{name: "scanner catalog", method: http.MethodGet, path: "/api/v1/scanners", wantStatus: http.StatusOK},
		{name: "job status", method: http.MethodGet, path: "/api/v1/jobs/job-123", wantStatus: http.StatusNotFound},
		{name: "job delete", method: http.MethodDelete, path: "/api/v1/jobs/job-123", wantStatus: http.StatusNoContent},
	}

	for _, tt := range tests {
		for _, key := range []string{"", "wrong-token"} {
			t.Run(tt.name+" key="+key, func(t *testing.T) {
				server, _, _ := newTestServer(t)
				server.config.APIToken = testAPIToken

				rr := routeCall(t, server, tt.method, tt.path, tt.body, key)
				if rr.Code != tt.wantStatus {
					t.Fatalf("status = %d, want %d: %s", rr.Code, tt.wantStatus, rr.Body.String())
				}
			})
		}
	}
}

func TestPublicSubmissionLimitAppliesOnlyToCallersWithoutKey(t *testing.T) {
	t.Setenv(publicSubmissionRateEnv, "1")
	t.Setenv(publicSubmissionBurstEnv, "1")

	submit := func(router http.Handler, remoteAddr, apiKey string) int {
		req := httptest.NewRequest(http.MethodPost, "/api/v1/jobs/urls", strings.NewReader(`{`))
		req.RemoteAddr = remoteAddr

		if apiKey != "" {
			req.Header.Set("X-Api-Key", apiKey)
		}

		rr := httptest.NewRecorder()
		router.ServeHTTP(rr, req)

		return rr.Code
	}

	server, _, _ := newTestServer(t)
	server.config.APIToken = testAPIToken
	router := server.Router()

	if code := submit(router, "198.51.100.7:1000", ""); code != http.StatusBadRequest {
		t.Fatalf("first keyless submission = %d, want 400 (malformed body, not limited)", code)
	}

	if code := submit(router, "198.51.100.7:1000", ""); code != http.StatusTooManyRequests {
		t.Fatalf("second keyless submission = %d, want 429", code)
	}

	for i := range 3 {
		if code := submit(router, "198.51.100.8:1000", testAPIToken); code != http.StatusBadRequest {
			t.Fatalf("token submission %d = %d, want 400 (never limited)", i, code)
		}
	}
}

type urlSubmissionPolicyCase struct {
	name           string
	body           string
	apiKey         string
	allowPrivate   bool
	wantStatus     int
	wantErrorField string
	forbidResponse string
}

const (
	storageStateBody = `{"urls":["https://example.com"],"auth":{"mode":"storage_state","storage_state":{"content_b64":"e30="}}}`
	fromEnvFillBody  = `{
		"urls":["https://example.com/dashboard"],
		"auth":{"mode":"form","form":{
			"login_url":"https://example.com/login",
			"steps":[{"type":"fill","selector":"#password","value":{"from_env":"POSTGRES_PASSWORD"}}],
			"success":{"type":"selector","selector":"[data-test=dashboard]"}
		}}
	}`
	fromEnvClickBody = `{
		"urls":["https://example.com/dashboard"],
		"auth":{"mode":"form","form":{
			"login_url":"https://example.com/login",
			"steps":[{"type":"click","selector":"#go","value":{"from_env":"DATABASE_URL"}}],
			"success":{"type":"selector","selector":"[data-test=dashboard]"}
		}}
	}`
	privateTargetBody = `{"urls":["http://127.0.0.1"],"allow_private_targets":true}`
)

// TestURLSubmissionPolicy covers POST /api/v1/jobs/urls: auth recipes from any
// caller, literal values only, and private targets only for a token caller on an
// instance that allows them.
func TestURLSubmissionPolicy(t *testing.T) {
	t.Setenv(publicSubmissionBurstEnv, "20")

	tests := []urlSubmissionPolicyCase{
		{name: "no key, no auth", body: `{"urls":["https://example.com"]}`, wantStatus: http.StatusCreated},
		{name: "no key, literal form recipe", body: literalBrowserAuthBody, wantStatus: http.StatusCreated},
		{name: "no key, storage state", body: storageStateBody, wantStatus: http.StatusCreated},
		{
			name:       "key, no auth",
			body:       `{"urls":["https://example.com"]}`,
			apiKey:     testAPIToken,
			wantStatus: http.StatusCreated,
		},
		{
			name:       "key, literal form recipe",
			body:       literalBrowserAuthBody,
			apiKey:     testAPIToken,
			wantStatus: http.StatusCreated,
		},
		{name: "key, storage state", body: storageStateBody, apiKey: testAPIToken, wantStatus: http.StatusCreated},
		{
			name: "login URL embedded credentials",
			body: strings.Replace(
				literalBrowserAuthBody,
				"https://example.com/login",
				"https://demo:login-password-canary-828f@example.com/login",
				1,
			),
			wantStatus:     http.StatusBadRequest,
			wantErrorField: "auth",
			forbidResponse: "login-password-canary-828f",
		},
		{
			name: "private login URL without opt-in",
			body: strings.Replace(
				literalBrowserAuthBody,
				"https://example.com/login",
				"http://127.0.0.1/login",
				1,
			),
			apiKey:         testAPIToken,
			allowPrivate:   true,
			wantStatus:     http.StatusBadRequest,
			wantErrorField: "auth",
		},
		{
			name:           "form recipe missing form",
			body:           `{"urls":["https://example.com"],"auth":{"mode":"form"}}`,
			wantStatus:     http.StatusBadRequest,
			wantErrorField: "auth",
		},
		{
			name: "form recipe with conflicting storage state",
			body: strings.Replace(
				literalBrowserAuthBody,
				`"mode":"form"`,
				`"mode":"form","storage_state":{"content_b64":"e30="}`,
				1,
			),
			wantStatus:     http.StatusBadRequest,
			wantErrorField: "auth",
		},
		{
			name:           "no key, from_env reference",
			body:           fromEnvFillBody,
			wantStatus:     http.StatusBadRequest,
			wantErrorField: "auth.form.steps[0].value",
		},
		{
			name:           "key, from_env reference",
			body:           fromEnvFillBody,
			apiKey:         testAPIToken,
			wantStatus:     http.StatusBadRequest,
			wantErrorField: "auth.form.steps[0].value",
		},
		{
			name:           "no key, from_env on a click step",
			body:           fromEnvClickBody,
			wantStatus:     http.StatusBadRequest,
			wantErrorField: "auth.form.steps[0].value",
		},
		{
			name:           "key, from_env on a click step",
			body:           fromEnvClickBody,
			apiKey:         testAPIToken,
			wantStatus:     http.StatusBadRequest,
			wantErrorField: "auth.form.steps[0].value",
		},
		{
			name:           "no key, private targets on an instance that allows them",
			body:           privateTargetBody,
			allowPrivate:   true,
			wantStatus:     http.StatusBadRequest,
			wantErrorField: "allow_private_targets",
		},
		{
			name:           "key, private targets on an instance that forbids them",
			body:           privateTargetBody,
			apiKey:         testAPIToken,
			wantStatus:     http.StatusBadRequest,
			wantErrorField: "allow_private_targets",
		},
		{
			name: "unsupported form success wait strategy",
			body: strings.Replace(
				literalBrowserAuthBody,
				`"type":"selector","selector":"[data-test=dashboard]"`,
				`"type":"url_matches","pattern":"/dashboard"`,
				1,
			),
			wantStatus:     http.StatusBadRequest,
			wantErrorField: "auth",
		},
		{
			name:           "empty form step selector",
			body:           strings.Replace(literalBrowserAuthBody, `"#email"`, `"   "`, 1),
			wantStatus:     http.StatusBadRequest,
			wantErrorField: "auth",
		},
		{
			name: "negative form wait ms",
			body: strings.Replace(
				literalBrowserAuthBody,
				`{"type":"click","selector":"button[type=submit]"}`,
				`{"type":"wait","ms":-5}`,
				1,
			),
			wantStatus:     http.StatusBadRequest,
			wantErrorField: "auth",
		},
		{
			name: "oversized scanner_configs",
			body: `{"urls":["https://example.com"],"scanner_configs":{"axe":{"blob":"` +
				strings.Repeat("a", maxScannerConfigsBytes+100) + `"}}}`,
			wantStatus:     http.StatusBadRequest,
			wantErrorField: "scanner_configs",
		},
		{
			name:         "key, private targets on an instance that allows them",
			body:         privateTargetBody,
			apiKey:       testAPIToken,
			allowPrivate: true,
			wantStatus:   http.StatusCreated,
		},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			assertURLSubmissionPolicy(t, tt)
		})
	}
}

func assertURLSubmissionPolicy(t *testing.T, tt urlSubmissionPolicyCase) {
	t.Helper()

	server, storage, jobs := newTestServer(t)
	server.config.APIToken = testAPIToken
	server.config.AllowPrivateTargets = tt.allowPrivate

	rr := routeCall(t, server, http.MethodPost, "/api/v1/jobs/urls", tt.body, tt.apiKey)
	if rr.Code != tt.wantStatus {
		t.Fatalf("status = %d, want %d: %s", rr.Code, tt.wantStatus, rr.Body.String())
	}

	if tt.forbidResponse != "" && strings.Contains(rr.Body.String(), tt.forbidResponse) {
		t.Fatal("error response disclosed rejected credentials")
	}

	if tt.wantStatus == http.StatusCreated {
		if len(jobs.admitted) != 1 {
			t.Fatalf("expected one admitted job, got %d", len(jobs.admitted))
		}

		if tt.body == literalBrowserAuthBody {
			assertLiteralAuthAdmitted(t, jobs)
		}

		return
	}

	if len(storage.uploads) != 0 {
		t.Fatalf("rejected request uploaded %d objects", len(storage.uploads))
	}

	if len(jobs.admitted) != 0 {
		t.Fatalf("rejected request admitted %d jobs", len(jobs.admitted))
	}

	var response httputil.ErrorResponse
	if err := json.NewDecoder(rr.Body).Decode(&response); err != nil {
		t.Fatalf("decode error response: %v", err)
	}

	if response.Error.Field != tt.wantErrorField {
		t.Fatalf("error field = %q, want %q", response.Error.Field, tt.wantErrorField)
	}

	if strings.Contains(rr.Body.String(), "POSTGRES_PASSWORD") || strings.Contains(rr.Body.String(), "DATABASE_URL") {
		t.Fatalf("error response echoed the env reference: %s", rr.Body.String())
	}
}

func TestURLSubmissionParseErrorsDoNotEchoEmbeddedCredentials(t *testing.T) {
	t.Setenv(publicSubmissionBurstEnv, "20")

	tests := []struct {
		name   string
		target string
		canary string
	}{
		{
			name:   "unsupported scheme",
			target: "ftp://demo:unsupported-password-canary@example.com/archive",
			canary: "unsupported-password-canary",
		},
		{
			name:   "malformed userinfo escape",
			target: "https://demo:malformed-password-canary%zz@example.com/",
			canary: "malformed-password-canary",
		},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			server, _, jobs := newTestServer(t)

			body, err := json.Marshal(map[string]any{"urls": []string{tt.target}})
			if err != nil {
				t.Fatalf("marshal request: %v", err)
			}

			req := httptest.NewRequest(
				http.MethodPost,
				"/api/v1/jobs/urls",
				strings.NewReader(string(body)),
			)
			req.Header.Set("Content-Type", "application/json")

			rr := httptest.NewRecorder()
			server.Router().ServeHTTP(rr, req)

			if rr.Code != http.StatusBadRequest {
				t.Fatalf("status = %d, want 400: %s", rr.Code, rr.Body.String())
			}

			if strings.Contains(rr.Body.String(), tt.canary) {
				t.Fatalf("error response echoed embedded credentials: %s", rr.Body.String())
			}

			if len(jobs.admitted) != 0 {
				t.Fatalf("rejected target admitted %d jobs", len(jobs.admitted))
			}
		})
	}
}

func assertLiteralAuthAdmitted(t *testing.T, jobs *fakeJobs) {
	t.Helper()

	if len(jobs.admitted) != 1 {
		t.Fatalf("expected one admitted job, got %d", len(jobs.admitted))
	}

	created := jobs.admitted[0]

	if !strings.Contains(string(created.Config.Auth), `"value":"throwaway-password"`) {
		t.Fatalf("literal form recipe was not preserved for execution: %s", created.Config.Auth)
	}
}

func TestRemovedProjectRoutesReturnNotFound(t *testing.T) {
	for _, path := range []string{"/api/v1/projects", "/api/v1/projects/demo", "/api/v1/jobs/job-123/diff"} {
		for _, key := range []string{"", "wrong-token", testAPIToken} {
			t.Run(path+" key="+key, func(t *testing.T) {
				server, _, _ := newTestServer(t)
				server.config.APIToken = testAPIToken

				rr := routeCall(t, server, http.MethodGet, path, "", key)
				if rr.Code != http.StatusNotFound {
					t.Fatalf("status = %d, want 404: %s", rr.Code, rr.Body.String())
				}
			})
		}
	}
}

func TestRemovedURLSubmissionRoutesDoNotAdmit(t *testing.T) {
	for _, path := range []string{"/api/v1/jobs/urls/anonymous", "/api/v1/jobs/urls/browser-auth"} {
		for _, key := range []string{"", "wrong-token", testAPIToken} {
			t.Run(path+" key="+key, func(t *testing.T) {
				server, storage, jobs := newTestServer(t)
				server.config.APIToken = testAPIToken

				rr := routeCall(t, server, http.MethodPost, path, literalBrowserAuthBody, key)
				if rr.Code != http.StatusMethodNotAllowed {
					t.Fatalf("removed route status = %d, want405", rr.Code)
				}

				if len(jobs.admitted) != 0 || len(storage.uploads) != 0 {
					t.Fatal("removed submission route created a job or uploaded auth state")
				}
			})
		}
	}
}
