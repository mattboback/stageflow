package jobstream

import (
	"bytes"
	"context"
	"errors"
	"io"
	"net/http"
	"strings"
	"testing"
	"time"

	"github.com/mattboback/stageflow/clients/cli/internal/apiclient"
)

type roundTripFunc func(*http.Request) (*http.Response, error)

func (f roundTripFunc) RoundTrip(req *http.Request) (*http.Response, error) {
	return f(req)
}

type closeTrackingBody struct {
	io.Reader
	closed bool
}

func (b *closeTrackingBody) Close() error {
	b.closed = true

	return nil
}

type noDrainSSEBody struct {
	chunk      []byte
	readCalls  int
	closed     bool
	readErrMsg string
}

func (b *noDrainSSEBody) Read(p []byte) (int, error) {
	b.readCalls++
	if b.readCalls == 1 {
		n := copy(p, b.chunk)

		return n, nil
	}

	return 0, errors.New(b.readErrMsg)
}

func (b *noDrainSSEBody) Close() error {
	b.closed = true

	return nil
}

func TestSSEJobStateClosesBodyWithoutDrainingUnreadBytes(t *testing.T) {
	t.Parallel()

	body := &noDrainSSEBody{
		chunk:      []byte("event: done\ndata: {}\n\n"),
		readErrMsg: "unexpected drain read after terminal SSE event",
	}

	client := apiclient.NewClient(
		"http://stageflow.test",
		"",
		&http.Client{
			Transport: roundTripFunc(func(_ *http.Request) (*http.Response, error) {
				return &http.Response{
					StatusCode: http.StatusOK,
					Header:     make(http.Header),
					Body:       body,
				}, nil
			}),
		},
	)

	var out bytes.Buffer
	if err := sseJobState(context.Background(), client, "job-1", &out); err != nil {
		t.Fatalf("sseJobState() error = %v", err)
	}

	if !body.closed {
		t.Fatal("expected SSE response body to be closed")
	}

	if body.readCalls != 1 {
		t.Fatalf("expected exactly 1 read (no post-terminal drain), got %d reads", body.readCalls)
	}
}

func TestHandleSSEEvent_ErrorEvent(t *testing.T) {
	t.Parallel()

	tests := []struct {
		name        string
		data        string
		wantContain string
	}{
		{
			name:        "json error string",
			data:        `{"error":"failed to build initial job status"}`,
			wantContain: "failed to build initial job status",
		},
		{
			name:        "json message string",
			data:        `{"message":"stream disconnected"}`,
			wantContain: "stream disconnected",
		},
		{
			name:        "nested json error message",
			data:        `{"error":{"message":"backend unavailable"}}`,
			wantContain: "backend unavailable",
		},
		{
			name:        "raw text payload",
			data:        "upstream proxy reset",
			wantContain: "upstream proxy reset",
		},
		{
			name:        "empty payload",
			data:        "",
			wantContain: "unknown stream error",
		},
	}

	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()

			state := newStreamState()
			out := &bytes.Buffer{}

			done, err := handleSSEEvent("error", tc.data, out, state)
			if err == nil {
				t.Fatalf("expected error for SSE error event %q, got nil", tc.data)
			}

			if done {
				t.Fatal("error event should return done=false")
			}

			if !strings.Contains(err.Error(), tc.wantContain) {
				t.Fatalf("error = %q, want to contain %q", err.Error(), tc.wantContain)
			}
		})
	}
}

func TestHandleSSEEvent_PrintsFailedScannerSummary(t *testing.T) {
	t.Parallel()

	state := newStreamState()
	out := &bytes.Buffer{}

	statusPayload := `{"id":"job-1","state":"SCANNING","expected_scanners":["axe","lighthouse"],"completed_scanners":[],"remaining_scanners":["axe","lighthouse"]}`
	if _, err := handleSSEEvent("status", statusPayload, out, state); err != nil {
		t.Fatalf("handle status: %v", err)
	}

	updatePayload := `{"type":"scanner_complete","state":"SCANNING","scanner_type":"axe","failed":true,"pages_scanned":0,"violations":0,"timing":{"total_ms":1500}}`

	done, err := handleSSEEvent("update", updatePayload, out, state)
	if err != nil {
		t.Fatalf("handle update: %v", err)
	}

	if done {
		t.Fatal("scanner_complete update should not terminate stream")
	}

	output := out.String()
	want := "scanner: axe failed (1.5s, 0 pages, 0 issues); remaining: lighthouse"

	if !strings.Contains(output, want) {
		t.Fatalf("expected output to contain %q, got %q", want, output)
	}

	if strings.Contains(output, "scanner: axe complete") {
		t.Fatalf("failed scanner must not print complete: %q", output)
	}
}

func TestPollJobStateRetriesTransientErrorsAndRecovers(t *testing.T) {
	t.Parallel()

	attempts := 0
	client := apiclient.NewClient(
		"http://stageflow.test",
		"",
		&http.Client{
			Transport: roundTripFunc(func(_ *http.Request) (*http.Response, error) {
				attempts++
				switch attempts {
				case 1, 2:
					return nil, errors.New("temporary network glitch")
				case 3:
					return &http.Response{
						StatusCode: http.StatusOK,
						Header:     make(http.Header),
						Body:       io.NopCloser(strings.NewReader(`{"id":"job-1","state":"SCANNING"}`)),
					}, nil
				case 4, 5:
					return &http.Response{
						StatusCode: http.StatusBadGateway,
						Header:     make(http.Header),
						Body:       io.NopCloser(strings.NewReader("bad gateway")),
					}, nil
				default:
					return &http.Response{
						StatusCode: http.StatusOK,
						Header:     make(http.Header),
						Body:       io.NopCloser(strings.NewReader(`{"id":"job-1","state":"DONE"}`)),
					}, nil
				}
			}),
		},
	)

	cfg := pollConfig{
		interval:             time.Millisecond,
		maxConsecutiveErrors: 3,
		initialErrorBackoff:  time.Millisecond,
		maxErrorBackoff:      2 * time.Millisecond,
	}

	var out bytes.Buffer
	if err := pollJobStateWithConfig(context.Background(), client, "job-1", &out, cfg); err != nil {
		t.Fatalf("expected recovery after transient poll errors, got %v", err)
	}

	if attempts != 6 {
		t.Fatalf("attempts = %d, want 6", attempts)
	}

	if got, want := out.String(), "state: SCANNING\nstate: DONE\n"; got != want {
		t.Fatalf("output = %q, want %q", got, want)
	}
}

func TestPollJobStateExhaustsConsecutiveErrorBudget(t *testing.T) {
	t.Parallel()

	attempts := 0
	client := apiclient.NewClient(
		"http://stageflow.test",
		"",
		&http.Client{
			Transport: roundTripFunc(func(_ *http.Request) (*http.Response, error) {
				attempts++

				return nil, errors.New("persistent outage")
			}),
		},
	)

	cfg := pollConfig{
		interval:             time.Millisecond,
		maxConsecutiveErrors: 5,
		initialErrorBackoff:  time.Millisecond,
		maxErrorBackoff:      2 * time.Millisecond,
	}

	var out bytes.Buffer

	err := pollJobStateWithConfig(context.Background(), client, "job-1", &out, cfg)
	if err == nil {
		t.Fatal("expected error once consecutive poll error budget is exhausted")
	}

	if !strings.Contains(err.Error(), "persistent outage") {
		t.Fatalf("unexpected error: %v", err)
	}

	if attempts != 5 {
		t.Fatalf("attempts = %d, want 5", attempts)
	}
}

func TestPollJobStateRespectsContextCancelDuringBackoff(t *testing.T) {
	t.Parallel()

	ctx, cancel := context.WithCancel(context.Background())
	attempts := 0
	client := apiclient.NewClient(
		"http://stageflow.test",
		"",
		&http.Client{
			Transport: roundTripFunc(func(_ *http.Request) (*http.Response, error) {
				attempts++

				go func() {
					time.Sleep(5 * time.Millisecond)
					cancel()
				}()

				return nil, errors.New("transient error")
			}),
		},
	)

	cfg := pollConfig{
		interval:             time.Second,
		maxConsecutiveErrors: 5,
		initialErrorBackoff:  10 * time.Second,
		maxErrorBackoff:      10 * time.Second,
	}

	var out bytes.Buffer

	err := pollJobStateWithConfig(ctx, client, "job-1", &out, cfg)
	if !errors.Is(err, context.Canceled) {
		t.Fatalf("err = %v, want context.Canceled", err)
	}

	if attempts != 1 {
		t.Fatalf("attempts = %d, want 1", attempts)
	}
}

func TestHandleSSEEvent_PrintsScannerCompletionSummary(t *testing.T) {
	t.Parallel()

	state := newStreamState()
	out := &bytes.Buffer{}

	statusPayload := `{"id":"job-1","state":"SCANNING","expected_scanners":["axe","lighthouse"],"completed_scanners":[],"remaining_scanners":["axe","lighthouse"]}`

	done, err := handleSSEEvent("status", statusPayload, out, state)
	if err != nil {
		t.Fatalf("handle status: %v", err)
	}

	if done {
		t.Fatal("status event should not terminate stream")
	}

	updatePayload := `{"type":"scanner_complete","state":"SCANNING","scanner_type":"axe","pages_scanned":1,"violations":3,"timing":{"total_ms":2100}}`

	done, err = handleSSEEvent("update", updatePayload, out, state)
	if err != nil {
		t.Fatalf("handle update: %v", err)
	}

	if done {
		t.Fatal("scanner_complete update should not terminate stream")
	}

	output := out.String()

	if want := "scanner: axe complete (2.1s, 1 page, 3 issues); remaining: lighthouse"; !bytes.Contains(
		[]byte(output),
		[]byte(want),
	) {
		t.Fatalf("expected output to contain %q, got %q", want, output)
	}
}

func TestEmitScannerCompletionsFromStatus_PrintsNewlyCompletedScannersOnce(t *testing.T) {
	t.Parallel()

	state := newStreamState()
	out := &bytes.Buffer{}

	status := &apiclient.JobStatus{
		State:             "SCANNING",
		ExpectedScanners:  []string{"axe", "lighthouse"},
		CompletedScanners: []string{"axe"},
		RemainingScanners: []string{"lighthouse"},
	}

	if err := emitScannerCompletionsFromStatus(out, state, status); err != nil {
		t.Fatalf("emitScannerCompletionsFromStatus: %v", err)
	}

	if got := out.String(); got != "scanner: axe complete; remaining: lighthouse\n" {
		t.Fatalf("unexpected first output: %q", got)
	}

	if err := emitScannerCompletionsFromStatus(out, state, status); err != nil {
		t.Fatalf("emitScannerCompletionsFromStatus second call: %v", err)
	}

	if got := out.String(); got != "scanner: axe complete; remaining: lighthouse\n" {
		t.Fatalf("expected duplicate status snapshot to be suppressed, got %q", got)
	}
}

func TestPollJobStateEscapesJobIDPathSegment(t *testing.T) {
	t.Parallel()

	client := apiclient.NewClient(
		"http://stageflow.test",
		"",
		&http.Client{
			Transport: roundTripFunc(func(req *http.Request) (*http.Response, error) {
				if req.URL.EscapedPath() != "/api/v1/jobs/job%2Fwith%3Freserved" {
					t.Fatalf("unexpected request path: %s", req.URL.EscapedPath())
				}

				return &http.Response{
					StatusCode: http.StatusOK,
					Header:     make(http.Header),
					Body: io.NopCloser(
						bytes.NewBufferString(`{"id":"job/with?reserved","state":"DONE"}`),
					),
				}, nil
			}),
		},
	)

	var out bytes.Buffer
	if err := pollJobState(context.Background(), client, "job/with?reserved", &out); err != nil {
		t.Fatalf("pollJobState: %v", err)
	}
}

func TestSSEJobStateEscapesJobIDAndClosesBodyAfterStatusError(t *testing.T) {
	t.Parallel()

	body := &closeTrackingBody{Reader: bytes.NewBufferString("diagnostic")}
	client := apiclient.NewClient(
		"http://stageflow.test",
		"",
		&http.Client{
			Transport: roundTripFunc(func(req *http.Request) (*http.Response, error) {
				if req.URL.EscapedPath() != "/api/v1/jobs/job%2Fwith%3Freserved/stream" {
					t.Fatalf("unexpected request path: %s", req.URL.EscapedPath())
				}

				return &http.Response{
					StatusCode: http.StatusInternalServerError,
					Header:     make(http.Header),
					Body:       body,
				}, nil
			}),
		},
	)

	var out bytes.Buffer
	if err := sseJobState(context.Background(), client, "job/with?reserved", &out); err == nil {
		t.Fatal("expected stream status error, got nil")
	}

	if !body.closed {
		t.Fatal("expected SSE response body to be closed")
	}
}

func TestStatusRemainingScannersIsAuthoritative(t *testing.T) {
	t.Parallel()

	state := newStreamState()

	var out bytes.Buffer

	status := &apiclient.JobStatus{
		State:             "SCANNING",
		ExpectedScanners:  []string{"axe", "lighthouse"},
		CompletedScanners: []string{"axe"},
		RemainingScanners: []string{},
	}
	if err := emitScannerCompletionsFromStatus(&out, state, status); err != nil {
		t.Fatal(err)
	}

	if len(state.remainingScanners) != 0 || bytes.Contains(out.Bytes(), []byte("lighthouse")) {
		t.Fatalf("empty remaining_scanners must not be inferred from expected scanners: %q", out.String())
	}
}

func TestQueuePositionPrintsOncePerChange(t *testing.T) {
	t.Parallel()

	state := newStreamState()
	out := &bytes.Buffer{}

	events := []struct{ kind, payload string }{
		{"status", `{"id":"job-1","state":"PENDING","queue_position":2}`},
		{"update", `{"type":"queue","state":"PENDING","queue_position":2}`},
		{"update", `{"type":"queue","state":"PENDING","queue_position":1}`},
		{"update", `{"type":"queue","state":"PENDING","queue_position":0}`},
		{"update", `{"type":"status","state":"EXTRACTING"}`},
	}
	for _, event := range events {
		if _, err := handleSSEEvent(event.kind, event.payload, out, state); err != nil {
			t.Fatalf("handle %s: %v", event.kind, err)
		}
	}

	want := "state: PENDING\nqueue: 2 ahead\nqueue: 1 ahead\nqueue: next in line\nstate: EXTRACTING\n"
	if got := out.String(); got != want {
		t.Fatalf("output = %q, want %q", got, want)
	}
}
