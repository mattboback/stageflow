package main

import (
	"strings"
	"testing"
	"time"

	"github.com/spf13/cobra"
)

func TestScanWaitDefaultsCoverQueueAndExecution(t *testing.T) {
	for _, command := range []struct {
		name   string
		create func(*rootOptions) *cobra.Command
	}{
		{name: "scan", create: newScanCmd},
		{name: "live diff", create: newDiffCmd},
	} {
		t.Run(command.name, func(t *testing.T) {
			cmd := command.create(&rootOptions{})

			wait, err := cmd.Flags().GetDuration("timeout")
			if err != nil {
				t.Fatal(err)
			}

			if wait != 90*time.Minute {
				t.Fatalf("default wait = %v, want 90m for queue and execution", wait)
			}

			if parseErr := cmd.ParseFlags([]string{"--timeout", "17s"}); parseErr != nil {
				t.Fatal(parseErr)
			}

			wait, err = cmd.Flags().GetDuration("timeout")
			if err != nil {
				t.Fatal(err)
			}

			if wait != 17*time.Second {
				t.Fatalf("explicit wait = %v, want 17s", wait)
			}
		})
	}
}

func TestScanAndDiffRejectNonPositiveTimeout(t *testing.T) {
	cases := []struct {
		name string
		args []string
	}{
		{name: "scan zero", args: []string{"stageflow", "scan", "https://example.com", "--timeout", "0"}},
		{name: "scan negative", args: []string{"stageflow", "scan", "https://example.com", "--timeout", "-1s"}},
		{name: "diff zero", args: []string{"stageflow", "diff", "baseline.json", "current.json", "--timeout", "0"}},
		{
			name: "diff negative",
			args: []string{"stageflow", "diff", "baseline.json", "current.json", "--timeout", "-1s"},
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			stdout, stderr, code := runCLI(t, tc.args...)
			if code != 2 {
				t.Fatalf("exit=%d, want 2; stdout=%q stderr=%q", code, stdout, stderr)
			}

			if !strings.Contains(stderr, "--timeout must be positive") {
				t.Fatalf("stderr = %q, want --timeout must be positive", stderr)
			}
		})
	}
}
