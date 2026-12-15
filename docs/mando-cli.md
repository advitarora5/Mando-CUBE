# Mando CLI

`mando` wraps the pipeline job API. From the repository, run
`npm run --silent mando -- --help`. To use the executable name directly on
your PATH, register the package with `npm link`.

Set `MANDO_API_URL` to the deployed app's HTTPS origin or a local HTTP origin.
Set `MANDO_API_TOKEN` in your shell to an operator API key (or a read key for
`status` only) from your team's secret storage. See
[API keys](pipeline-jobs-api.md#api-keys) for creating one.

```bash
mando run company <company-uuid> --no-llm --no-treg
mando run slice 2 --max-companies 4 --max-runtime 300 --max-ai 0 --max-treg 0 --top-n 3
mando status <job-uuid>
mando cancel <job-uuid>
mando resume <job-uuid>
```

Successful commands print JSON to stdout. Errors go to stderr with a nonzero
exit code. The API supplies defaults and validates limits. A successful `run`
queues a job and returns its ID for the worker's manual dispatch. Check job
status or inspect the queue before retrying an interrupted create request,
since the server may have accepted it. For payloads, statuses and staging
configuration, see the [pipeline job API](pipeline-jobs-api.md).
