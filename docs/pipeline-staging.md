# Staging job creation and hosted preflight

This prepares the existing worker for a later GitHub Actions workflow. It adds no
workflow, schedule, database migration or API endpoint. First create a staging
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

This processes live sources and writes to staging. Until the Actions workflow
exists, the machine running this command must remain available.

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
npm run typecheck
```

Tests cover URL/project agreement, local compatibility, hosted provider settings,
argument validation, preflight failing before network access and real CLI payload
construction using mocked transport. They do not call staging or paid providers.
