package main

import (
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/mattboback/stageflow/clients/cli/internal/exitcode"
	"github.com/mattboback/stageflow/clients/cli/internal/testsupport"
)

func TestNewScanCmd_DefaultsScreenshotCaptureOn(t *testing.T) {
	cmd := newScanCmd(&rootOptions{})
	flag := cmd.Flags().Lookup("screenshot")

	if flag == nil {
		t.Fatal("missing --screenshot flag")
	}

	testsupport.RequireEqual(t, flag.DefValue, "true", "screenshot default")
}

func TestNewScanAndReportCmd_ExposeFilterAndColorFlags(t *testing.T) {
	scanCmd := newScanCmd(&rootOptions{})
	reportCmd := newReportCmd(&rootOptions{})

	for _, flagName := range []string{"severity", "category", "summary-only", "scanner", "page", "no-color"} {
		sf := scanCmd.Flags().Lookup(flagName)
		if sf == nil || sf.Hidden {
			t.Fatalf("scan flag --%s missing or hidden", flagName)
		}

		rf := reportCmd.Flags().Lookup(flagName)
		if rf == nil || rf.Hidden {
			t.Fatalf("report flag --%s missing or hidden", flagName)
		}
	}
}

func TestRunScanCmd_RejectsMixedPathAndURLTargets(t *testing.T) {
	dir := t.TempDir()
	testsupport.RequireNoErr(t, os.WriteFile(filepath.Join(dir, "index.html"), []byte("<html></html>"), 0o600))

	cmd := newScanCmd(&rootOptions{apiURL: "http://localhost:8080"})
	err := runScanCmd(
		cmd,
		&rootOptions{apiURL: "http://localhost:8080"},
		scanCommandOptions{},
		[]string{dir, "https://example.com"},
	)

	var ece exitcode.Error
	if !errors.As(err, &ece) || ece.Code != 2 {
		t.Fatalf("expected exit-code-2 error for mixed targets, got %v", err)
	}
}

func TestRunScanCmd_RejectsAuthFlagsForPathTargets(t *testing.T) {
	dir := t.TempDir()
	testsupport.RequireNoErr(t, os.WriteFile(filepath.Join(dir, "index.html"), []byte("<html></html>"), 0o600))

	cmd := newScanCmd(&rootOptions{apiURL: "http://localhost:8080"})
	opts := scanCommandOptions{authStatePath: "state.json"}
	err := runScanCmd(cmd, &rootOptions{apiURL: "http://localhost:8080"}, opts, []string{dir})

	var ece exitcode.Error
	if !errors.As(err, &ece) || ece.Code != 2 {
		t.Fatalf("expected exit-code-2 error for auth flags on path target, got %v", err)
	}
}

func TestCLIScanAndReport_SARIFAndFilters(t *testing.T) {
	server, jobID := newCLISmokeAPIServer(t)
	defer server.Close()

	stdout, stderr, code := runCLI(
		t,
		"stageflow",
		"--api",
		server.URL,
		"scan",
		"https://example.com",
		"--format",
		"sarif",
		"--no-color",
	)
	if code != 0 {
		t.Fatalf("scan sarif exit=%d stderr=%q", code, stderr)
	}

	for _, want := range []string{
		`"version": "2.1.0"`,
		`"name": "StageFlow"`,
		`"axe/color-contrast"`,
	} {
		if !strings.Contains(stdout, want) {
			t.Fatalf("scan sarif stdout missing %q:\n%s", want, stdout)
		}
	}

	stdout, stderr, code = runCLI(
		t,
		"stageflow",
		"--api",
		server.URL,
		"report",
		jobID,
		"--scanner",
		"axe",
		"--page",
		"/",
		"--severity",
		"critical",
		"--no-color",
	)
	if code != 0 {
		t.Fatalf("report filtered exit=%d stderr=%q", code, stderr)
	}

	for _, want := range []string{
		"Issues: 1",
		"Scanner filter: axe",
		"Page filter: /",
		"Critical issue",
	} {
		if !strings.Contains(stdout, want) {
			t.Fatalf("filtered report stdout missing %q:\n%s", want, stdout)
		}
	}

	if strings.Contains(stdout, "Minor issue") {
		t.Fatalf("filtered report should exclude minor issue:\n%s", stdout)
	}
}
