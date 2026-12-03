# Local test targets: gate and shared

There are two named local test targets. The scripts below take the target name explicitly. Real host names, addresses and credentials live only in git-ignored env files (`.env.*`). This repository is public, so they never appear in committed files.

| | **gate** | **shared** |
|---|---|---|
| Purpose | The fast release gate on the gate machine ([testing](testing.md)) | Shared team testing against the separate test host on the LAN |
| Env files | `.env.local`, `.env.scenarios`, `.env.clean` | `.env.shared` (template: `.env.shared.example`) |
| Postgres | Loopback container `127.0.0.1:5433` | Shared test host (must not be a loopback host) |
| Object storage | Loopback MinIO `http://127.0.0.1:9000` | Shared test host's MinIO; bucket name must end in `-local` |
| Used by | `scripts/release/run-local-gate.sh`, `scripts/release/run-integration.sh`, `npm run test:unit` | `scripts/dev/start-test-backend.sh shared` |

## gate

The release gate always uses the loopback Postgres container and loopback MinIO. `run-local-gate.sh` and `run-integration.sh` refuse any env file or environment variable that names a non-loopback database host or S3 endpoint. Both print `target: gate (loopback 127.0.0.1:<port>)` first. The gate never reads `.env.shared`.

## shared

Copy `.env.shared.example` to `.env.shared` and fill in the real values there. It uses the same keys as `.env.local`. `scripts/dev/test-target.js` refuses the file when any of these holds:

- `DB_DEV_HOST` is a loopback host. A misconfigured file must not silently use the gate database.
- Any database host contains `rds.amazonaws.com`.
- `DATABASE_NAME` is `ds2_prod`. A name starting with `ds2_prod` is also refused unless `SHARED_ALLOW_DB_NAMES` in the file lists it as a local copy name.
- `NODE_ENV` is `production`.
- `S3_BUCKET_NAME` does not end in `-local`, or `S3_ENDPOINT` is an AWS endpoint.

Values set in the shell beat the env file, so the checks apply to the effective value.

## Starting a backend

```
bash scripts/dev/start-test-backend.sh gate   [port]   # default port 8003
bash scripts/dev/start-test-backend.sh shared [port]
node scripts/dev/test-target.js shared                 # validate and print the banner only
```

The script validates the target and prints a one-line banner. The banner shows the target, the database host:port/name and the S3 endpoint and bucket. It never shows passwords. The script then runs `node -r dotenv/config src/server.js` with the target's env file. It forces `SEND_REAL_EMAIL=false`, `RUN_SCHEDULED_AUTOMATIONS=false`, `AWS_PROFILE=ds2-sandbox-no-aws`, `DISABLE_RATE_LIMIT=true` and `NODE_PORT_DEV=<port>` in the environment, so these beat the env file. It also clears any AWS credentials from the environment. It refuses to start when `DS2_ENV_FILE` points at `.env.prod`. It also refuses a port that is already listening, or one that a local tunnel publishes (see below).

## macOS: keep the shared backend attached

**Symptom.** A `shared` backend starts and its first database connection works. Every later connection to the LAN test host then fails with `connect EHOSTUNREACH <host>:<port>`.

**Cause.** The process was detached from the terminal or SSH session that launched it (`nohup`, `&` followed by `exit`, or a closed SSH session). macOS Local Network privacy re-evaluates the detached process and blocks its LAN connections. Loopback is not affected, so the `gate` target keeps working.

**Fix.** Run the shared backend in a session that stays open, such as a terminal window, or an SSH session with a TTY that you keep open. On macOS the script prints a reminder under the banner. When you close a no-TTY SSH session, the node process can keep running and hold its port. Stop it explicitly: find it with `lsof -nP -iTCP:<port> -sTCP:LISTEN` and end it with `kill <pid>`.

## Pick an unpublished port

A local tunnel or reverse proxy on the gate machine can publish a localhost port to the internet. A test backend started on that port becomes publicly reachable. On the gate machine, choose a port that no local tunnel or reverse proxy publishes. The script refuses a port that appears as `localhost:<port>` or `127.0.0.1:<port>` in `~/.cloudflared/*.yml`. `ALLOW_PUBLISHED_PORT=1` overrides this check, but only use it when you know the port is safe. The script cannot see other tunnels or proxies, so check those yourself.

The browser suite still uses `127.0.0.1:8003` on the laptop. Forward that port to the backend's port on the gate machine:

```
ssh -L 8003:127.0.0.1:<backend port> <gate machine>
```

## Browser suite (DS2_Frontend/e2e)

The browser suite always talks to loopback addresses: Postgres `127.0.0.1:5433`, MinIO `127.0.0.1:9000` and the backend `127.0.0.1:8003`. For the gate, these are the local containers and the local backend. For shared testing, the same laptop ports are SSH port forwards to the shared test host. They go through a LAN host that the shared test host allows. The suite's configuration therefore never contains the shared host's name or address. The forward definitions (SSH alias, jump host) stay in each person's own SSH config, never in a repository.
