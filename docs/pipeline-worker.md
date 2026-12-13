# Local durable pipeline worker

The generic worker handles `company` and `slice` jobs using the existing collectors,
extraction, identity/website matching, scoring, and contact enrichment stages. Full
jobs remain coordinators for a later integration. GitHub Actions and Vercel are not
required for local execution.

## Start locally

Requires Node 24, dependencies, Docker and local Supabase. Apply migrations through
`202612100002_pipeline_job_worker.sql` with:

```bash
npx supabase start -x studio,realtime,storage-api,imgproxy,mailpit,edge-runtime,logflare,vector,supavisor
npx supabase migration up --local
```

Create an ignored `.env.jobs.local` containing `PIPELINE_SUPABASE_URL` (normally
`http://127.0.0.1:54321`) and `PIPELINE_SUPABASE_KEY` (local secret/service-role key
from `npx supabase status`). Do not copy remote credentials. The development job
controls reject remote databases by default, even if `PIPELINE_ALLOW_REMOTE` is
set. Explicit staging controls and hosted preflight are documented in
[staging setup](pipeline-staging.md).

Queue an existing company or a frozen SEC slice:

```bash
node --env-file=.env.jobs.local scripts/pipeline-job.mjs create company <company-id> --no-llm --no-treg
node --env-file=.env.jobs.local scripts/pipeline-job.mjs create slice 1 --max-companies 2 --max-runtime 300 --no-llm --no-treg
```

The output contains the queued job ID. Both commands collect live source data;
they are not previews. AI/treg caps default to zero, the company cap defaults to
one, and runtime defaults to 300 seconds. `--no-llm` and `--no-treg` explicitly
disable those providers. Without these flags the normal provider configuration is
used. Existing local Ollama support is preserved. Hosted extraction uses the
existing `PIPELINE_LLM`, provider key/model, and paid-provider opt-in settings.
Paid worker execution additionally requires explicit
`PIPELINE_LLM_INPUT_USD_PER_MTOK` and `PIPELINE_LLM_OUTPUT_USD_PER_MTOK` for the
selected model. Verify these against the provider's current prices. Job caps
cannot exceed configured `PIPELINE_LLM_BUDGET_USD`, the database AI policy, or
`TREG_BUDGET_USD`. The worker fails before paid work if this policy is exceeded.

Run the worker and inspect/control it from a second terminal:

```bash
node --env-file=.env.jobs.local scripts/pipeline-worker.mjs --job-id <job-id>
node --env-file=.env.jobs.local scripts/pipeline-job.mjs status <job-id>
node --env-file=.env.jobs.local scripts/pipeline-job.mjs cancel <job-id>
node --env-file=.env.jobs.local scripts/pipeline-job.mjs resume <job-id>
```

Without `--job-id`, the worker claims the next eligible executable job. It executes
one job and exits; this is not a permanent polling daemon. An idle worker prints
`{"status":"idle"}`. SIGINT/SIGTERM request a clean cancellation. To resume a
failed/cancelled job, requeue it with `resume` and start the worker again. A hard
crash leaves the job running until its five-minute lease expires; then another
worker invocation can claim it without an explicit resume.

`npm run pipeline:job -- ...` and `npm run pipeline:worker -- ...` are equivalent
convenience commands when `.env.pipeline.local` is configured for the intended
database. Prefer the explicit local file above when the normal pipeline config
points at a shared project.

## Execution and safety

- A worker uses the job's saved scope, validates request options, renews its lease
  every ten seconds, and processes accounts sequentially. A slice uses the pinned
  manifest version; it cannot silently repartition or use a different snapshot.
- Stage checkpoints are `collect`, `extract`, `identity`, `match`, `score`, and
  `enrich`. Collection discovers the account's Workday site; extraction first reads
  its site capture, collects its postings and then reads those postings. Identity
  executes the existing evidence-backed website/matching rules; `match` records
  the resolved account or a held-for-review outcome. This does not enable the
  separate experimental Ollama-only identity admission capability.
- Matching still reads all companies for duplicate detection. Account evidence,
  pending reviews/sites, scoring, and enrichment are restricted to the target.
  Explicit company jobs can refresh existing non-pipeline companies.
- The database counts started accounts before work begins. Counters survive
  restart, and slice children share a locked parent company/spend budget. Runtime
  accumulates across claims; provider and source requests have bounded timeouts.
- Each actual provider invocation reserves a cost ceiling in PostgreSQL before
  dispatch, including model retries. Actual charges settle afterward. Unknown
  responses retain the reservation and block further calls until reconciled;
  resume never assumes that a missing response means a free call.
- Job-scoped database writes carry job/token headers. Statement triggers validate
  current ownership, runtime and cancellation in the same transaction as each
  mutation. Expired workers cannot finish a late database write. Legacy callers
  without these headers keep their existing behavior.
- Stage-log completion and its checkpoint commit together. Preceding domain
  writes persist as they happen: if killed before the checkpoint, the stage replays
  existing upserts and guarded inserts. This is at-least-once stage execution,
  not one transaction spanning network research. Completed checkpoints are skipped.
- Job results include only accounts linked to that job's checkpoints. Terminal
  outcomes queue callback records; this worker does not deliver callbacks.

Paid-call ceilings depend on provider-reported usage, configured model prices and
the provider honoring its cost/output limit. Unknown or over-ceiling charges fail
closed and require reconciliation. A strict cap cannot undo an unexpected charge
already made by an external provider. Keep model pricing current before paid use.

## Tests

`npm test` runs the existing offline regressions and embedded PostgreSQL migration
tests. Configure local database credentials and require database tests:

```bash
PIPELINE_REQUIRE_DATABASE_TESTS=1 node --env-file=.env.jobs.local --test --test-concurrency=1 tests/integration/pipeline-jobs-db.test.mjs tests/integration/pipeline-worker-db.test.mjs
```

The worker tests use real local Supabase with recorded source responses and fake
AI/treg clients. They exercise actual stages, company isolation, a bounded slice,
shared-budget contention, cancellation, runtime/AI caps, and SIGKILL recovery in
a separate Node process. Tests expire the killed worker's lease directly instead
of waiting five minutes. Temporary job records are cleaned up; append-only raw
captures and their detached historical run logs remain as fictional test evidence.

Integration test files run sequentially because they share one database and some
fixtures count all rows or change enabled sites. Concurrent test-file cleanup can
otherwise change another test's snapshot. This does not serialize the competing
clients or child worker processes created inside an individual concurrency test.

## API and next integrations

The [pipeline job API](pipeline-jobs-api.md) exposes authenticated job creation,
status, cancellation and resume for CLI and agent clients. Next integrations
include automatic worker dispatch and recovery scheduling, full-parent
orchestration, callback delivery and the `mando` API wrapper. Production
execution and hosted model quality and cost still require live validation.

## Validation — December 10, 2026

- Applied the worker migration to local Supabase only.
- Offline regression suite: 773 passed, zero failures or skips.
- Full local integration suite: 24 passed, zero failures, one optional offline
  PostgreSQL test skipped. The local Supabase job/worker tests ran without skips.
- Final targeted worker suite: five passed, including a real SIGKILL/replacement
  process test and competing child-budget reservations.
- Typecheck, targeted ESLint and whitespace checks passed.

All worker acceptance tests used recorded/fake external providers and the real
local database, with no paid calls. No hosted AI credential was configured, so
live hosted-model behavior and measured production costs were not tested. Shared
Supabase, GitHub Actions and Vercel were not changed.
