# Production deployment

Nous Reader ships one application artifact: static frontend, Bun backend, migration job, and optional operational tools. It supports two validated Supabase profiles without product forks:

- `managed`: connect to one remote Supabase project; Compose starts only Nous Reader.
- `self-hosted`: start the separate official Supabase Docker bundle pinned by `deploy/SUPABASE_VERSION`, then start the same Nous Reader images.

The wrappers are thin Compose frontends. They do not install an application runtime, manage arbitrary host processes, or reimplement Supabase.

## Host preflight

The only application prerequisite is Docker Engine/Desktop with Docker Compose 2.24 or newer. The wrapper checks, in order:

1. supported 64-bit OS/architecture;
2. Docker command missing;
3. daemon stopped/unreachable versus daemon permission failure;
4. Compose v2 missing;
5. deployment directory and env availability;
6. profile, URL, port, credential, and Compose configuration.

Linux installation or account permission changes remain explicit operator actions. On Windows, an installed but stopped daemon makes the PowerShell wrapper run the official `docker desktop start --timeout 120`, verify `docker info`, and fail with a direct manual-start instruction if Docker Desktop still is not reachable. macOS operators start Docker Desktop through Docker's official distribution. The wrappers never install system software or elevate silently. Standalone Compose v1 is unsupported.

Compose binds frontend/backend to `127.0.0.1` by default. The configured host ports must be free when `up` runs. A collision fails normally; the scripts never search for or terminate unrelated listeners.

## Initial configuration

```bash
cp deploy/.env.production.example .env.production
```

Choose exactly one profile:

```dotenv
SUPABASE_DEPLOYMENT=managed
# or
SUPABASE_DEPLOYMENT=self-hosted
```

Set the three public URLs and external AI credentials. The browser receives only the public backend URL, public Supabase URL, and publishable/anon key. Database, service-role, JWT, and OpenRouter secrets remain server-side and are excluded from the image context.

Check key names without printing values:

```bash
sh deploy/nous.sh config
# Windows: deploy/nous.ps1 config
```

### In-app feedback delivery

This integration is optional: leave both GitHub settings empty to keep reports only in the private admin inbox. To enable it, set `GITHUB_FEEDBACK_REPOSITORY` to the destination in `owner/repository` form and keep `GITHUB_FEEDBACK_TOKEN` only in `.env.production`. Use a fine-grained token restricted to that repository with Issues read/write permission. Compose passes both values only to the backend; screenshots remain in the private database and are never published as public assets. The destination repository must contain the `source:user-feedback` and `triage:unreviewed` labels; Nous also applies the standard `bug` or `enhancement` label selected by the user. The backend mirrors every repository issue (excluding pull requests) on startup and then every five minutes. Admins can also trigger the same paginated synchronization from Reports; GitHub remains authoritative for issue title, body, labels, and open/closed state. Reports whose issue is absent from a complete mirror are marked as missing without discarding their private diagnostics; GitHub-only rows are removed only after two consecutive complete mirrors.

### Timestamped YouTube demonstrations

Timestamped practical segments are enabled automatically when `APIFY_TOKEN` is configured. Nous uses the official privacy-enhanced YouTube player with bounded `start`/`end` parameters. The player is mounted only after the learner presses Play.

Configure the Apify Actor `tubetext/youtube-transcript-fast` for YouTube discovery and timed captions:

```dotenv
APIFY_TOKEN=replace_with_apify_token
```

Keep the token only in `.env.production`; Compose passes it to the backend. Each research query starts one Actor run that returns up to six videos, captions and engagement metadata together, with AI transcription disabled. Lessons normally use one query; the existing fallback query still runs only when discovery succeeds with zero candidates. Course research can request several complementary queries.

The Free plan blocks new runs after its monthly allowance is spent. Those refusals fail the research with an explicit diagnostic and an unavailable state; they do not become an empty successful search. Check the account allowance and token when this happens. Provider configuration and inspection are described in [lesson generation](../.cubic/wiki/03-section-features/02-p-lesson-gen.md#youtube-research).

### Per-machine backup import capacity

Backup import limits are startup configuration, not account or installation limits. The defaults allow two simultaneous uploads on a small VPS, while one finalization at a time performs the memory-heavy JSON parse and database import. A redeploy applies changed values.

The browser reads the public transfer limits from `/api/projects/config`, splits serialized project data into UTF-8 `text/plain` chunks, unzips full-library backups locally, and sends projects one at a time. The server still validates byte counts, session ownership, chunk order, archive contents, and database writes. The 16 MB default chunk stays below common reverse-proxy request limits and limits the number of upload requests.

Tune these groups together in `.env.production`:

- Container budget: `NOUS_BACKEND_MEMORY_LIMIT`, `NOUS_BACKEND_CPU_LIMIT`, and `NOUS_BACKEND_TMPFS_SIZE`. Temporary storage must cover active chunk sets and one assembled copy; the supplied two-upload configuration uses a 1 GB tmpfs.
- Active work: `PROJECT_IMPORT_ACTIVE_UPLOADS_GLOBAL`, `PROJECT_IMPORT_ACTIVE_UPLOADS_PER_USER`, and `PROJECT_IMPORT_FINALIZATIONS_GLOBAL`.
- In-flight HTTP bodies: `PROJECT_IMPORT_REQUESTS_GLOBAL` and `PROJECT_IMPORT_REQUESTS_PER_USER`. These limit concurrent chunk requests, not active sessions.
- Transfer shape: `PROJECT_IMPORT_DIRECT_MAX_BYTES`, `PROJECT_IMPORT_MAX_CHUNK_BYTES`, `PROJECT_IMPORT_MAX_CHUNK_COUNT`, and `PROJECT_IMPORT_MAX_SERIALIZED_BYTES`.
- Lifecycle: `PROJECT_IMPORT_REQUEST_TIMEOUT_MS`, `PROJECT_IMPORT_RECEIVING_TTL_MS`, `PROJECT_IMPORT_COMPLETED_TTL_MS`, and `PROJECT_IMPORT_CLEANUP_INTERVAL_MS`.

The backend fails at startup when per-user limits exceed global limits, chunk capacity cannot cover the maximum serialized backup, finalization concurrency exceeds active uploads, or cleanup runs less often than the receiving-session TTL. The current in-memory admission/session registry assumes the validated single backend replica in `compose.yml`; multiple backend replicas require shared session coordination before scaling horizontally.

### Durable full-library export workspace

Full-library exports use the backend-owned `library-exports` named volume mounted at `/var/lib/nous/library-exports`. Project archives, completed checkpoints, and the final archive therefore survive a backend restart or container recreation and do not compete with the 1 GB `/tmp` filesystem used by backup imports. Compose `down` and normal redeployment preserve this volume; successful downloads and cancelled runs remove their own workspace after recording durable cleanup state. Do not use `down -v` during normal operations because that would remove resumable export files while their PostgreSQL run records remain.

The single backend process admits export preparations in FIFO order. The default capacity is one, including explicit retries and runs recovered at startup. Waiting runs remain `running` in the `preparing` phase, without retaining hydrated project sources in the admission queue. This capacity is configurable and provisional for the default 2 GiB backend; it is not a guarantee under every application load or a limit on request frequency or the number of waiting users.

| Variable | Default | Meaning |
| --- | --- | --- |
| `LIBRARY_EXPORT_EXECUTIONS_GLOBAL` | `1` | Simultaneous archive preparations per backend process |
| `LIBRARY_EXPORT_RETENTION_MS` | `86400000` | Retention after completion or failure, 24 hours |
| `LIBRARY_EXPORT_CLEANUP_INTERVAL_MS` | `900000` | Periodic cleanup interval, 15 minutes |

Set overrides in the deployment environment and recreate the backend to apply them. Empty settings use these defaults; invalid positive-integer settings fail startup. The cleanup interval must not exceed `2147483647` ms, the runtime timer limit; retention must produce a valid expiration date. Completed runs age from `completed_at`, failed runs from their failure transition's `updated_at`. Reading progress or issuing a download token does not extend retention. Cleanup runs at startup and periodically without overlapping passes. Expired terminal runs become `cancelled` with reason `LIBRARY_EXPORT_RETENTION_EXPIRED`, revoke their token, and release their workspace. Cleanup errors remain pending in PostgreSQL for another pass. A new export request replaces an expired run with a fresh library snapshot; a nonexpired failed run retains the existing identity-checked retry behavior.

Running and queued preparations are excluded from expiry. A download admitted before expiry can finish, including overlapping responses for the same archive. Files remain until the last reader releases them, on success, error, or disconnection. New tokens and downloads are refused after expiry. Admission and active-reader coordination are process-local; do not add replicas sharing this export volume without shared coordination. Source objects are never removed by export cleanup.

The authoritative defaults are in [libraryExportConfig.ts](../apps/backend/src/projects/library/libraryExportConfig.ts). Every issued one-use ticket is persisted separately. After a successful download, issued tickets remain valid until the archive's original retention deadline, but no new tickets are issued. Files remain while valid unclaimed tickets or active readers exist; abandoned tickets expire at the same deadline without extending retention. Apply migrations before starting the backend; do not run mixed backend versions against the shared export volume.

Shutdown stops accepting new HTTP connections first, aborts export work at asynchronous boundaries, and interrupts local archive streams without waiting for an entire remote read or cleanup pass. Already persisted project checkpoints and pending cleanup records remain recoverable after restart. The browser confirms only that it submitted the native download request: it cannot observe the cross-origin file response or confirm that a file reached the user's download directory.

Migration `20260904033000_add_library_export_project_revisions.sql` adds a non-null UUID with a volatile default to `projects`, requiring a table rewrite and an exclusive lock. The deployment command applies migrations before recreating the backend, so assess the table size and arrange an appropriate maintenance window before applying this migration to a populated installation. No lock duration has been measured for production; the isolated verification does not establish one.

Project-source creation uses the authenticated `/api/projects` write path, whose JSON body limit is 300 MB so a 128 MB ZIP plus transport encoding and project metadata fits. The public reverse proxy in front of `NOUS_BACKEND_PUBLIC_URL` must allow at least the same request size and a timeout suitable for the Storage upload and archive indexing pass. The archive's expanded-content limits are separate from the request limit. See [Project Files and Storage](../.cubic/wiki/04-section-data/02-p-asset-management.md#identity-includes-the-source-context) for details about uploaded files and archive indexing.

### Managed profile

Fill `SUPABASE_URL`, `NOUS_SUPABASE_PUBLIC_URL`, `DATABASE_URL`, publishable/anon key, and service-role/secret key from one managed project. `config` rejects mismatched Supabase API origins and requires either the legacy JWT secret or a JWKS URL. It never rewrites remote credentials or generates managed-project secrets.

Use a direct or session-pooler Postgres connection suitable for migrations. A remote production database is not a place to run destructive contract tests; use a protected staging project.

### Self-hosted profile

Set `SUPABASE_DEPLOYMENT=self-hosted`, public app/backend/Supabase URLs, and external provider credentials, then run `setup`. The wrapper:

1. performs a sparse Git fetch of only the official `supabase/supabase` `docker/` directory at the exact commit in `deploy/SUPABASE_VERSION` and verifies `FETCH_HEAD`;
2. places that upstream distribution in ignored `deploy/supabase-project/` and records the pin;
3. copies the upstream env template;
4. invokes upstream `utils/generate-keys.sh --update-env` and `utils/add-new-auth-keys.sh --update-env` inside a Node/OpenSSL container;
5. suppresses key output and copies only the required generated values into the untracked Nous env;
6. configures upstream public Auth/Site URLs and starts the official Compose project as `nous-reader-supabase`;
7. waits for its gateway/database healthchecks before migrating or starting Nous Reader.

The repository does not copy or fork the Supabase Compose file. A second setup reuses the recorded pin and existing secrets. If the pin changes while a bundle exists, setup stops and requires the explicit upgrade procedure below.

Self-hosting makes the operator responsible for TLS, WebSockets, patches, monitoring, SMTP, backups, and disaster recovery. Follow Supabase's [Docker guide](https://supabase.com/docs/guides/self-hosting/docker), [self-hosting responsibilities](https://supabase.com/docs/guides/self-hosting), and [reverse-proxy requirements](https://supabase.com/docs/guides/self-hosting/self-hosted-proxy-https). The Supabase CLI local stack remains development-only.

## Setup and normal operations

Linux/macOS:

```bash
sh deploy/nous.sh setup
sh deploy/nous.sh status
sh deploy/nous.sh logs backend
sh deploy/nous.sh smoke
sh deploy/nous.sh redeploy
sh deploy/nous.sh down
```

Windows PowerShell exposes the same commands through `deploy/nous.ps1`.

- `setup` validates/generates configuration, starts the selected infrastructure, builds with frozen `bun.lock`, applies migrations, waits for health, and runs smoke checks.
- `status` prints frontend/backend state and, for self-hosted, the official Supabase service health table. It preserves Compose's `starting`, `healthy`, `unhealthy`, and exit states.
- `smoke` verifies frontend, backend, Supabase Auth gateway, database readiness, and `select 1` without exposing credentials.
- `redeploy` validates configuration, builds the candidate, and applies database migrations while the current frontend and backend stay in service. It starts a one-shot candidate backend without publishing ports and checks its local `/health`. The probe rolls back workflow registry activation and skips background workers and recovery jobs. Only a successful probe lets Compose replace the live services. The new release then starts normally and runs the smoke checks.
- `down` stops only Nous Reader. It deliberately does not stop or delete the separate self-hosted database project and never uses `down -v`.

Before running `supabase db push`, the Compose migration job reconciles the two published versions of the research reasoning effort migration. If the database has August version `20260808194000` and lacks July version `20260728120000`, the job records July as applied and logs both versions. The files contain identical SQL, so the repair only updates migration history. A fresh database applies both files normally. A database that already has July needs no repair. The standard push still rejects other out-of-order migrations.

Frontend/backend health endpoints are `/health`. The official self-hosted gateway and database retain their upstream healthchecks. Reverse proxies point to stable host binds (defaults 8080 and 3301); Postgres, Studio, and administrative services must not be published to the internet.

The normal deployment command bakes the checkout's full commit SHA into the backend image. Git-visible changes to tracked files, backend sources, patches, or the Dockerfile-specific ignore file suppress the SHA. An untracked SQL migration also suppresses it, even when Git ignores the file. Untracked operator files elsewhere can stay in the checkout. Builds from source archives still run and report that the SHA is unavailable. The public `GET /health` reports the backend commit when available, and the frontend's local `HEAD /health` checks readiness. See [Previous production upgrade](TESTING.md#previous-production-upgrade) for how CI uses the reported commit.

After deployment, compare the public `GET /health` commit with the deployment job's `deployed-sha`. If public health omits the commit, check the direct backend response and the running backend's `NOUS_RELEASE_COMMIT`. If the variable is empty, look for `Release commit unavailable` in the deploy log and check the checkout's Git state. If the backend reports a commit, check that the frontend can reach `NOUS_BACKEND_HEALTH_URL`.

### Diagnose lesson playback stalls

From the deployed database, Hermes can read the newest stall for an owner and project together with the preceding or late-arriving preparation decisions and worker attempts. Substitute the owner UUID and project ID into `$1` and `$2`.

```sql
with stall as (
  select *
  from public.lesson_playback_stalls
  where user_id = $1 and project_id = $2
  order by received_at desc
  limit 1
), matching_decisions as (
  select d.*
  from stall s
  join public.lesson_playback_decisions d
    on (d.user_id, d.project_id, d.section_id, d.incarnation_id, d.lesson_key, d.block_id,
        d.session_id, d.epoch, d.block_index)
     = (s.user_id, s.project_id, s.section_id, s.incarnation_id, s.lesson_key, s.block_id,
        s.session_id, s.epoch, s.block_index)
)
select s.boundary_at_ms, s.block_index, s.client_stage, s.ready_ahead_seconds, d.received_at as decision_received_at,
       d.lead_time_ms, d.horizon_seconds, d.concurrency, d.queue_wait_ms,
       r.id as run_id, n.node_definition_id as step, a.attempt_number, a.status,
       extract(epoch from (a.started_at - a.eligible_at)) * 1000 as claim_wait_ms,
       extract(epoch from (a.finished_at - a.started_at)) * 1000 as execution_ms,
       r.playback_cancellation_cause,
       case when a.status in ('cancelled', 'lost')
                  and r.playback_cancellation_requested_at between a.started_at and a.finished_at
            then extract(epoch from (r.playback_cancellation_requested_at - a.started_at)) * 1000
       end as execution_before_cancellation_ms,
       a.playback_observation
from stall s
left join lateral (
  select run_id, received_at, lead_time_ms, horizon_seconds, concurrency, queue_wait_ms
  from matching_decisions
  union all
  select s.blocked_run_id, null, null, null, null, null
  where s.blocked_run_id is not null
    and not exists (select 1 from matching_decisions where run_id = s.blocked_run_id)
) d on true
left join public.workflow_runs r
  on r.id = d.run_id
 and r.user_id = s.user_id and r.project_id = s.project_id
 and r.workflow_id = 'prepare-lesson-playback-block'
 and r.input ->> 'incarnationId' = s.incarnation_id
 and r.input ->> 'sectionId' = s.section_id
 and r.input ->> 'lessonKey' = s.lesson_key
 and r.input ->> 'blockId' = s.block_id
left join public.workflow_node_runs n on n.run_id = r.id
left join public.workflow_node_attempts a
  on a.run_id = n.run_id and a.node_instance_id = n.node_instance_id
order by a.started_at, r.id, d.received_at;
```

For versions that prepare visuals in a separate run, bind the audio run ID as `$2` and the account ID as `$1`. The request binding also points to an existing visual run when the audio workflow joined one.

```sql
select request.run_id, node.node_definition_id as step, attempt.attempt_number, attempt.status,
       extract(epoch from (attempt.started_at - attempt.eligible_at)) * 1000 as claim_wait_ms,
       attempt.playback_observation
from public.workflow_run_requests request
join public.workflow_node_attempts attempt using (run_id)
join public.workflow_node_runs node using (run_id, node_instance_id)
where request.user_id = $1
  and request.workflow_id = 'prepare-lesson-playback-block'
  and request.request_key = 'lesson-playback-visuals:' || $2::text
order by attempt.started_at;
```

Filter attempts for a resolved model target with `playback_observation is not null and playback_observation -> 'targets' @> $1::jsonb`, binding an object containing one slot and its recorded target key. The recording begins with this release. Earlier attempts have null eligibility or timing details. See the [playback observability contract](../.cubic/wiki/03-section-features/04-p-multimedia.md#-observability) for how to interpret cached work, parallel stages and unknown costs.

### Resume automatic deployment after a rejected release

Keep the five-minute cron job paused while investigating a failure. The Linux job in `deploy/host/nous-deploy-pull.sh` takes the existing deployment lock, fast-forwards `main`, and calls `sh deploy/nous.sh redeploy`. It retains the last successful SHA in `deployed-sha`.

- Exit code `65` means the release was rejected before cutover because of a workflow definition conflict, a workflow registry conflict, or an applied migration missing from the release. The job immediately writes that SHA to `failed-sha`. Other candidate check failures use the ordinary retry policy.
- Other `redeploy` failures count toward three attempts per SHA in `redeploy-attempts`. The job logs the count, retries on later cron runs, and writes `failed-sha` after the third failure. Failures before `redeploy`, such as fetching `main`, are retried on the next run.
- A SHA in `failed-sha` is skipped until `main` changes. A new SHA starts with a fresh count. After a cutover or smoke error, use `status` and the job log to check which services are live.

1. Confirm the candidate contains the compatibility fix and the unit and PostgreSQL release checks pass on that exact revision. Check that every applied migration is present in the deployment inputs. The database in [incident #668](https://github.com/immagiov4/Nous/issues/668) already had `20260728120000_add_research_reasoning_effort.sql` applied. The live installation kept a local copy of that bridge file because the repository did not track it. Keep the exact file available in the migration inputs. If the incoming release tracks it, compare both copies and archive the matching local file outside the checkout before fast-forwarding. A history mismatch stops `redeploy` before candidate startup.
2. From the corrected checkout, install the versioned script at the existing cron executable path with `install -m 0755 deploy/host/nous-deploy-pull.sh "$DEPLOY_SCRIPT"`. Set `DEPLOY_SCRIPT` to that absolute path. Keep the existing state directory and its `deployed-sha`.
3. With cron still paused, run `REPO="$CHECKOUT" STATE_DIR="$DEPLOY_STATE" "$DEPLOY_SCRIPT"` as the cron account. Set `CHECKOUT` and `DEPLOY_STATE` to the deployment checkout and existing state directory. Set `DEPLOY_PATH` if Git or Docker needs a different search path. Require the candidate health message, a completed cutover and passing smoke checks. If migration or candidate startup fails, the current containers stay in service. Check the migration error or the workflow conflict event for its workflow ID, definition hash and supported-definition count.
4. Check that `sh deploy/nous.sh status` reports the new services healthy and that `/health` returns HTTP 200 at both public URLs through the reverse proxy. Then re-enable the cron line with the same checkout, state directory and executable. Substitute the actual paths and retain the job's existing log destination:

   ```cron
   */5 * * * * REPO=/path/to/checkout STATE_DIR=/path/to/state /path/to/nous-deploy-pull >> /path/to/deploy.log 2>&1
   ```

   Check the next invocation in the job log.

Migrations already applied before a rejected probe stay applied. Release migrations must be compatible with both the running release and the candidate, including the window when the old release is still serving. Use an additive migration first and defer incompatible schema changes until the old code is retired, or schedule a separate maintenance procedure. The candidate probe does not repair migration history or roll back schema changes.

### Regenerate course covers

An authenticated user can regenerate all covers for courses they own through the public backend origin configured as `NOUS_BACKEND_PUBLIC_URL`:

```bash
curl -fsS \
  -H "Authorization: Bearer $NOUS_ACCESS_TOKEN" \
  -H "Accept: application/json" \
  https://api.reader.example.com/api/projects/covers/regenerate
```

Replace the host with the deployed `NOUS_BACKEND_PUBLIC_URL` and supply a current Supabase access token. The frontend origin does not proxy `/api`; production returns HTTP 404 for `/api` paths sent to `NOUS_PUBLIC_URL`. In local development the direct backend URL is `http://127.0.0.1:3301/api/projects/covers/regenerate`. The route returns `Cache-Control: no-store`, never accesses another user's courses, and returns the job immediately with HTTP 202 while it is running.

Poll the status-only route; unlike the start route, it never creates a new job:

```bash
curl -fsS \
  -H "Authorization: Bearer $NOUS_ACCESS_TOKEN" \
  -H "Accept: application/json" \
  https://api.reader.example.com/api/projects/covers/regenerate/status
```

The backend runs at most four cover operations globally and schedules users fairly. Simultaneous start calls for one user share the running job, and a completed job is reused for 15 minutes. Results are `regenerated`, `skipped`, or `failed`; every non-success leaves the previous cover untouched. A response looks like:

```json
{
  "success": true,
  "job": {
    "id": "course-cover-p2-job-id",
    "promptVersion": 2,
    "status": "running",
    "startedAt": "2026-07-17T00:00:00.000Z",
    "updatedAt": "2026-07-17T00:00:00.000Z",
    "results": [],
    "summary": {
      "total": 4,
      "pending": 4,
      "regenerated": 0,
      "skipped": 0,
      "failed": 0
    }
  }
}
```

Job state and the 15-minute cooldown are in memory because the supported Compose deployment runs one backend replica. Restarting or redeploying the backend clears that state; already persisted covers are not removed. The admin configuration screen provides authenticated start and polling controls, so operators do not need to copy browser tokens into a command.

`LOCAL_AUTH_BYPASS=true` removes the bearer-token requirement only for the explicitly enabled local development profile; production and VPS deployments must always send the authenticated session token.

### Optional Codex app-server

An operator-controlled private instance can use one Codex CLI account for administrators and users explicitly assigned to Codex. Set `CODEX_APP_SERVER_ENABLED=true` before `setup` or `redeploy`. The backend image contains the pinned CLI and CA trust store; the wrapper adds a private persistent `CODEX_HOME` volume only when Codex is enabled. The app-server remains a child process over stdio and exposes no container port.

After the backend is healthy, start the official device-code flow:

```bash
sh deploy/nous.sh codex-login
# Windows: deploy/nous.ps1 codex-login
```

Complete the displayed verification flow, then use the authenticated admin provider panel to verify account and model status. Recreating or redeploying the backend preserves the Codex-owned credentials in the named volume. Nous never reads or returns `auth.json`; disabling `CODEX_APP_SERVER_ENABLED` removes the volume mount and prevents the app-server process from starting.

### Direct OpenAI image generation

Set `OPENAI_IMAGE_ENABLED=true` and supply `OPENAI_API_KEY` in the backend deployment environment. Select OpenAI and its model in the image node of an admin model profile. Direct requests use the server key and require a metered workflow attempt. The standalone `/api/images/generate` endpoint returns HTTP 422 with `OPENAI_IMAGE_REQUIRES_WORKFLOW` for direct OpenAI. With the switch off or the key missing, the backend rejects the request before contacting OpenAI. Inspect the workflow failure diagnostics for `OPENAI_IMAGE_DISABLED` or `OPENAI_IMAGE_MISSING_KEY`.

## Canonical Auth/RLS contract

Migrations in `supabase/migrations/` are the single schema path for both profiles. On a disposable self-hosted or staging environment with `SUPABASE_JWT_SECRET`, run:

```bash
sh deploy/nous.sh contract
```

This runs the existing canonical integration case in a tooling container. It creates isolated temporary users, authenticates through Supabase Auth, saves projects through the real backend/Postgres store, proves cross-user backend isolation, attempts a forbidden cross-tenant PostgREST insert, and cleans its records. The managed production project is never selected automatically; point a separate env file at staging with `NOUS_ENV_FILE`.

CI always runs the unit/route suite. The Auth/RLS contract runs against local/self-hosted Supabase when available and can use a protected managed staging environment without changing test code.

## Admin bootstrap

Set `ADMIN_EMAIL` and `ADMIN_PASSWORD` only in the untracked deployment env, then run:

```bash
sh deploy/nous.sh admin
```

The command creates or promotes that Supabase user through the Admin API and preserves existing app metadata. Migrations contain no account credentials.

## Auth email with Resend

The admin email action checks Supabase Auth before sending: a new address receives an invitation, an existing account that still requires setup receives a recovery link, and a completed account receives a passwordless sign-in link that does not reset its password. The login screen also uses Supabase Auth's native recovery endpoint. Nous does not call Resend directly and needs no Resend secret in `.env.production`: SMTP credentials belong to the managed Supabase project or the ignored self-hosted Supabase env.

New invited users are created through the Admin API with the server-owned app metadata marker `password_setup_required=true` before Nous requests their setup email. If email delivery fails, Nous deletes that new account. The marker is present in the callback JWT and the backend rejects every normal protected route while it remains set. Only `PUT /api/auth/password-setup` accepts that pending session; it sets the password and removes the marker in one Supabase Admin update, after which the browser immediately performs a password grant with the chosen credentials before opening the application. This explicit grant is required because the Admin password update invalidates the original callback refresh token. A later recovery or Magic Link cannot bypass this gate. Recovery for an already completed account stays on Supabase's user-scoped password endpoint.

Setup and recovery callbacks return with `type=magiclink` or `type=recovery`, and all email links return to the application root. The server-owned marker, not the callback type, decides whether password setup is required. Public signup stays disabled. Public Magic Link requests use `create_user: false`. Expected account-absence responses keep the same account-neutral confirmation; rate limits, provider failures, and network failures show a stable retryable error. Provider status and safe error codes may be logged, but raw provider messages are never rendered.

During password completion, a final `401` clears the local session and returns to login with the expired-link message. Only provider code `weak_password` produces weak-password guidance; other `422` responses, provider `5xx`, and network failures keep the gate open and allow retry.

Use a dedicated sending subdomain and sender:

```text
domain: auth.<domain>
sender: Nous <no-reply@auth.<domain>>
```

The sender does not need to be a mailbox. In Resend, add `auth.<domain>`, then copy its SPF and DKIM records exactly into the authoritative DNS zone. Add a DMARC record for the sending subdomain, starting with a monitoring policy before tightening it. Keep every mail record DNS-only in Cloudflare. Disable Resend click tracking for this domain because rewriting a one-time sign-in URL can invalidate or pre-consume it; open tracking is unnecessary for authentication mail too.

Create a Resend API key dedicated to this deployment. Resend's SMTP settings are:

```text
host: smtp.resend.com
port: 465 (implicit TLS) or 587 (STARTTLS)
username: resend
password: <dedicated Resend API key>
```

See the official [Supabase custom SMTP guide](https://supabase.com/docs/guides/auth/auth-smtp), [Resend SMTP settings](https://resend.com/docs/send-with-smtp), and [Resend domain verification](https://resend.com/docs/dashboard/domains/introduction).

### Supabase CLI local stack

The checked-in `supabase/config.toml` sends local Auth email through Resend on port 587 with sender `Nous <no-reply@auth.giovbox.com>`. Put the dedicated Resend API key in ignored `.env.local`:

```dotenv
SUPABASE_AUTH_SMTP_PASS=<dedicated Resend API key>
```

`bunx` loads `.env.local` through Bun and passes the value to the CLI; `config.toml` only contains `env(SUPABASE_AUTH_SMTP_PASS)`. Restart the local stack after changing SMTP configuration or the key:

```bash
bunx supabase stop
bunx supabase start
```

This replaces Mailpit delivery for Auth messages in the local stack. To include the real SMTP case in the local integration suite, opt in with an inbox you control:

```dotenv
SUPABASE_MAGIC_LINK_TEST_EMAIL=<real test inbox>
```

Then run `bun run test:supabase-local` and verify the message in that inbox and in Resend logs. When the recipient variable is absent, the external-email case is skipped so routine tests never send mail. The Supabase CLI requires a stop/start, not only an application restart, to apply changes to `[auth.email.smtp]`.

### Managed Supabase

In the project's Auth settings:

1. enable custom SMTP and enter the Resend values above;
2. set the sender name to `Nous` and sender email to `no-reply@auth.<domain>`;
3. set Site URL to the exact production `NOUS_PUBLIC_URL` and allow only the controlled preview or staging redirects that are actually used;
4. keep the initial Auth email rate limit at 30 messages per hour unless measured use requires a deliberate change.

Admin invitation and access emails use the Auth Site URL, while browser-requested Magic Link and password recovery explicitly return to its root. Do not use a localhost Site URL in production, and keep that root in the redirect allow list.

The repository owns the email templates under `supabase/templates/`. Check and apply them to a managed project without storing the management token:

```bash
SUPABASE_ACCESS_TOKEN=<personal management token> \
SUPABASE_PROJECT_REF=<project ref> \
  bun run supabase:templates:diff

SUPABASE_ACCESS_TOKEN=<personal management token> \
SUPABASE_PROJECT_REF=<project ref> \
  bun run supabase:templates:sync
```

The invitation, sign-in, and recovery templates use the public Nous PNG icon at `https://nous.giovbox.com/icons/nous-app-icon-192.png`. Keep that URL publicly readable or replace it in all three templates before syncing.

### Self-hosted Supabase on the VPS

Run `setup` once so the pinned official bundle creates the ignored `deploy/supabase-project/.env`. Put the Resend credentials only in that file:

```dotenv
SMTP_ADMIN_EMAIL=no-reply@auth.<domain>
SMTP_HOST=smtp.resend.com
SMTP_PORT=465
SMTP_USER=resend
SMTP_PASS=<dedicated Resend API key>
SMTP_SENDER_NAME=Nous
```

The self-hosted Compose override starts an internal, read-only `email-templates` service from the repository's `supabase/templates/` directory. Supabase Auth waits for that service to become healthy and uses it for the confirmation, invitation, Magic Link, and recovery HTML and subjects. Template reloading is enabled, so a deployed template-file update is used by the next email without exposing the files publicly.

`setup` derives `SITE_URL` and `ADDITIONAL_REDIRECT_URLS` from `NOUS_PUBLIC_URL` and writes `DISABLE_SIGNUP=true` into the official Supabase env. Re-run `setup` after upgrading an older deployment, then recreate Auth after changing Auth or SMTP values:

```bash
docker compose --project-name nous-reader-supabase \
  --env-file deploy/supabase-project/.env \
  -f deploy/supabase-project/docker-compose.yml \
  -f deploy/supabase.override.yml \
  up -d --force-recreate auth
```

When adopting branded templates on an existing VPS, include their internal server in the recreate:

```bash
docker compose --project-name nous-reader-supabase \
  --env-file deploy/supabase-project/.env \
  -f deploy/supabase-project/docker-compose.yml \
  -f deploy/supabase.override.yml \
  up -d --force-recreate email-templates auth
```

Supabase Auth retains its own per-recipient email cooldown. The admin UI disables duplicate sends while an invitation or access email is pending. Do not add a second SMTP client or copy `SMTP_PASS` into the Nous application env.

### Delivery and sign-in proof

Use a real test address on a disposable user, not a Resend synthetic bounce address:

1. sign in as an admin and enter a new disposable address in `Invita o invia accesso`;
2. confirm that the UI names the destination and Resend records `Delivered` rather than only `Sent`;
3. inspect the received headers for SPF, DKIM, and DMARC pass results;
4. open the invitation in a private browser session and confirm Nous requires matching password fields before it renders the application;
5. open the same link again and confirm the one-time token is rejected;
6. send the same address again and confirm it now receives an access-only email and opens Nous without changing that password;
7. sign out, use `Password dimenticata?`, and confirm the recovery link requires a new password;
8. submit an unknown address and confirm the UI remains generic and Auth creates no user;
9. check Supabase Auth logs and Nous backend logs if any request fails.

With `SUPABASE_MAGIC_LINK_TEST_EMAIL` configured, `bun run test:supabase-local` exercises the same admin endpoint against local Supabase and verifies that its configured SMTP server accepts the message. The external inbox, DNS authentication, redirect, and one-time-link checks above remain the delivery proof.

## Backup, restore, and proof

Create the paired custom-format PostgreSQL dump and private project Storage archive:

```bash
sh deploy/nous.sh backup
```

The command writes two adjacent files under ignored `deploy/backups/`:

- `nous-<UTC timestamp>.dump`
- `nous-<UTC timestamp>.project-sources.tar`

The dump excludes the Supabase-owned `storage` schema. The `nous-project-storage-v2` manifest identifies each object by bucket and path and records its SHA-256 and byte size. It covers the files referenced by `project_sources`, `project_source_files`, and file rows in `project_source_entries`, plus active `project_assets` and staged assets whose upload has a Storage record. A staged row can exist before its upload. Downloads are streamed to temporary files and checked before packing. The command then extracts the archive and verifies it again, including its link to the dump SHA-256, before publishing the two files. Pause application writes during backup so the dump and Storage manifest describe the same state.

For the required restore proof, use a disposable database or protected staging project. Before running restore on a target with a running application, stop every Nous backend connected to the target database or Storage. For Compose deployments, run `docker compose stop backend` with that deployment's project name, env file, and Compose files. Keep PostgreSQL and Supabase Storage available. Leave the backend stopped until both phases succeed so its cleanup worker cannot delete staged asset rows while restore is uploading their objects.

```bash
cp .env.production .env.restore-proof
# point DATABASE_URL, SUPABASE_URL, and SUPABASE_SERVICE_ROLE_KEY at the same
# disposable target with the private project-sources and project-assets buckets
CONFIRM_RESTORE=nous-reader NOUS_ENV_FILE=.env.restore-proof \
  sh deploy/nous.sh restore \
    deploy/backups/<backup>.dump \
    deploy/backups/<backup>.project-sources.tar
# Start the target backend after restore succeeds, then run these checks.
NOUS_ENV_FILE=.env.restore-proof sh deploy/nous.sh smoke
NOUS_ENV_FILE=.env.restore-proof sh deploy/nous.sh contract
```

PowerShell uses the same paired artifact and confirmation contract:

```powershell
$env:CONFIRM_RESTORE = 'nous-reader'
$env:NOUS_ENV_FILE = '.env.restore-proof'
deploy/nous.ps1 restore `
  deploy/backups/<backup>.dump `
  deploy/backups/<backup>.project-sources.tar
```

Restore parses the dump and verifies the archive before changing the database. After restoring PostgreSQL in one transaction, it checks that the manifest covers all source and active asset references and that every archived staged asset matches a restored row. Existing and newly uploaded objects must match the recorded size and streamed SHA-256. Asset uploads preserve the database media type so the reader can load restored images and audio. Uploads disable overwrites. A mismatch, missing payload, extra payload, failed upload, or failed read-back stops the restore.

Both manifest versions use the same archive suffix. Verification and restore report partial coverage for `nous-project-sources-v1` because those archives recover course sources only. Backup, verification, and restore print the manifest format, object counts and bytes per covered bucket, and the total byte count. Transfer and digest errors identify the affected bucket and path.

If the object phase fails after the database transaction succeeds, treat the target as an incomplete restore: keep it unavailable, correct the Storage/configuration fault, and rerun the same restore pair. The idempotent object rules safely accept bytes already restored by the first attempt.

Record the UTC date, source deployment, both file checksums, target database and Supabase identifiers, restore exit status, `smoke`, and `contract` results in the operator's incident/backup log. Store both backup files together off-host. Run the restore proof against a disposable database and its private buckets.

Repository mechanism proof on 2026-07-11: a Postgres 17 custom-format dump was parsed, restored into a separate disposable Postgres 17 instance, and its sentinel row was selected. This verifies the documented archive/restore mechanism, not any operator's current production data.

Application rollback checks out the previous release and runs `redeploy`. Database migrations are forward-only; restoring a verified backup is a separate incident operation, never an automatic application rollback.

The v18 workflow set ships array, heap, and geometry studios together and can resume v17 runs. The v19 workflow set adds Space 3D. The v20 workflow set adds Commons image annotations. The v21 workflow set adds narration-synced studio holds. The v22 workflow set adds music and retains all four studio workflow contracts. After a workflow set starts accepting work, use a compatible release for recovery while those runs are active.

### Lesson scene studios

`LESSON_STUDIOS_ENABLED` is a comma-separated list of server-side studio names. It defaults to `images,graph,diagram`. Numbered studio selection requires narration, a declared lesson language, and a workflow catalog that supports the studio. The name `image-annotate` is also accepted. Other choices are `array-algorithm`, `heap`, `function-plot`, `plane`, `trajectories`, `space-3d`, `music`, and `graph-bank`. To enable music and image annotation, set `LESSON_STUDIOS_ENABLED=images,music`. An empty value selects the ordinary scene catalog for every lesson. Whitespace around entries is ignored. Names outside this list are ignored.

Workflow set v25 supports experimental Kruskal and topological sort traces. Add `graph-bank` alongside `graph` to try a trace before image annotation. The bank selects a trace only when it can validate the complete graph stated in the lesson. Otherwise the configured scene selection runs with its usual inputs.

`diagram` evaluates shaped passages for a whiteboard drawing on workflow versions that can store it. A suitable specialist such as plane, function plotting, formula spotlight, graph, array, heap, 3D or music has precedence regardless of the enabled list. An unavailable specialist leaves the usual scene fallback. For photographs, real objects, anatomy, maps and artwork, the generator tries Commons image annotation first. A whiteboard is eligible if an image cannot pass validation. Lists and comparisons keep the catalog. The generator lays out the model's compact entities and relations, anchors them to the narration and checks every reader size. Shortened and translated labels are allowed. Quantities, addresses and identifiers must match the source. A separate semantic check verifies the concrete facts and relationship direction. The scene slot generates the draft and can repair one rejected proposal using its specific failure. The selection slot checks specialist claims and source truth. The decision log records the route, rejection stage and crossing count without the source excerpt.

If `LESSON_STUDIOS_ENABLED` is absent and `LESSON_STUDIO_SELECTION_ENABLED` is set, the legacy value applies. `true` enables the existing studios and `false` disables selection. `graph-bank` requires an explicit list. An explicit list takes precedence, including the empty list. To use the default, remove both settings and recreate the backend service. Set `LESSON_STUDIOS_ENABLED=images,graph` to disable the whiteboard while retaining image and graph selection.

## Project-source schema preflight

Deployments apply the versioned Supabase migrations directly. Startup expects source references and file storage to match the current schema.

Before deployment against an existing database, run the following read-only preflight with the service role. Stop if `project_sources` differs from the expected schema, a staging table exists, or embedded source bytes remain:

```sql
select column_name
from information_schema.columns
where table_schema = 'public'
  and table_name = 'project_sources'
  and column_name in ('data', 'source_kind')
order by column_name;

select table_name
from information_schema.tables
where table_schema = 'public'
  and table_name in ('project_sources_legacy', 'project_source_storage_stage');

select count(*) as embedded_source_snapshots
from public.project_snapshots
where coalesce(snapshot #>> '{source,file,data}', '') <> ''
   or coalesce(snapshot #>> '{source,aggregatedText}', '') <> ''
   or exists (
     select 1
     from jsonb_array_elements(
       case
         when jsonb_typeof(snapshot #> '{source,sources}') = 'array'
           then snapshot #> '{source,sources}'
         else '[]'::jsonb
       end
     ) descriptor
     where coalesce(descriptor #>> '{file,data}', '') <> ''
   );
```

The expected result is exactly the `source_kind` column, no legacy tables, and `embedded_source_snapshots = 0`. A returned `data` column or a missing `source_kind` column means the database still has an unsupported pre-cutover schema. Validate a fresh import and reload with `bun run test:supabase-local` against an isolated local database before deployment. If preflight or fresh-import validation fails before deployment, keep the current release running, correct the data or validation problem, and rerun the checks. Reserve application rollback and the paired verified database/Storage backup recovery procedure above for incidents where a deployment or another live operation already changed production data. Correct unsupported schemas through reviewed versioned migrations and preserve current object-storage data during recovery.

## Pinned Supabase upgrade and secret rotation

1. Back up and complete a restore proof.
2. Review the upstream diff between the current and proposed commits, including Docker env and migration notes.
3. Stop only the self-hosted Supabase project during the maintenance window.
4. Move the current ignored `deploy/supabase-project/` aside without deleting its env or volumes.
5. Update `deploy/SUPABASE_VERSION`, run setup to fetch the new bundle, and migrate the preserved non-default env values deliberately.
6. Start, wait for health, then run `smoke` and `contract` before removing the old bundle directory.

Rotating a credential means changing it at Supabase/provider source, updating the untracked env, and redeploying. Setup never regenerates self-hosted keys during a normal redeploy.
