# Local Docker deployment

This is an experimental, single-machine deployment of the current checkout using the same
Wrangler/workerd local runtime as `pnpm run-local`. It does not deploy Workers to Cloudflare.
Docker Desktop must be running (or Docker Engine with the Compose plugin on Linux).

From the repository root:

```sh
docker compose up --build -d
docker compose logs -f workshop
```

Open http://localhost:8787 once the container is healthy (`docker compose ps`). The first build
downloads Linux dependencies and builds the frontend, backend and gatekeeper assets. Worker
compilation runs sequentially to fit smaller Docker VMs. Allow several minutes. Port 8787 must be
free. The port is published only on the host's loopback interface.

Create your own account in the app. The local runtime grants the username `admin` administrator
access. Add your model provider and credentials through the app to use agents. OAuth connectors
need their own provider configuration; no host `.env`, `.dev.vars`, Cloudflare login, or existing
local application state is copied into the image.

## Lifecycle and storage

```sh
docker compose stop       # stop, keeping the container and data
docker compose start      # start again
docker compose down       # remove containers, keeping the data volume
docker compose up -d      # recreate containers against the existing data
```

The named volume `serspace-local_workshop-data`, mounted at `/data`, stores local Durable Object,
KV and R2 state. It is separate from the host checkout's `.wrangler` data. Do not use
`docker compose down --volumes` unless you intend to delete this instance's data. Rebuild with
`docker compose up --build -d` after source changes; source files are not bind-mounted.

## Scope

The image runs `--prepare-only` at build time and starts with `--prebuilt`, which skips custom
builds and UI watchers while retaining Wrangler's bundling and local service emulation. It is
for local evaluation, not yet a supported public-server deployment. External-provider deployment,
TLS, OAuth callback routing, backup/restore procedures and standalone workerd packaging are later
work. Cloudflare-only integrations still require Cloudflare credentials when enabled; the default
container does not enable remote Workers AI bindings. Browser-dependent exports require separate
validation on the target architecture.

`CFOS_DEV_IP` and `CFOS_DEV_PERSIST_TO` configure the existing development launcher for the
container's listening interface and mounted state directory. Their absence preserves ordinary
`pnpm dev-server` behavior. The container's Workshop runs as a local instance
(`WORKSHOP_ENVIRONMENT` is `development`), so the chat's display-only preprocess log rows are
posted by default; set `WORKSHOP_PREPROCESS_LOG=off` in the service's `environment:` to silence
them (deployments never set the var, so it is off there — see `preprocessLogEnabled` in
`packages/workshop-backend/src/feature-flags.ts`).

The Cloudflare deployment continues to use the existing Worker configs and release pipeline.
Docker is an opt-in local alternative; these commands do not update an existing Cloudflare
deployment or share its storage.
