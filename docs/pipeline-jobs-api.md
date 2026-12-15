# Pipeline job API

The CLI and agent can use these endpoints to queue and control existing worker
jobs. Requests use `Authorization: Bearer <api-key>` and JSON responses. Use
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
Expected failures include `400` for invalid input, `401` for a missing, unknown
or revoked key, `403` when a read key attempts an operator action, `404` for
missing records or unknown actions, `409` for a disallowed resume, `429` with
`Retry-After` when a key exceeds its per-minute limit, and `503` when the
database is unconfigured.

## API keys

Each client gets its own key. A `read` key can only check job status. An
`operator` key can also create, cancel and resume jobs. Each key allows 60
requests a minute by default, counted in the database so the limit holds
across server instances. Created jobs record the key's ID in `requested_by`.

```bash
npm run --silent agent-key -- create "nightly agent" --kind read
npm run --silent agent-key -- create "local CLI" --kind operator --rate-limit 120
npm run --silent agent-key -- list
npm run --silent agent-key -- revoke <key-id>
```

Add `--staging` to manage keys on the staging project. `create` prints the
key once; the database stores only its SHA-256 hash, so a lost key must be
revoked and replaced. Supply keys only to trusted clients over HTTPS on hosted
deployments. Configure `PIPELINE_SUPABASE_URL` and
`PIPELINE_SUPABASE_KEY` server-side. Local database access is the default.
For hosted access, set `PIPELINE_WORKER_MODE=staging` and configure the staging
project references described in [staging setup](pipeline-staging.md).
