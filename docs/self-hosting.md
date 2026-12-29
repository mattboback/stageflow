# Self-hosting

[Overview](../README.md) · [Architecture](architecture.md) · [Security](../SECURITY.md)

StageFlow runs on rootless Podman. Docker is not supported because the Podman runtime and socket model are part of the job-isolation design.

## Requirements

- Go 1.26.11 or later
- Node.js 24.x (24.18.0 or newer)
- Bun 1.3.8
- Rootless Podman with Compose support and a running user Podman socket
- `just`
- Git, Bash and `curl`

On Linux with systemd, start the socket with `systemctl --user start podman.socket`. From the repository root, copy the local defaults, check the runtime and configuration, then start the stack:

```bash
cp .env.example .env
just diagnose
just demo
```

`just demo` builds the local images, starts the Compose project with its shared artifact volume, and waits for readiness.

| Surface | URL                     |
| ------- | ----------------------- |
| Web     | `http://localhost:3000` |
| API     | `http://localhost:8080` |

Use `just dev up`, `just dev logs`, `just dev restart` and `just dev down` for the individual lifecycle steps. `.env.example` contains the local defaults; `infra/compose/podman-compose.yml` defines the stack wiring. For another isolated stack, choose a unique `COMPOSE_PROJECT_NAME` and non-conflicting `FRONTEND_PORT`, `PLATFORM_API_PORT` and `ORCHESTRATOR_PORT`.

## Private-target development

Set these values in `.env` when scanner pods must reach localhost or a private-network target:

```dotenv
PLATFORM_API_ALLOW_PRIVATE_TARGETS=true
POD_NETNS_MODE=host
POD_NETWORK=
```

Then restart the stack with `just dev restart`, set `STAGEFLOW_API_KEY` to the same value as `PLATFORM_API_TOKEN`, and pass `--allow-private-targets`:

```bash
STAGEFLOW_API_KEY='your-local-api-token' stageflow scan http://127.0.0.1:5173 \
  --api http://localhost:8080 --allow-private-targets
```

Host mode reaches the workstation on Linux; on macOS and Windows it reaches the Podman VM.

## Public deployment checklist

Before exposing StageFlow:

1. Replace every `change-me` value in `.env`.
2. Set explicit CORS origins and `VITE_API_URL`/`VITE_SITE_URL`; rebuild the frontend after changing its build-time URLs.
3. Put a TLS reverse proxy in front: `/api/*` to platform-api and everything else to the frontend. Set `PLATFORM_API_TRUSTED_PROXIES` to the proxy's source address. The proxy should inject no credentials.
4. Keep private-target scanning disabled unless it is an intentional trust boundary, and keep the Podman socket rootless with `no-new-privileges`.
5. Apply host egress policy to reduce DNS-rebinding and metadata-service risk. The isolated job network blocks other Podman networks, not ports bound on the host.
6. Run `just ci` ([contributor prerequisites](../CONTRIBUTING.md#full-quality-gate)), then complete one URL scan and one ZIP scan through the public edge, including SSE progress and final report retrieval.

Self-hosted deployments accept up to 250 URLs per scan and enable ZIP uploads by default; `PLATFORM_API_MAX_PAGES` and `PLATFORM_API_ZIP_UPLOAD_ENABLED` control intake, and `ORCHESTRATOR_MEMORY_BUDGET_MB` (default `10240`) bounds concurrent job admission. The hosted service accepts up to 100 public URLs and does not accept ZIP uploads. Terminal job rows and artifact directories are removed 24 hours after completion.

## Production Quadlet deployment

For systemd-managed rootless Podman hosts, render the templates under `infra/quadlets/` with `infra/quadlets/quadlet-install.sh`:

```bash
IMAGE_TAG=<tag> \
POSTGRES_ENV_FILE=~/.config/stageflow/postgres.env \
API_ENV_FILE=~/.config/stageflow/api.env \
ORCHESTRATOR_ENV_FILE=~/.config/stageflow/orchestrator.env \
./infra/quadlets/quadlet-install.sh
```

`POSTGRES_ENV_FILE`, `API_ENV_FILE`, and `ORCHESTRATOR_ENV_FILE` default to `ENV_FILE` (`~/.config/stageflow/production.env`) when omitted, but scoping secrets per service keeps `PLATFORM_API_TOKEN` out of PostgreSQL and the orchestrator and keeps `POSTGRES_PASSWORD` scoped to PostgreSQL. When unset in `API_ENV_FILE`/`ENV_FILE`, `quadlet-install.sh` defaults `PLATFORM_API_ALLOW_PRIVATE_TARGETS=false`, `PLATFORM_API_MAX_PAGES=100`, and `PLATFORM_API_ZIP_UPLOAD_ENABLED=false` (hosted policy) and honors explicit overrides from `API_ENV_FILE`/`ENV_FILE` when set; configure `PLATFORM_API_TRUSTED_PROXIES` in `API_ENV_FILE` for your edge proxy.

## When scans cannot start

The API liveness check at `/healthz` can succeed while intake is paused. Check
`GET /api/v1/scans/readiness` for disk and pending queue availability. This
read-only snapshot does not reserve a slot. Check the orchestrator's internal
`/healthz` separately for worker and job image readiness.

HTTP 503 responses for these conditions keep the `SERVICE_UNAVAILABLE` code.
Inspect `error.meta.reason` to choose a response.

| Reason | Operator action |
| --- | --- |
| `queue_full` | Check worker health and use the 30-second Retry-After interval. |
| `low_disk` | Restore space on the jobs volume. Selecting fewer URLs cannot bypass the reserve. |
| `service_unavailable` | Check the API logs and database connectivity before retrying. |

The API and orchestrator log a warning when free space drops below 10 GiB.
Both stop taking new work below 2 GiB. Monitor the filesystem containing
the jobs directory. On a Compose installation (default project `stageflow_dev`),
inspect it with
`df -h "$(podman volume inspect "${STAGEFLOW_DATA_VOLUME:-${COMPOSE_PROJECT_NAME:-stageflow_dev}_data}" --format '{{.Mountpoint}}')"`.
On a Quadlet installation, inspect `stageflow_data`:
`df -h "$(podman volume inspect stageflow_data --format '{{.Mountpoint}}')"`.
For a custom mount use its actual data path.

Check disk consumers and retention before removing anything. Expand storage or
clear verified rebuildable caches from idle checkouts. Preserve active job files,
backups, database volumes, current scanner and extractor images, and rollback
images. Avoid broad container pruning. Recheck both endpoints, run a one-page
scan and check free space again before resubmitting a large job.
