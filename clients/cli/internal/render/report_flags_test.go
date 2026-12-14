package render

import (
	"errors"
	"testing"

	"github.com/spf13/cobra"

	"github.com/mattboback/stageflow/clients/cli/internal/exitcode"
	"github.com/mattboback/stageflow/clients/cli/internal/testsupport"
)

func TestWrapRenderError_NilReturnsNil(t *testing.T) {
	if got := WrapError(nil); got != nil {
		t.Fatalf("expected nil, got %v", got)
	}
}

func TestWrapRenderError_ExitCode1IsPreserved(t *testing.T) {
	inner := errors.New("threshold exceeded")
	err := WrapError(exitcode.Error{Code: 1, Err: inner})

	var ece exitcode.Error
	if !errors.As(err, &ece) {
		t.Fatalf("expected exitcode.Error, got %T: %v", err, err)
	}

	if ece.Code != 1 {
		t.Errorf("expected exit code 1, got %d", ece.Code)
	}
}

func TestWrapRenderError_PlainErrorBecomesExitCode2(t *testing.T) {
	err := WrapError(errors.New("render failed"))

	var ece exitcode.Error
	if !errors.As(err, &ece) {
		t.Fatalf("expected exitcode.Error, got %T: %v", err, err)
	}

	if ece.Code != 2 {
		t.Errorf("expected exit code 2, got %d", ece.Code)
	}
}

func TestWrapRenderError_ExitCode2IsWrappedAsCode2(t *testing.T) {
	original := exitcode.Error{Code: 2, Err: errors.New("original")}
	err := WrapError(original)

	var ece exitcode.Error
	if !errors.As(err, &ece) {
		t.Fatalf("expected exitcode.Error, got %T: %v", err, err)
	}

	if ece.Code != 2 {
		t.Errorf("expected exit code 2, got %d", ece.Code)
	}
}

func TestBindReportFlags_VisibilityAndOptions(t *testing.T) {
	var flags ReportFlags

	cmd := &cobra.Command{Use: "scan"}
	BindReportFlags(cmd, &flags, true)

	for _, visibleFlag := range []string{
		"severity",
		"category",
		"summary-only",
		"scanner",
		"page",
		"no-color",
	} {
		f := cmd.Flags().Lookup(visibleFlag)
		if f == nil {
			t.Fatalf("missing flag --%s", visibleFlag)
		}

		if f.Hidden {
			t.Fatalf("expected --%s to be visible on scan, got Hidden=true", visibleFlag)
		}
	}

	maxOcc := cmd.Flags().Lookup("max-occurrences")
	if maxOcc == nil || !maxOcc.Hidden {
		t.Fatal("expected --max-occurrences to remain hidden when hideAdvanced=true")
	}

	testsupport.RequireNoErr(t, cmd.Flags().Set("scanner", "axe,seo"))
	testsupport.RequireNoErr(t, cmd.Flags().Set("page", "/pricing"))
	testsupport.RequireNoErr(t, cmd.Flags().Set("no-color", "true"))

	opts := flags.RenderOptions(FormatSARIF)
	testsupport.RequireEqual(t, opts.Format, FormatSARIF, "opts.Format")
	testsupport.RequireEqual(t, opts.MaxIssues, 0, "SARIF defaults to unlimited issues")
	testsupport.RequireDeepEqual(t, opts.Scanners, []string{"axe", "seo"}, "opts.Scanners")
	testsupport.RequireEqual(t, opts.Page, "/pricing", "opts.Page")
	testsupport.RequireEqual(t, opts.NoColor, true, "opts.NoColor")
}

func TestReportFlags_MachineReadableFormatsDefaultToUnlimitedIssues(t *testing.T) {
	var flags ReportFlags

	cmd := &cobra.Command{Use: "scan"}
	BindReportFlags(cmd, &flags, true)

	testsupport.RequireEqual(t, flags.RenderOptions(FormatText).MaxIssues, DefaultMaxIssues, "text default max-issues")
	testsupport.RequireEqual(
		t,
		flags.RenderOptions(FormatMarkdown).MaxIssues,
		DefaultMaxIssues,
		"markdown default max-issues",
	)
	testsupport.RequireEqual(t, flags.RenderOptions(FormatJSON).MaxIssues, 0, "json default max-issues unlimited")
	testsupport.RequireEqual(t, flags.RenderOptions(FormatSARIF).MaxIssues, 0, "sarif default max-issues unlimited")

	testsupport.RequireNoErr(t, cmd.Flags().Set("max-issues", "50"))
	testsupport.RequireEqual(t, flags.RenderOptions(FormatJSON).MaxIssues, 50, "json explicit --max-issues=50")
	testsupport.RequireEqual(t, flags.RenderOptions(FormatSARIF).MaxIssues, 50, "sarif explicit --max-issues=50")
}
