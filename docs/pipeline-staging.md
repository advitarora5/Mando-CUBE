# Staging job creation and hosted preflight

The manual GitHub Actions workflow runs the existing worker against staging. It
does not create jobs, apply migrations, or enable a schedule or API endpoint. First create a staging
Supabase project, apply the repository migrations and add a reviewed test company.

## Configure staging

Create an ignored `.env.jobs.staging.local` with server-only settings. The future
GitHub staging environment will use these same values:

```dotenv
PIPELINE_WORKER_MODE=staging
PIPELINE_STAGING_PROJECT_REF=<staging-project-ref>
PIPELINE_ALLOW_REMOTE=<same-staging-project-ref>
PIPELINE_SUPABASE_URL=https://<same-staging-project-ref>.supabase.co
PIPELINE_SUPABASE_KEY=<staging-server-secret>
# Optional extra guard, when the production ref is known:
PIPELINE_PRODUCTION_PROJECT_REF=<different-production-project-ref>

# Initial source-only test: AI and treg are explicitly disabled.
PIPELINE_LLM=none
PIPELINE_LLM_BUDGET_USD=0
TREG_DISABLE_CLI=1
TREG_BUDGET_USD=0
```

Verify the staging ref in Supabase before configuring it. Code verifies agreement
between the approved ref, allowance and hostname; it cannot independently know
whether an operator's chosen project is staging. If a production ref is configured,
equality with that ref is rejected too.

The database URL must be the exact `https://<ref>.supabase.co` origin without user
credentials, extra paths, query strings, fragments or nonstandard ports. Custom
domains are not supported. Default job controls remain local-only regardless of
`PIPELINE_ALLOW_REMOTE`; remote controls require the explicit `--staging` flag.

## Queue and control a job

```bash
node --env-file=.env.jobs.staging.local scripts/pipeline-job.mjs --staging create company <company-uuid> --no-llm --no-treg
node --env-file=.env.jobs.staging.local scripts/pipeline-job.mjs --staging create slice 1 --max-companies 2 --max-runtime 300 --no-llm --no-treg
node --env-file=.env.jobs.staging.local scripts/pipeline-job.mjs --staging status <job-uuid>
node --env-file=.env.jobs.staging.local scripts/pipeline-job.mjs --staging cancel <job-uuid>
node --env-file=.env.jobs.staging.local scripts/pipeline-job.mjs --staging resume <job-uuid>
```

Defaults remain one account, 300 seconds and zero AI/treg spend. Override them
with `--max-companies`, `--max-runtime`, `--max-ai`, and `--max-treg`. UUIDs,
slices 1–10, positive integer company/runtime limits and finite nonnegative spend
caps are validated before any database request or manifest registration.

Creation only queues work. Output includes job ID, status, mode and target hostname
without credentials. To execute it on a configured machine:

```bash
node --env-file=.env.jobs.staging.local scripts/pipeline-worker.mjs --job-id <job-uuid>
```

This processes live sources and writes to staging. Running the command directly
requires that machine to remain available; the Actions workflow below runs it on
a GitHub-hosted machine instead.

## Manual GitHub Actions execution

Workflow: `.github/workflows/pipeline-worker.yml`, named **Staging pipeline worker**.
Create a GitHub environment named `staging`. Configure environment deployment branch
rules to permit only reviewed code and, if available, use environment reviewers.
Configure these environment secrets and variables:

| Type | Name | Required behavior |
| --- | --- | --- |
| Secret | `PIPELINE_SUPABASE_KEY` | Server secret for the migrated staging database |
| Variable | `PIPELINE_SUPABASE_URL` | Exact approved HTTPS staging project origin |
| Variables | `PIPELINE_STAGING_PROJECT_REF`, `PIPELINE_ALLOW_REMOTE` | Both match the staging URL's project ref |
| Variable | `PIPELINE_PRODUCTION_PROJECT_REF` | Optional extra guard against targeting production |
| Variable | `PIPELINE_STAGING_WORKER_REF` | Approved branch name; defaults to the repository default branch |
| Variable | `PIPELINE_CONTACT` | Contact email when SEC lookups are needed |
| Variable | `PIPELINE_LLM` | Defaults to `none`; optionally `openai` or `gemini` |
| Variables | `PIPELINE_LLM_BUDGET_USD`, `TREG_BUDGET_USD` | Default to zero; job caps must fit policy |
| Secrets | `OPENAI_API_KEY`, `GEMINI_API_KEY`, `TREG_TOKEN` | Only the enabled providers need their keys |
| Variables | `OPENAI_MODEL`, `GEMINI_MODEL`, `PIPELINE_ALLOW_PAID_LLM`, `PIPELINE_LLM_INPUT_USD_PER_MTOK`, `PIPELINE_LLM_OUTPUT_USD_PER_MTOK`, `TREG_ORG` | Configure as described in the provider section below |

Staging mode and `TREG_DISABLE_CLI=1` are fixed in the workflow. Provider/database
secrets are passed only to the worker step, not dependency installation. Existing
repository-level secrets/variables may be inherited by GitHub: verify staging's
explicit values rather than assuming the environment creates new credentials.

After this workflow is available on the default branch, open **Actions → Staging
pipeline worker → Run workflow**, select the approved branch and enter the queued
job UUID. GitHub requires the workflow on the default branch for manual dispatch;
see [GitHub's manual execution guide](https://docs.github.com/en/actions/how-tos/managing-workflow-runs-and-deployments/managing-workflow-runs/manually-running-a-workflow).
For reviewed feature-branch staging tests, set `PIPELINE_STAGING_WORKER_REF` to
that branch and permit it in the environment's deployment rules. Tags and other
branches are rejected before repository code or secrets are used.

The workflow installs Node 24 and locked dependencies, validates the UUID, performs
a read-only check of the saved job, and calls the existing worker. Only company
and slice jobs with saved runtime caps of 1–3000 seconds are accepted. The worker
step has a 55-minute timeout and the job has a 70-minute timeout, leaving room for
clean stopping and setup. There is no runtime-cap override at dispatch time.

Per-job concurrency does not cancel an active execution. Database claims remain
the authority for duplicate dispatches, including dispatches outside Actions.
Different IDs can run concurrently, so keep initial staging tests small.

The Actions summary records the job ID and worker-step outcome. A green Actions
step alone is not proof of completed pipeline work: an already claimed or terminal
job can yield an idle worker. Read the saved job status and results through the
staging job-control command. Richer result summaries and automatic recovery are
follow-up integrations.

To cancel cleanly, use `pipeline-job.mjs --staging cancel <uuid>`. Terminating the
Actions run is an interruption test and is not equivalent to requesting database
cancellation. After a hard interruption, wait for the five-minute lease to expire
and manually dispatch the same job ID again. For saved `failed`/`cancelled` jobs,
explicitly resume first. The workflow does not apply migrations, create jobs, or
automatically dispatch recovery work.

## Hosted providers and preflight

For AI, choose `PIPELINE_LLM=openai` or `gemini` and configure:

- `PIPELINE_ALLOW_PAID_LLM=1`.
- `OPENAI_API_KEY` and `OPENAI_MODEL`, or `GEMINI_API_KEY` and `GEMINI_MODEL`.
- Explicit current `PIPELINE_LLM_INPUT_USD_PER_MTOK` and
  `PIPELINE_LLM_OUTPUT_USD_PER_MTOK` for that model.
- A finite nonnegative `PIPELINE_LLM_BUDGET_USD`; database AI policy still applies.

For treg, retain `TREG_DISABLE_CLI=1` and supply `TREG_TOKEN`. Positive
`TREG_BUDGET_USD` requires a token. Zero budget without a token disables treg;
a token with zero budget still permits zero-cost endpoints. Create jobs without
`--no-llm`/`--no-treg` to use the configured providers.

Hosted preflight rejects missing database settings, mismatched refs, Ollama,
missing model keys/names/opt-in/pricing, invalid budgets and treg CLI fallback
before claiming a job. It also reads database policy before claiming. Credential
validity, provider availability, model quality and migration deployment still
require a real staging acceptance run.

`GITHUB_ACTIONS=true` automatically requires staging mode; setting local mode
cannot bypass it. Local fixture tests explicitly supply their own local environment.
Normal local development retains Ollama and optional local treg CLI support.

## Verify

```bash
node --test tests/ingestion/job-staging-config.test.mjs
node --test tests/ingestion/hosted-workflow.test.mjs
npm run typecheck
```

Tests cover URL/project agreement, local compatibility, hosted provider settings,
argument validation, preflight failing before network access and real CLI payload
construction using mocked transport. They do not call staging or paid providers.
