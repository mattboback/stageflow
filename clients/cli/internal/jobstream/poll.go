package jobstream

import (
	"context"
	"fmt"
	"io"
	"net/url"
	"time"

	"github.com/mattboback/stageflow/clients/cli/internal/apiclient"
)

const (
	defaultPollInterval       = 2 * time.Second
	defaultMaxConsecutiveErrs = 5
	defaultPollErrorBackoff   = 500 * time.Millisecond
	defaultMaxPollBackoff     = 4 * time.Second
)

type pollConfig struct {
	interval             time.Duration
	maxConsecutiveErrors int
	initialErrorBackoff  time.Duration
	maxErrorBackoff      time.Duration
}

func defaultPollConfig() pollConfig {
	return pollConfig{
		interval:             defaultPollInterval,
		maxConsecutiveErrors: defaultMaxConsecutiveErrs,
		initialErrorBackoff:  defaultPollErrorBackoff,
		maxErrorBackoff:      defaultMaxPollBackoff,
	}
}

func pollJobState(ctx context.Context, c *apiclient.Client, jobID string, out io.Writer) error {
	return pollJobStateWithConfig(ctx, c, jobID, out, defaultPollConfig())
}

func pollJobStateWithConfig(
	ctx context.Context,
	c *apiclient.Client,
	jobID string,
	out io.Writer,
	cfg pollConfig,
) error {
	apiPath := fmt.Sprintf("/api/v1/jobs/%s", url.PathEscape(jobID))
	state := newStreamState()
	maxErrors := max(cfg.maxConsecutiveErrors, 1)
	consecutiveErrs := 0

	for {
		status, pollErr := fetchPolledJobStatus(ctx, c, apiPath)
		if pollErr != nil {
			if ctx.Err() != nil {
				return ctx.Err()
			}

			consecutiveErrs++
			if consecutiveErrs >= maxErrors {
				return pollErr
			}

			if waitErr := waitDuration(ctx, pollErrorDelay(cfg, consecutiveErrs)); waitErr != nil {
				return waitErr
			}

			continue
		}

		consecutiveErrs = 0

		isDone, emitErr := emitStatusSnapshot(out, state, &status)
		if emitErr != nil || isDone {
			return emitErr
		}

		if waitErr := waitDuration(ctx, cfg.interval); waitErr != nil {
			return waitErr
		}
	}
}

func fetchPolledJobStatus(
	ctx context.Context,
	c *apiclient.Client,
	apiPath string,
) (apiclient.JobStatus, error) {
	var status apiclient.JobStatus
	if err := c.GetJSON(ctx, apiPath, &status); err != nil {
		return apiclient.JobStatus{}, fmt.Errorf("poll failed: %w", err)
	}

	return status, nil
}

func pollErrorDelay(cfg pollConfig, consecutiveErrs int) time.Duration {
	delay := cfg.initialErrorBackoff
	if delay <= 0 {
		return 0
	}

	for range consecutiveErrs - 1 {
		if cfg.maxErrorBackoff > 0 && delay >= cfg.maxErrorBackoff {
			return cfg.maxErrorBackoff
		}

		delay *= 2
	}

	if cfg.maxErrorBackoff > 0 && delay > cfg.maxErrorBackoff {
		return cfg.maxErrorBackoff
	}

	return delay
}

func waitDuration(ctx context.Context, d time.Duration) error {
	if d <= 0 {
		return ctx.Err()
	}

	timer := time.NewTimer(d)
	defer timer.Stop()

	select {
	case <-ctx.Done():
		return ctx.Err()
	case <-timer.C:
		return nil
	}
}
