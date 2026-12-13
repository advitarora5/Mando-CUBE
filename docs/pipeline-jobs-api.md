# Pipeline job API

The CLI and agent can use these endpoints to queue and control existing worker
jobs. Requests use `Authorization: Bearer <token>` and JSON responses. Use
`Content-Type: application/json` when creating a job.

| Method | Path | Result |
| --- | --- | --- |
| POST | `/api/pipeline/jobs` | Queues a job. Returns `202`, a status URL in `Location`, and `{ "id": "...", "status": "queued" }`. |
| GET | `/api/pipeline/jobs/{id}` | Returns persisted status, limits, timestamps, progress, result summary, and stop reason. |
| POST | `/api/pipeline/jobs/{id}/cancel` | Returns the current status and cancellation timestamp. An active worker may still be stopping. |
| POST | `/api/pipeline/jobs/{id}/resume` | Requeues a failed or cancelled company or slice job. Existing checkpoints and accumulated limits survive. |

Company requests use `kind: "company"` and `company_id` (an existing company
UUID). Slice requests use `kind: "slice"` and `slice_number` (1–10 from the
current frozen SEC assignment). The API queues work for the existing worker.
Dispatch that worker separately with the returned job ID. Each create request
can queue a new job, so check the response before manually retrying creation.

```json
{
  "kind": "company",
  "company_id": "9bba3d5c-0e29-4b08-8b1a-5fec28344ac7",
  "max_companies": 1,
  "max_runtime_seconds": 300,
  "max_ai_usd": 0,
  "max_treg_usd": 0,
  "request": { "no_llm": true, "no_treg": true, "top_n": 10 }
}
```

All limits shown are their defaults. The provider flags default to false.
`top_n` accepts 1–200 and defaults to 10. Set both provider flags to true for a
source-only staging test. Errors use `{ "error": { "code": "...", "message": "..." } }`.
Expected failures include `400` for invalid input, `401` for invalid credentials,
`404` for missing records or unknown actions, `409` for a disallowed resume,
and `503` when the API token is unconfigured.

Set `PIPELINE_JOBS_API_TOKEN` to a dedicated, randomly generated secret of at
least 32 characters on the API server. It grants operator access to jobs on the
configured database. Supply it only to trusted CLI and agent clients over HTTPS
on hosted deployments. Configure `PIPELINE_SUPABASE_URL` and
`PIPELINE_SUPABASE_KEY` server-side. Local database access is the default.
For hosted access, set `PIPELINE_WORKER_MODE=staging` and configure the staging
project references described in [staging setup](pipeline-staging.md).
