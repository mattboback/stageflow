package api

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/mattboback/stageflow/internal/jobstore"
	"github.com/mattboback/stageflow/libs/go/models"
)

type sseEvent struct {
	Event string
	Data  string
	Err   error
}

const sseTestJobID = "job-123"

type pipeResponseWriter struct {
	header http.Header
	pw     *io.PipeWriter
	status int
}

func newPipeResponseWriter(pw *io.PipeWriter) *pipeResponseWriter {
	return &pipeResponseWriter{
		header: make(http.Header),
		pw:     pw,
		status: http.StatusOK,
	}
}

func (w *pipeResponseWriter) Header() http.Header {
	return w.header
}

func (w *pipeResponseWriter) WriteHeader(statusCode int) {
	w.status = statusCode
}

func (w *pipeResponseWriter) Write(p []byte) (int, error) {
	return w.pw.Write(p)
}

func (w *pipeResponseWriter) Flush() {}

func readNextSSEEvent(r *bufio.Reader) (eventType, data string, err error) {
	var dataLines []string

	for {
		line, readErr := r.ReadString('\n')
		if readErr != nil {
			return "", "", readErr
		}

		line = strings.TrimRight(line, "\r\n")
		if line == "" {
			return eventType, strings.Join(dataLines, "\n"), nil
		}

		switch {
		case strings.HasPrefix(line, ":"):
			// SSE comment / keepalive
		case strings.HasPrefix(line, "event:"):
			eventType = strings.TrimSpace(strings.TrimPrefix(line, "event:"))
		case strings.HasPrefix(line, "data:"):
			dataLines = append(dataLines, strings.TrimSpace(strings.TrimPrefix(line, "data:")))
		}
	}
}

func TestHandleJobStream_SendsDoneAndClosesOnTerminalUpdate(t *testing.T) {
	server, _, _ := newTestServer(t)

	testJobs(server).put(scanningURLJob(sseTestJobID, scannerTypeAxe))

	eventsCh, done := startJobStream(t, server, sseTestJobID)

	waitForSSEEvent(t, eventsCh, "status")

	testJobs(server).finish(t, sseTestJobID, sseTestJobID+"/report.json")

	waitForSSEEvent(t, eventsCh, "update")
	waitForSSEEvent(t, eventsCh, "done")

	assertStreamClosed(t, eventsCh, 2*time.Second)
	assertHandlerDone(t, done, 2*time.Second)
}

func startJobStream(t *testing.T, server *Server, jobID string) (eventsCh chan sseEvent, done chan struct{}) {
	t.Helper()
	return startJobStreamContext(context.Background(), t, server, jobID)
}

func startJobStreamContext(
	ctx context.Context,
	t *testing.T,
	server *Server,
	jobID string,
) (eventsCh chan sseEvent, done chan struct{}) {
	t.Helper()

	pr, pw := io.Pipe()

	t.Cleanup(func() {
		_ = pr.Close()
	})

	req := httptest.NewRequest(http.MethodGet, "http://example.com/api/v1/jobs/"+jobID+"/stream", http.NoBody).
		WithContext(ctx)

	done = make(chan struct{})

	go func() {
		defer close(done)

		w := newPipeResponseWriter(pw)
		server.handleJobStream(w, req)

		_ = pw.Close()
	}()

	reader := bufio.NewReader(pr)
	eventsCh = make(chan sseEvent, 16)

	go func() {
		defer close(eventsCh)

		for {
			evType, data, err := readNextSSEEvent(reader)
			if err != nil {
				eventsCh <- sseEvent{Err: err}

				return
			}

			eventsCh <- sseEvent{Event: evType, Data: data}
		}
	}()

	return eventsCh, done
}

func waitForSSEEvent(t *testing.T, eventsCh <-chan sseEvent, want string) {
	t.Helper()

	deadline := time.NewTimer(2 * time.Second)
	defer deadline.Stop()

	for {
		select {
		case got, ok := <-eventsCh:
			if !ok {
				t.Fatalf("event stream closed before %q", want)
			}

			if got.Err != nil {
				t.Fatalf("stream read error: %v", got.Err)
			}

			if got.Event == want {
				return
			}
		case <-deadline.C:
			t.Fatalf("timed out waiting for SSE event %q", want)
		}
	}
}

func assertStreamClosed(t *testing.T, eventsCh <-chan sseEvent, timeout time.Duration) {
	t.Helper()

	select {
	case got := <-eventsCh:
		if got.Err == nil {
			t.Fatalf("expected stream to close after done, got event=%q data=%q", got.Event, got.Data)
		}

		if !errors.Is(got.Err, io.EOF) && !strings.Contains(got.Err.Error(), "closed") {
			t.Fatalf("expected EOF/closed after done, got: %v", got.Err)
		}
	case <-time.After(timeout):
		t.Fatalf("expected stream to close after done")
	}
}

func assertHandlerDone(t *testing.T, done <-chan struct{}, timeout time.Duration) {
	t.Helper()

	select {
	case <-done:
	case <-time.After(timeout):
		t.Fatalf("expected handler to return after done")
	}
}

func TestTerminalDonePayloadFromUpdate_RejectsInvalidTerminalState(t *testing.T) {
	t.Parallel()

	payload, err := json.Marshal(map[string]string{
		"type":  "complete",
		"state": "SCANNING",
	})
	if err != nil {
		t.Fatalf("marshal payload: %v", err)
	}

	_, isTerminal, parseErr := terminalDonePayloadFromUpdate(payload)
	if isTerminal {
		t.Fatal("expected invalid terminal state payload to be rejected")
	}

	if parseErr == nil {
		t.Fatal("expected parse error for invalid terminal state payload")
	}
}

func TestTerminalDonePayloadFromUpdate_DerivesStateFromCompleteType(t *testing.T) {
	t.Parallel()

	payload, err := json.Marshal(map[string]string{
		"type": "complete",
	})
	if err != nil {
		t.Fatalf("marshal payload: %v", err)
	}

	done, isTerminal, parseErr := terminalDonePayloadFromUpdate(payload)
	if parseErr != nil {
		t.Fatalf("unexpected parse error: %v", parseErr)
	}

	if !isTerminal {
		t.Fatal("expected complete type to be terminal")
	}

	if done.State != models.JobStateDone {
		t.Fatalf("expected DONE state, got %q", done.State)
	}
}

func TestJobIDFromJobPath_RejectsMalformedID(t *testing.T) {
	if _, ok := jobIDFromJobPath("/api/v1/jobs/bad id/stream", "stream"); ok {
		t.Fatal("expected a job ID with a space to be rejected")
	}

	valid := "123e4567-e89b-12d3-a456-426614174000"
	if id, ok := jobIDFromJobPath("/api/v1/jobs/"+valid+"/stream", "stream"); !ok || id != valid {
		t.Fatalf("expected valid UUID to be accepted, got id=%q ok=%v", id, ok)
	}
}

func TestValidJobID(t *testing.T) {
	for _, good := range []string{
		"123e4567-e89b-12d3-a456-426614174000", // production UUID
		"job-structured-screenshots",           // readable fixture id
		"12345",
	} {
		if !validJobID(good) {
			t.Fatalf("expected %q to be accepted", good)
		}
	}

	for _, bad := range []string{
		"",
		"../../etc/passwd",      // path traversal
		"drop table jobs",       // spaces / SQL metachars
		"id\ninjected-log-line", // control char (log injection)
		strings.Repeat("a", 65), // over length bound
	} {
		if validJobID(bad) {
			t.Fatalf("expected %q to be rejected", bad)
		}
	}
}

type errorAfterInitialReader struct{ reads atomic.Int32 }

func (r *errorAfterInitialReader) GetJob(context.Context, string) (*jobstore.JobRecord, error) {
	if r.reads.Add(1) > 1 {
		return nil, errors.New("database unavailable")
	}

	return &jobstore.JobRecord{JobID: sseTestJobID, State: models.JobStateScanning}, nil
}
func TestStreamDatabaseErrorClosesWithoutDeclaringJobFailed(t *testing.T) {
	server, _, _ := newTestServer(t)
	reader := &errorAfterInitialReader{}
	server.statusReader = reader
	events, done := startJobStream(t, server, sseTestJobID)
	waitForSSEEvent(t, events, "status")
	assertStreamClosed(t, events, 2*time.Second)
	assertHandlerDone(t, done, time.Second)

	if reader.reads.Load() != 2 {
		t.Fatalf("expected one refresh, got %d", reader.reads.Load())
	}
}
func TestStreamCancellationStopsSnapshotPolling(t *testing.T) {
	server, _, _ := newTestServer(t)
	reader := &errorAfterInitialReader{}
	server.statusReader = reader

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	events, done := startJobStreamContext(ctx, t, server, sseTestJobID)
	waitForSSEEvent(t, events, "status")
	cancel()
	assertHandlerDone(t, done, time.Second)

	if reader.reads.Load() != 1 {
		t.Fatalf("polled after disconnect: %d", reader.reads.Load())
	}
}

func TestTerminalInitialSnapshotDoesNotReplayReady(t *testing.T) {
	server, _, _ := newTestServer(t)
	server.statusReader = &staticJobReader{rec: &jobstore.JobRecord{
		JobID: sseTestJobID, State: models.JobStateDone, TotalPages: 30,
		ExpectedScanners: []string{"axe"}, CompletedScanners: []string{"axe"},
		ScannerStatuses: map[string]models.ScannerStatus{"axe": {State: "completed", PagesScanned: 30, TotalPages: 30}},
	}}
	events, done := startJobStream(t, server, sseTestJobID)

	for _, want := range []string{"status", "done"} {
		select {
		case event := <-events:
			if event.Event != want {
				t.Fatalf("got %q, want %q: %s", event.Event, want, event.Data)
			}

			var payload struct {
				State models.JobState `json:"state"`
			}
			if err := json.Unmarshal([]byte(event.Data), &payload); err != nil {
				t.Fatal(err)
			}

			if payload.State != models.JobStateDone {
				t.Fatalf("state regressed on reload: %s", event.Data)
			}
		case <-time.After(2 * time.Second):
			t.Fatalf("missing %s event", want)
		}
	}

	assertHandlerDone(t, done, time.Second)
}

// The status event carries the position; an update follows only when it moves.
func TestJobStreamSendsTheQueuePositionOncePerMove(t *testing.T) {
	server, _, jobs := newTestServer(t)
	jobs.put(&models.Job{ID: "queued", State: models.JobStatePending, ExpectedScanners: []string{"axe"}})
	jobs.setQueuePosition("queued", 2)

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	events, done := startJobStreamContext(ctx, t, server, "queued")

	status := <-events
	if status.Event != "status" || !strings.Contains(status.Data, `"queue_position":2`) {
		t.Fatalf("first event = %+v, want the status with queue_position 2", status)
	}

	jobs.setQueuePosition("queued", 1)

	for {
		select {
		case event := <-events:
			if event.Err != nil {
				t.Fatalf("stream read error: %v", event.Err)
			}

			if event.Event != "update" {
				continue
			}

			if event.Data != `{"queue_position":1,"state":"PENDING","type":"queue"}` {
				t.Fatalf("first update = %s, want the move to position 1", event.Data)
			}

			cancel()
			assertHandlerDone(t, done, 2*time.Second)

			return
		case <-time.After(3 * time.Second):
			t.Fatal("no queue update after the position moved")
		}
	}
}

type manualJobEvents struct {
	ch chan struct{}
}

func (m *manualJobEvents) Subscribe(string) (<-chan struct{}, func()) {
	return m.ch, func() {}
}

func TestHandleJobStreamWakesImmediatelyOnJobEventNotification(t *testing.T) {
	const notifyJobID = "job-notify-123"

	server, _, _ := newTestServer(t)
	notifier := &manualJobEvents{ch: make(chan struct{}, 1)}
	server.config.JobEvents = notifier

	testJobs(server).put(scanningURLJob(notifyJobID, scannerTypeAxe))

	eventsCh, done := startJobStream(t, server, notifyJobID)
	waitForSSEEvent(t, eventsCh, "status")

	start := time.Now()

	testJobs(server).finish(t, notifyJobID, notifyJobID+"/report.json")

	notifier.ch <- struct{}{}

	waitForSSEEvent(t, eventsCh, "update")
	waitForSSEEvent(t, eventsCh, "done")

	if elapsed := time.Since(start); elapsed > 500*time.Millisecond {
		t.Fatalf("expected immediate SSE wakeup via JobEvents (<500ms), took %v", elapsed)
	}

	assertStreamClosed(t, eventsCh, time.Second)
	assertHandlerDone(t, done, time.Second)
}

func TestHandleJobStreamEnforcesPerClientAndGlobalConcurrencyLimits(t *testing.T) {
	server, _, _ := newTestServer(t)
	server.sseLimiter = newSSEStreamLimiter(1, 2)
	testJobs(server).put(scanningURLJob(sseTestJobID, scannerTypeAxe))

	ctx1, cancel1 := context.WithCancel(context.Background())
	defer cancel1()

	events1, done1 := startJobStreamContextFromIP(ctx1, t, server, sseTestJobID, "198.51.100.1:1000")
	waitForSSEEvent(t, events1, "status")

	// Second concurrent stream from the same client hits per-client limit (429).
	dupReq := httptest.NewRequest(http.MethodGet, "http://example.com/api/v1/jobs/"+sseTestJobID+"/stream", http.NoBody)
	dupReq.RemoteAddr = "198.51.100.1:1001"
	dupRec := httptest.NewRecorder()
	server.handleJobStream(dupRec, dupReq)

	if dupRec.Code != http.StatusTooManyRequests {
		t.Fatalf("same-client 2nd stream = %d, want 429", dupRec.Code)
	}

	// Different client fills global limit (2).
	ctx2, cancel2 := context.WithCancel(context.Background())
	defer cancel2()

	events2, done2 := startJobStreamContextFromIP(ctx2, t, server, sseTestJobID, "198.51.100.2:1000")
	waitForSSEEvent(t, events2, "status")

	// Third client hits global cap (503).
	thirdReq := httptest.NewRequest(
		http.MethodGet,
		"http://example.com/api/v1/jobs/"+sseTestJobID+"/stream",
		http.NoBody,
	)
	thirdReq.RemoteAddr = "198.51.100.3:1000"
	thirdRec := httptest.NewRecorder()
	server.handleJobStream(thirdRec, thirdReq)

	if thirdRec.Code != http.StatusServiceUnavailable {
		t.Fatalf("global-capped stream = %d, want 503", thirdRec.Code)
	}

	// Closing stream 1 releases its slot for the same client.
	cancel1()
	assertHandlerDone(t, done1, time.Second)

	ctx3, cancel3 := context.WithCancel(context.Background())
	defer cancel3()

	events3, done3 := startJobStreamContextFromIP(ctx3, t, server, sseTestJobID, "198.51.100.1:1002")
	waitForSSEEvent(t, events3, "status")

	cancel2()
	cancel3()
	assertHandlerDone(t, done2, time.Second)
	assertHandlerDone(t, done3, time.Second)
}

func TestHandleJobStreamEnforcesMaxStreamDuration(t *testing.T) {
	server, _, _ := newTestServer(t)
	server.config.MaxSSEStreamDuration = 50 * time.Millisecond
	testJobs(server).put(scanningURLJob(sseTestJobID, scannerTypeAxe))

	events, done := startJobStream(t, server, sseTestJobID)
	waitForSSEEvent(t, events, "status")
	waitForSSEEvent(t, events, "update")

	assertStreamClosed(t, events, time.Second)
	assertHandlerDone(t, done, time.Second)
}

func startJobStreamContextFromIP(
	ctx context.Context,
	t *testing.T,
	server *Server,
	jobID, remoteAddr string,
) (eventsCh chan sseEvent, done chan struct{}) {
	t.Helper()

	pr, pw := io.Pipe()

	t.Cleanup(func() {
		_ = pr.Close()
	})

	req := httptest.NewRequest(http.MethodGet, "http://example.com/api/v1/jobs/"+jobID+"/stream", http.NoBody).
		WithContext(ctx)
	req.RemoteAddr = remoteAddr

	done = make(chan struct{})

	go func() {
		defer close(done)

		w := newPipeResponseWriter(pw)
		server.handleJobStream(w, req)

		_ = pw.Close()
	}()

	reader := bufio.NewReader(pr)
	eventsCh = make(chan sseEvent, 16)

	go func() {
		defer close(eventsCh)

		for {
			evType, data, err := readNextSSEEvent(reader)
			if err != nil {
				eventsCh <- sseEvent{Err: err}

				return
			}

			eventsCh <- sseEvent{Event: evType, Data: data}
		}
	}()

	return eventsCh, done
}
