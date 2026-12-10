# Durable pipeline jobs

Migration: `supabase/migrations/202612100001_pipeline_jobs.sql`.

This is the database foundation for Group 1's hosted pipeline. Applying it creates
empty tables and worker functions; it does not start jobs, enable schedules, or
change existing pipeline commands. No shared database deployment is performed by
adding the migration to the repository.

The [local worker integration](pipeline-worker.md) adds migration
`202612100002_pipeline_job_worker.sql` for token-fenced pipeline writes, atomic
item admission and shared provider budgets. The remaining-integration checklist
below describes the original foundation; consult the worker guide for the current
implementation and the cloud/API work still outstanding.

## Tables

### `pipeline_jobs`

One row per requested operation. A full request has one coordinator row and ten
slice children, using the existing frozen assignment version. Company jobs target
an existing company ID. Resolving a domain or admitting a new account before a
company job is created belongs to the future API/orchestration layer.

| Columns | Contract |
| --- | --- |
| `id`, `created_at`, `updated_at` | UUID identity and database timestamps |
| `requested_by` | Stable API principal identifier; not a raw API key |
| `idempotency_key` | Optional retry key, unique within `requested_by` |
| `kind` | `full`, `slice`, or `company` |
| `parent_job_id` | Optional full-job parent of a slice |
| `slice_number` | Slice 1–10; unique within a parent |
| `assignment_version` | Registered `pipeline_section_manifests.version` for full/slice jobs |
| `company_id` | Existing company for a company job |
| `status` | `queued`, `running`, `done`, `failed`, `cancelled` |
| `request` | Validated options, including requested top N; JSON object |
| `progress` | Stage and aggregate counts; JSON object |
| `max_companies` | Positive maximum companies/issuers attempted |
| `max_treg_usd`, `max_ai_usd` | Nonnegative USD caps; default zero |
| `max_runtime_seconds` | Positive active-runtime budget across attempts |
| `runtime_seconds` | Accumulated active lease time, excluding time waiting in the queue |
| `started_at`, `finished_at` | First start and latest terminal outcome |
| `attempt_count`, `available_at` | Number of claims and next eligible execution time |
| `claim_token`, `lease_expires_at`, `heartbeat_at` | Current worker ownership |
| `cancel_requested_at` | Cooperative stop request |
| `stop_reason`, `last_error` | Machine-readable reason and sanitized diagnostic |
| `result_summary` | Frozen final counts and job-specific top-company results |
| `callback_url` | Optional HTTPS notification destination |

Scope, request options, limits, principal, retry key, and callback destination are
immutable. Changing them requires a new job. Existing company/manifest references
cannot be deleted while job history uses them.

Terminal states require `finished_at` and `stop_reason`. `done` permits
`completed`, `max_companies`, `max_treg_spend`, `max_ai_spend`, or `max_runtime`;
`failed` requires `error`; `cancelled` requires `cancelled`. A limit stop is a clean
stop with potentially incomplete scope: clients must read the reason, not assume
`done` means the entire requested population was processed.

### `pipeline_job_items`

Primary key: `(job_id, item_key, stage)`. Use a stable key such as `cik:123` before
admission or `company:<uuid>` for existing accounts. Stages are `collect`,
`extract`, `identity`, `match`, `score`, and `enrich`.

Each checkpoint has an optional company link, status (`pending`, `done`, `failed`,
`skipped`), JSON checkpoint data, error, completion time, and update time.
The checkpoint function never rewrites a completed/skipped checkpoint. Retrying
completed work with different options requires a new job.

### `pipeline_job_spend`

One record per `(job_id, provider, operation_key)`, with UUID, provider (`treg` or
`ai`), status (`reserved`, `settled`, `released`), reserved and actual USD amounts,
provider reference, creation time, and settlement time. Money uses decimal values.

Sum settled `actual_usd` for actual spend. For budget availability, also subtract
all outstanding `reserved_usd`. Uncertain requests stay reserved after crashes;
do not release them merely because a worker lease expired. Reconcile against the
provider before retrying a potentially charged call. An operation key prevents
duplicate ledger entries; it does not itself make external provider calls idempotent.

### `pipeline_job_callbacks`

Durable notification outbox: UUID, job, execution attempt number, frozen HTTPS
destination/payload, delivery status, delivery attempt count, retry time, claim
token/expiry, error, creation time, and delivery time. Delivery statuses are
`pending`, `delivering`, `delivered`, and `failed`.

A terminal transition inserts an event in the same transaction as the job update.
The event contains job ID, status, reason, finish time, result summary, and error.
Uniqueness on `(job_id, attempt_number)` prevents duplicate events for that
execution attempt. Cancellation before the first claim uses attempt zero.
Resuming a failed/cancelled job preserves its earlier events. Callback delivery
is at least once; receivers should deduplicate using the outbox event ID.

`pipeline_runs.job_id` optionally links existing stage logs to a durable job.
Historical rows keep a null link.

## Worker functions

These functions run as the caller; only server-side `service_role` credentials
have access. Agent keys must go through the future API. RLS and explicit grants
deny public/anonymous/authenticated roles access to all four tables and worker RPCs.

| Function | Behavior |
| --- | --- |
| `claim_pipeline_job(job_id default null)` | Atomically claim one queued or expired executable job using `FOR UPDATE SKIP LOCKED`; returns a fresh token and five-minute lease, or SQL null when none is eligible |
| `heartbeat_pipeline_job(job_id, token, progress default null)` | Renew a current lease, account for runtime, optionally replace aggregate progress; returns cancellation intent too |
| `checkpoint_pipeline_job(job_id, token, item_key, stage, status, checkpoint default '{}', company_id default null, error default null)` | Save stage progress only with a current claim |
| `finish_pipeline_job(job_id, token, status, stop_reason, result default '{}', error default null)` | Account for runtime, finish, clear ownership, enqueue notification atomically |
| `cancel_pipeline_job(job_id)` | Cancel queued/expired work immediately; signal active workers; propagate intent to slice children; safe to repeat |
| `resume_pipeline_job(job_id)` | Requeue a failed/cancelled executable job; preserve completed items, reservations, runtime, and attempt count |

An expired token cannot renew, checkpoint, or finish. Recovery creates a new
token. Runtime after the last heartbeat is conservatively charged through the old
lease expiry when a worker crashes. Queue downtime after expiry is not charged.
Use frequent heartbeats (for example, every 30 seconds) and finish/checkpoint only
with the token returned by the claim.

Full jobs are coordinators and are never claimed by processing workers. A future
coordinator must create the parent plus all ten children in one transaction and
aggregate their terminal results. Cancelling a parent immediately marks it
cancelled and requests that active children stop; active children may finish their
current unit before acknowledging cancellation. Resuming a full request is an
orchestration operation, not supported by the executable-job resume function.

## Remaining integration

The tables store limits; this migration does not enforce provider budgets or run
the pipeline. The next worker/API changes must:

- Validate JSON options and return the existing job on an idempotency conflict
  only if its request matches. Do not put credentials into JSON, errors, or URLs.
- Register the frozen section manifest before creating full/slice requests.
- Enforce company/runtime caps and reserve spend atomically before provider calls,
  locking the full parent budget before a child budget so concurrent slices cannot
  collectively overspend. Child limits alone are not a shared budget.
- Link stage logs and atomically save domain results with their checkpoint under
  the current claim. The checkpoint function alone cannot fence separate legacy
  writes; existing stage code must be integrated before claiming crash safety.
- Check cancellation between work units, stop starting paid calls, and use request
  timeouts. Sweep crashed jobs with pending cancellation via `cancel_pipeline_job`.
- Aggregate parents only after relevant child/scoring/contact work completes.
- Claim and retry outbox deliveries independently, with leases and backoff; validate
  callback destinations against private/internal networks and redirects before
  sending. HTTPS syntax in the database is not destination authorization.

Service-role credentials are trusted and can write tables directly. Worker code
must use the token-checked functions; these grants do not protect against misuse
of the service-role key itself.

## Verification and rollout

`node --test tests/pipeline-jobs.test.mjs tests/migration-versions.test.mjs` replays
every migration in isolated embedded PostgreSQL (PGlite), then checks constraints,
roles, lease recovery, stale tokens, checkpoints, cancellation, resume, stage links,
and atomic callback creation. It makes no external calls and is included in
`npm test`. PGlite is a development-only dependency.

Before cloud use, apply the migration to an isolated local/staging Supabase,
exercise RPCs through PostgREST, and test independent worker processes contending
for the same queue. Embedded tests do not establish production deployment or
multi-process concurrency behavior.

`tests/integration/pipeline-jobs-db.test.mjs` exercises competing claims through
independent Supabase clients, token replacement and notification creation. It runs
in the existing CI integration workflow and locally with `npm run test:integration`
when a local Supabase database is configured. It refuses remote targets.

For a local Supabase instance, apply pending migrations with
`npx supabase migration up --local`. Review remote migration history and target
before a separate shared-database deployment. The additive migration requires no
backfill and existing pipeline commands continue without job IDs.

### Local Supabase validation — December 10, 2026

Applied `202612100001` to the existing local `Mando-CUBE` Supabase instance with
`npx supabase migration up --local`. The shared/cloud database was not changed.

Ran the job integration tests through PostgREST at `http://127.0.0.1:54321`, with
database tests required (no skipping), alongside the embedded migration tests and
migration-version check: **11 tests passed, zero failures or skips**.

Verified:

- Eight independent API clients competing for one job produce exactly one claim.
- An expired lease is reclaimed with a new token; the old worker cannot finish.
- Heartbeats update progress; completed checkpoints and reserved spending survive
  failure/resume; invalid terminal outcomes roll back.
- Active cancellation is cooperative; cancelling a full parent cancels its ten
  queued slice children; terminal outcomes create distinct callback records.
- PostgreSQL catalogs confirm RLS on all four tables, no anonymous read or
  authenticated insert grants, and execution grants on all six worker RPCs only
  for `service_role` among the three API roles checked.

The integration tests removed their temporary jobs, checkpoints, spend records,
callbacks and manifests. Targeted ESLint and `git diff --check` also passed.
This validates the database/API foundation, not the future cloud worker or
provider-budget enforcement.
