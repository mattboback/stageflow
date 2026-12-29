package main

import (
	"errors"
	"fmt"
	"strings"

	"github.com/spf13/cobra"

	"github.com/mattboback/stageflow/clients/cli/internal/apiclient"
	"github.com/mattboback/stageflow/clients/cli/internal/exitcode"
	"github.com/mattboback/stageflow/clients/cli/internal/render"
)

func newReportCmd(root *rootOptions) *cobra.Command {
	var (
		allowPartial bool
		reportOpts   render.ReportFlags
	)

	cmd := &cobra.Command{
		Use:                   "report <job-id>",
		Short:                 "Fetch and display results for an existing job",
		DisableFlagsInUseLine: true,
		Args:                  cobra.ExactArgs(1),
		RunE: func(cmd *cobra.Command, args []string) error {
			if reportOpts.MaxIssues < 0 {
				return exitcode.Error{Code: 2, Err: errors.New("--max-issues must be >= 0")}
			}

			client := newAPICommandClient(root)
			jobID := args[0]

			status, err := client.FetchJobStatus(cmd.Context(), jobID)
			if err != nil {
				return exitcode.Error{Code: 2, Err: fmt.Errorf("fetch job status: %w", err)}
			}

			switch status.State {
			case apiclient.JobStateDone:
			case apiclient.JobStateFailed:
				return exitcode.Error{Code: 2, Err: fmt.Errorf("job failed: %s", status.Error)}
			default:
				return exitcode.Error{Code: 2, Err: fmt.Errorf("job is not completed yet: %s", status.State)}
			}

			doc, err := client.FetchReport(cmd.Context(), jobID)
			if err != nil {
				return exitcode.Error{Code: 2, Err: fmt.Errorf("fetch report: %w", err)}
			}

			format, err := root.renderFormat()
			if err != nil {
				return exitcode.Error{Code: 2, Err: err}
			}

			renderErr := render.WrapError(
				render.UnifiedReport(cmd.OutOrStdout(), root.apiURL, status, doc, reportOpts.RenderOptions(format)),
			)

			incomplete, warnErr := render.WarnIfPartial(cmd.ErrOrStderr(), doc)
			if warnErr != nil {
				return exitcode.Error{Code: 2, Err: warnErr}
			}

			// A partial report cannot pass a --fail-on gate: the missing scanner's
			// findings were never checked. That outranks the gate's own result.
			if len(incomplete) > 0 && !allowPartial {
				return exitcode.Error{Code: 2, Err: fmt.Errorf(
					"partial report: %s did not finish; pass --allow-partial to accept it",
					strings.Join(incomplete, ", "),
				)}
			}

			return renderErr
		},
	}
	cmd.Flags().BoolVar(
		&allowPartial,
		"allow-partial",
		false,
		"Exit 0 even when a scanner did not finish (by default a partial report exits 2)",
	)
	render.BindReportFlags(cmd, &reportOpts, false)

	return cmd
}
