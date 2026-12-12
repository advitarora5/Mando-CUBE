# Combined worker PR: review and staging handoff

Reviewed December 12, 2026 against [PR #63](https://github.com/advitarora5/Mando-CUBE/pull/63), head `de6ab4c838191e53f6ecc5737e147c9df45bf629`.

The PR now includes both the durable worker and the manual Actions workflow. Use its `.github/workflows/pipeline-worker.yml` and GitHub environment **`staging`**. The earlier local `pipeline-staging-worker.yml` pilot on `anushka/hosted-worker-runbook` is a separate experiment and should not be published alongside it without an explicit integration decision.

## Current merge blocker

[Ingestion tests run 49004918185](https://github.com/advitarora5/Mando-CUBE/actions/runs/49004918185) failed at the database integration step. Dependency installation, all offline tests and local Supabase startup passed. The Vercel status succeeded separately; it does not establish that integration checks passed.

The failing assertion is `tests/integration/pipeline-db.test.mjs:434`, "second identical run adds nothing". Its global company count changed from 15 to 13 between snapshots. Raw capture, signal, score, review and site counts were unchanged. The new worker test file independently creates two companies per fixture and deletes them on cleanup. `freshWorld` in the older test also changes enabled sites globally.

This is consistent with cross-file interference in a single shared local database. It does not by itself establish that the pipeline deleted two production companies or that its duplicate-protection logic failed.

### Prepared local change

- Run integration files with `--test-concurrency=1` in the GitHub workflow and `npm run test:integration`.
- Update the worker guide's direct integration command and explain why shared fixtures require sequential files.
- Keep simultaneous clients, competing claims, budget reservations and child-process crash tests inside individual tests unchanged.

Node's flag controls concurrent test-file processes, not the concurrent client/worker requests created inside a test. See [Node's test execution model](https://nodejs.org/docs/latest-v24.x/api/test.html#test-runner-execution-model).

This patch is on local branch `anushka/pr63-staging-review`. It is not pushed, applied to Stefan's branch or proven to fix the live GitHub check. The actual local integration suite passed twice with this change, as recorded below. Require a green GitHub check on the updated head before merging. Do not remove the failing assertion or skip required database tests.

## Independent local validation

- Installed dependencies from the PR's lockfile.
- Full offline suite: 784 passed, one failed. The failure is the existing Windows SIGINT process test in `tests/ingestion/scoring-cli.test.mjs`, whose child exits with signal `SIGINT` instead of a normal exit. The Linux GitHub offline suite passed all 785 tests on the same PR head. Do not describe the local full suite as all passing.
- Real local Supabase integration suite, run from the user's Docker-enabled PowerShell session: **24 passed, zero failures, one optional offline test skipped, on each of two consecutive passes**. The required database tests ran, including the formerly failing full-flow/repeat test, independent claims, cancellation, shared budgets and hard-crash/replacement recovery.
- Targeted hosted-workflow, staging configuration and provider-boundary suite: 15 passed, zero failures/skips, using the sequential-file flag and mocked external transport.
- Typecheck, workflow YAML parsing and whitespace checks passed.

The local validation ran December 12, 2026, from `21:20:46.552Z` to `21:23:40.459Z`, against a new isolated project `Mando-CUBE-pr63-cd57412031` at `http://127.0.0.1:55331`. The test database was stopped afterward. Pass durations were 59.162 seconds and 56.910 seconds. The saved local report is `outputs/scheduling-integration/PR63-local-db-check.json` in the parent task workspace; logs are in its `PR63-local-db/cd57412031/` directory. No credentials are included in that report.

The first launcher attempt stopped on an ordinary native stderr progress line before tests started. The PowerShell wrapper was corrected to classify native commands by exit code rather than treating progress as a terminating PowerShell error. That failed setup attempt is not counted as a test pass.

No production/staging database, paid provider or GitHub environment was changed during this review.

## First staging run after CI passes

1. Have an organization owner create/confirm an isolated **Mando CUBE Staging** Supabase project. The user's last observed role was Developer and the New Project page denied creation. Project ownership/access must be resolved before a live staging test.
2. Review and deploy the repository's prerequisite migrations, including `202612100001_pipeline_jobs.sql` and `202612100002_pipeline_job_worker.sql`, to that staging project. Merging a PR is not evidence that migrations ran there.
3. Configure the GitHub environment **`staging`** using the exact names in [the PR's staging guide](pipeline-staging.md). Explicitly configure staging's database URL/key and matching project references rather than inheriting the repository's production values. Set the known production ref as `PIPELINE_PRODUCTION_PROJECT_REF` too. Enter server keys privately in Supabase/GitHub, never in chat or the repository.
4. Start with `PIPELINE_LLM=none`, `PIPELINE_LLM_BUDGET_USD=0` and `TREG_BUDGET_USD=0`. The workflow already sets `TREG_DISABLE_CLI=1`. Initial source-only jobs must also save `no_llm` and `no_treg` flags. No model/Treg key is required for that first test.
5. Select one existing reviewed **staging** company UUID. From a checkout of the combined PR, with a clean staging environment:

   ```text
   node --env-file=.env.jobs.staging.local scripts/pipeline-job.mjs --staging create company COMPANY_UUID --max-companies 1 --max-runtime 300 --max-ai 0 --max-treg 0 --no-llm --no-treg
   ```

6. After merge exposes the workflow on the default branch, open Actions -> **Staging pipeline worker** -> Run workflow and enter the queued job UUID. Run only an approved branch. Do not start a local worker for this cloud proof.
7. Once the cloud runner starts, disconnect the laptop. Later check the authoritative saved job:

   ```text
   node --env-file=.env.jobs.staging.local scripts/pipeline-job.mjs --staging status JOB_UUID
   ```

8. Record job ID, actual worker SHA, Actions URL, start/finish times, `status`, `stop_reason`, completed checkpoints, attempted/completed counts, returned company and score, and actual/reserved spend. Redact claim tokens and private request information before sharing raw status output.

A green Actions step alone can mean an idle worker. Require a newly executed job with matching company ID, saved results and completed scope. A `done` limit stop is different from `done/completed`. For a one-company test, expect at most one returned company, even though `top_n` defaults to ten.

This test does not prove hosted-model quality, contact enrichment, callback delivery, the agent API, or a full ten-slice run. Those require their own bounded acceptance tests. Cancellation/resume and real lease-expiry recovery follow the first successful cloud test.
