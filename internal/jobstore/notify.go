package jobstore

import (
	"context"
	"database/sql"
	"sync"
	"time"

	"github.com/jackc/pgx/v5"
)

// JobNotifyChannel is the PostgreSQL LISTEN/NOTIFY channel carrying job IDs on state transitions.
const JobNotifyChannel = "stageflow_jobs"

const (
	notifyInitialBackoff = 100 * time.Millisecond
	notifyMaxBackoff     = 5 * time.Second
)

func notifyJob(ctx context.Context, tx *sql.Tx, id string) error {
	_, err := tx.ExecContext(ctx, `SELECT pg_notify($1, $2)`, JobNotifyChannel, id)
	return err
}

// JobEventListener maintains one PostgreSQL LISTEN connection and fans out job
// change notifications to local subscribers.
type JobEventListener struct {
	databaseURL string

	mu      sync.RWMutex
	nextID  uint64
	subs    map[string]map[uint64]chan struct{}
	allSubs map[uint64]chan string
}

// NewJobEventListener constructs a pub-sub listener for JobNotifyChannel.
func NewJobEventListener(databaseURL string) *JobEventListener {
	return &JobEventListener{
		databaseURL: databaseURL,
		subs:        make(map[string]map[uint64]chan struct{}),
		allSubs:     make(map[uint64]chan string),
	}
}

// Subscribe registers a wake channel for notifications targeting jobID.
func (l *JobEventListener) Subscribe(jobID string) (<-chan struct{}, func()) {
	ch := make(chan struct{}, 1)

	l.mu.Lock()
	l.nextID++

	subID := l.nextID
	if l.subs[jobID] == nil {
		l.subs[jobID] = make(map[uint64]chan struct{})
	}

	l.subs[jobID][subID] = ch
	l.mu.Unlock()

	var once sync.Once

	unsubscribe := func() {
		once.Do(func() {
			l.mu.Lock()
			if jobSubs, ok := l.subs[jobID]; ok {
				delete(jobSubs, subID)

				if len(jobSubs) == 0 {
					delete(l.subs, jobID)
				}
			}
			l.mu.Unlock()
		})
	}

	return ch, unsubscribe
}

// SubscribeAll registers a wake channel receiving every notified job ID.
func (l *JobEventListener) SubscribeAll() (<-chan string, func()) {
	ch := make(chan string, 16)

	l.mu.Lock()
	l.nextID++
	subID := l.nextID
	l.allSubs[subID] = ch
	l.mu.Unlock()

	var once sync.Once

	unsubscribe := func() {
		once.Do(func() {
			l.mu.Lock()
			delete(l.allSubs, subID)
			l.mu.Unlock()
		})
	}

	return ch, unsubscribe
}

// Start connects to PostgreSQL, listens on JobNotifyChannel with automatic
// exponential backoff reconnect, and returns cleanly when ctx is canceled.
func (l *JobEventListener) Start(ctx context.Context) {
	if l == nil || l.databaseURL == "" {
		<-ctx.Done()
		return
	}

	backoff := notifyInitialBackoff
	reconnected := false

	for {
		if ctx.Err() != nil {
			return
		}

		connected, err := l.listenOnce(ctx, reconnected)
		if ctx.Err() != nil {
			return
		}

		if connected {
			backoff = notifyInitialBackoff
			reconnected = true
		}

		if err != nil {
			timer := time.NewTimer(backoff)
			select {
			case <-ctx.Done():
				timer.Stop()
				return
			case <-timer.C:
			}

			backoff *= 2
			if backoff > notifyMaxBackoff {
				backoff = notifyMaxBackoff
			}
		}
	}
}

func (l *JobEventListener) listenOnce(ctx context.Context, broadcastOnListen bool) (bool, error) {
	conn, err := pgx.Connect(ctx, l.databaseURL)
	if err != nil {
		return false, err
	}

	defer func() {
		closeCtx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
		defer cancel()

		_ = conn.Close(closeCtx)
	}()

	if _, err = conn.Exec(ctx, "LISTEN "+JobNotifyChannel); err != nil {
		return false, err
	}

	if broadcastOnListen {
		l.broadcastReconnect()
	}

	for {
		notification, waitErr := conn.WaitForNotification(ctx)
		if waitErr != nil {
			return true, waitErr
		}

		if notification != nil {
			l.dispatch(notification.Payload)
		}
	}
}

func (l *JobEventListener) dispatch(jobID string) {
	l.mu.RLock()
	defer l.mu.RUnlock()

	if jobID != "" {
		for _, ch := range l.subs[jobID] {
			select {
			case ch <- struct{}{}:
			default:
			}
		}
	}

	for _, ch := range l.allSubs {
		select {
		case ch <- jobID:
		default:
		}
	}
}

func (l *JobEventListener) broadcastReconnect() {
	l.mu.RLock()
	defer l.mu.RUnlock()

	for _, jobSubs := range l.subs {
		for _, ch := range jobSubs {
			select {
			case ch <- struct{}{}:
			default:
			}
		}
	}

	for _, ch := range l.allSubs {
		select {
		case ch <- "":
		default:
		}
	}
}
