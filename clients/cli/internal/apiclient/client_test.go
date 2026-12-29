package apiclient

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func TestClientBuildURLResolvesAPIPaths(t *testing.T) {
	cases := []struct {
		name    string
		baseURL string
		apiPath string
		want    string
	}{
		{
			name:    "bare host",
			baseURL: "https://api.example.com",
			apiPath: "/api/v1/jobs/a%2Fb",
			want:    "https://api.example.com/api/v1/jobs/a%2Fb",
		},
		{
			name:    "trailing slash",
			baseURL: "https://api.example.com/",
			apiPath: "/api/v1/jobs/a%2Fb",
			want:    "https://api.example.com/api/v1/jobs/a%2Fb",
		},
		{
			name:    "subpath prefix without trailing slash",
			baseURL: "https://api.example.com/root",
			apiPath: "/api/v1/jobs/a%2Fb",
			want:    "https://api.example.com/root/api/v1/jobs/a%2Fb",
		},
		{
			name:    "subpath prefix with trailing slash",
			baseURL: "https://api.example.com/root/",
			apiPath: "/api/v1/jobs/a%2Fb",
			want:    "https://api.example.com/root/api/v1/jobs/a%2Fb",
		},
		{
			name:    "nested subpath preserves escaped slash and question mark",
			baseURL: "https://api.example.com/a/b/",
			apiPath: "/api/v1/jobs/job%2Fwith%3Freserved/stream",
			want:    "https://api.example.com/a/b/api/v1/jobs/job%2Fwith%3Freserved/stream",
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			client := NewClient(tc.baseURL, "", nil)

			got, err := client.BuildURL(tc.apiPath)
			if err != nil {
				t.Fatalf("BuildURL() error = %v", err)
			}

			if got.String() != tc.want {
				t.Fatalf("BuildURL(%q) = %q, want %q", tc.apiPath, got.String(), tc.want)
			}
		})
	}
}

func TestClientStripsAPIKeyOnCrossOriginRedirect(t *testing.T) {
	var (
		crossOriginKey string
		sameOriginKey  string
	)

	targetServer := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		crossOriginKey = r.Header.Get("X-Api-Key")
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"ok":true}`))
	}))
	defer targetServer.Close()

	var originServer *httptest.Server

	originServer = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/api/v1/cross":
			http.Redirect(w, r, targetServer.URL+"/landed", http.StatusFound)
		case "/api/v1/same":
			http.Redirect(w, r, originServer.URL+"/api/v1/final", http.StatusFound)
		case "/api/v1/final":
			sameOriginKey = r.Header.Get("X-Api-Key")
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"ok":true}`))
		default:
			http.NotFound(w, r)
		}
	}))
	defer originServer.Close()

	client := NewClient(originServer.URL, "top-secret-key", nil)

	if http.DefaultClient.CheckRedirect != nil {
		t.Fatal("NewClient must not mutate http.DefaultClient.CheckRedirect")
	}

	var resp struct {
		OK bool `json:"ok"`
	}

	if err := client.GetJSON(context.Background(), "/api/v1/cross", &resp); err != nil {
		t.Fatalf("cross-origin GetJSON() error = %v", err)
	}

	if crossOriginKey != "" {
		t.Fatalf("cross-origin redirect leaked X-Api-Key = %q, want empty", crossOriginKey)
	}

	if err := client.GetJSON(context.Background(), "/api/v1/same", &resp); err != nil {
		t.Fatalf("same-origin GetJSON() error = %v", err)
	}

	if sameOriginKey != "top-secret-key" {
		t.Fatalf("same-origin redirect X-Api-Key = %q, want top-secret-key", sameOriginKey)
	}
}

func TestClientDoAddsAPIKeyHeader(t *testing.T) {
	req, err := http.NewRequest(http.MethodGet, "https://api.example.com/test", http.NoBody)
	if err != nil {
		t.Fatalf("NewRequest() error = %v", err)
	}

	client := NewClient("https://api.example.com", "secret", &http.Client{
		Transport: roundTripFunc(func(r *http.Request) (*http.Response, error) {
			if got := r.Header.Get("X-Api-Key"); got != "secret" {
				t.Fatalf("X-Api-Key = %q, want secret", got)
			}

			return &http.Response{
				StatusCode: http.StatusOK,
				Body:       http.NoBody,
				Header:     make(http.Header),
			}, nil
		}),
	})

	resp, err := client.Do(req)
	if err != nil {
		t.Fatalf("Do() error = %v", err)
	}
	defer func() { _ = resp.Body.Close() }()
}

func TestClientJSONHelpers(t *testing.T) {
	var (
		gotMethod string
		gotPath   string
		gotBody   map[string]string
	)

	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		gotMethod = r.Method
		gotPath = r.URL.EscapedPath()

		if r.Body != http.NoBody {
			_ = json.NewDecoder(r.Body).Decode(&gotBody)
		}

		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"ok":true}`))
	}))
	defer server.Close()

	client := NewClient(server.URL, "", server.Client())

	var resp struct {
		OK bool `json:"ok"`
	}
	if err := client.SendJSON(
		context.Background(),
		http.MethodPatch,
		"/api/v1/jobs/demo",
		map[string]string{"name": "Demo"},
		&resp,
	); err != nil {
		t.Fatalf("SendJSON() error = %v", err)
	}

	if gotMethod != http.MethodPatch || gotPath != "/api/v1/jobs/demo" {
		t.Fatalf("request = %s %s", gotMethod, gotPath)
	}

	if gotBody["name"] != "Demo" || !resp.OK {
		t.Fatalf("body/response mismatch: body=%v resp=%v", gotBody, resp)
	}
}

func TestClientErrorBodies(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		http.Error(w, "bad thing", http.StatusBadRequest)
	}))
	defer server.Close()

	client := NewClient(server.URL, "", server.Client())

	var resp struct{}

	err := client.GetJSON(context.Background(), "/bad", &resp)
	if err == nil {
		t.Fatal("GetJSON() err = nil, want non-nil")
	}

	if !strings.Contains(err.Error(), "status 400") || !strings.Contains(err.Error(), "bad thing") {
		t.Fatalf("GetJSON() err = %q, want status and body", err.Error())
	}
}

func TestClientShowsTheAPIErrorMessage(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		w.Header().Set("Retry-After", "30")
		w.WriteHeader(http.StatusServiceUnavailable)
		_, _ = w.Write([]byte(`{"error":{"code":"SERVICE_UNAVAILABLE",` +
			`"message":"StageFlow is busy: the scan queue is full. Retry in 30 seconds."}}`))
	}))
	defer server.Close()

	client := NewClient(server.URL, "", server.Client())

	err := client.PostJSON(context.Background(), "/api/v1/jobs/urls", map[string]any{}, &struct{}{})

	want := "API request failed with status 503: StageFlow is busy: the scan queue is full. Retry in 30 seconds."
	if err == nil || err.Error() != want {
		t.Fatalf("PostJSON() err = %v, want %q", err, want)
	}
}

type roundTripFunc func(*http.Request) (*http.Response, error)

func (f roundTripFunc) RoundTrip(req *http.Request) (*http.Response, error) {
	return f(req)
}
