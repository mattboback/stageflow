package apiclient

import (
	"context"
	"fmt"
	"io"
	"mime/multipart"
	"net/http"
	"os"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
)

// SubmitZipJob uploads a ZIP archive of a static site to POST /api/v1/jobs/zip
// and returns the created job. The archive is streamed, not buffered.
func (c *Client) SubmitZipJob(
	ctx context.Context,
	zipPath string,
	modules []string,
	screenshot bool,
	fields ...map[string]string,
) (SubmitJobResponse, error) {
	reqURL, err := c.BuildURL("/api/v1/jobs/zip")
	if err != nil {
		return SubmitJobResponse{}, err
	}

	file, err := os.Open(zipPath) // #nosec G304 -- uploading a user-supplied archive is the point
	if err != nil {
		return SubmitJobResponse{}, fmt.Errorf("open archive: %w", err)
	}

	return c.submitZipArchive(ctx, reqURL.String(), file, filepath.Base(zipPath), modules, screenshot, fields...)
}

func (c *Client) submitZipArchive(
	ctx context.Context,
	reqURL string,
	archive io.ReadCloser,
	filename string,
	modules []string,
	screenshot bool,
	fields ...map[string]string,
) (SubmitJobResponse, error) {
	bodyReader, contentType := zipUploadBody(archive, filename, modules, screenshot, fields...)

	req, err := http.NewRequestWithContext(ctx, http.MethodPost, reqURL, bodyReader)
	if err != nil {
		_ = bodyReader.Close()

		return SubmitJobResponse{}, err
	}

	req.Header.Set("Content-Type", contentType)

	resp, err := c.Do(req)
	if err != nil {
		_ = bodyReader.Close()

		return SubmitJobResponse{}, fmt.Errorf("failed to execute request: %w", err)
	}

	defer func() { _ = resp.Body.Close() }()

	var out SubmitJobResponse
	if err = decodeJSONResponse(resp, &out); err != nil {
		return SubmitJobResponse{}, err
	}

	return out, nil
}

// zipUploadBody streams a multipart body: the archive under "file", plus the
// modules CSV and screenshot toggle fields. It closes archive when done.
func zipUploadBody(
	archive io.ReadCloser,
	filename string,
	modules []string,
	screenshot bool,
	fields ...map[string]string,
) (io.ReadCloser, string) {
	pr, pw := io.Pipe()
	writer := multipart.NewWriter(pw)

	go func() {
		err := writeZipUploadParts(writer, archive, filename, modules, screenshot, fields...)

		_ = archive.Close()

		pw.CloseWithError(err)
	}()

	return pr, writer.FormDataContentType()
}

func writeZipUploadParts(
	writer *multipart.Writer,
	archive io.Reader,
	filename string,
	modules []string,
	screenshot bool,
	fields ...map[string]string,
) error {
	for _, extra := range fields {
		keys := make([]string, 0, len(extra))
		for key := range extra {
			keys = append(keys, key)
		}

		sort.Strings(keys)

		for _, key := range keys {
			if err := writer.WriteField(key, extra[key]); err != nil {
				return err
			}
		}
	}

	part, err := writer.CreateFormFile("file", filename)
	if err != nil {
		return err
	}

	if _, err = io.Copy(part, archive); err != nil {
		return err
	}

	if len(modules) > 0 {
		if err = writer.WriteField("modules", strings.Join(modules, ",")); err != nil {
			return err
		}
	}

	if err = writer.WriteField("screenshot", strconv.FormatBool(screenshot)); err != nil {
		return err
	}

	return writer.Close()
}
