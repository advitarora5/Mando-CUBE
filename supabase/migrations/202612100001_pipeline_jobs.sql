-- Durable request/worker contracts. This migration does not enqueue or run any work.
-- Full requests are coordinators; workers claim their ten slice children independently.
create table public.pipeline_jobs (
  id uuid primary key default gen_random_uuid(),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  requested_by text not null check (btrim(requested_by) <> ''),
  idempotency_key text check (btrim(idempotency_key) <> ''),
  kind text not null check (kind in ('full', 'slice', 'company')),
  parent_job_id uuid references public.pipeline_jobs(id),
  slice_number integer check (slice_number between 1 and 10),
  assignment_version text references public.pipeline_section_manifests(version),
  company_id uuid references public.companies(id),
  status text not null default 'queued' check (status in ('queued', 'running', 'done', 'failed', 'cancelled')),
  request jsonb not null default '{}' check (jsonb_typeof(request) = 'object'),
  progress jsonb not null default '{}' check (jsonb_typeof(progress) = 'object'),
  max_companies integer not null check (max_companies > 0),
  max_treg_usd numeric(14,6) not null default 0 check (max_treg_usd >= 0 and max_treg_usd <> 'NaN'::numeric),
  max_ai_usd numeric(14,6) not null default 0 check (max_ai_usd >= 0 and max_ai_usd <> 'NaN'::numeric),
  max_runtime_seconds integer not null check (max_runtime_seconds > 0),
  -- Spend totals are derived from pipeline_job_spend, not duplicated mutable counters.
  runtime_seconds numeric(16,3) not null default 0 check (runtime_seconds >= 0 and runtime_seconds <> 'NaN'::numeric),
  started_at timestamptz,
  finished_at timestamptz,
  attempt_count integer not null default 0 check (attempt_count >= 0),
  available_at timestamptz not null default now(),
  claim_token uuid,
  lease_expires_at timestamptz,
  heartbeat_at timestamptz,
  cancel_requested_at timestamptz,
  stop_reason text check (stop_reason in ('completed', 'max_companies', 'max_treg_spend', 'max_ai_spend', 'max_runtime', 'cancelled', 'error')),
  last_error text,
  result_summary jsonb not null default '{}' check (jsonb_typeof(result_summary) = 'object'),
  callback_url text check (callback_url ~ '^https://[^[:space:]]+$'),
  unique (requested_by, idempotency_key),
  unique (parent_job_id, slice_number),
  check (parent_job_id is distinct from id),
  check (
    (kind = 'full' and parent_job_id is null and slice_number is null and assignment_version is not null and company_id is null)
    or (kind = 'slice' and slice_number is not null and assignment_version is not null and company_id is null)
    or (kind = 'company' and parent_job_id is null and slice_number is null and assignment_version is null and company_id is not null)
  ),
  check ((status in ('done', 'failed', 'cancelled')) = (finished_at is not null)),
  check ((status in ('done', 'failed', 'cancelled')) = (stop_reason is not null)),
  check (finished_at is null or finished_at >= coalesce(started_at, created_at)),
  check (started_at is null or started_at >= created_at),
  check ((status = 'running' and kind <> 'full') = (claim_token is not null)),
  check ((claim_token is null) = (lease_expires_at is null)),
  check (claim_token is null or (heartbeat_at is not null and started_at is not null and lease_expires_at > heartbeat_at)),
  check (status <> 'done' or stop_reason in ('completed', 'max_companies', 'max_treg_spend', 'max_ai_spend', 'max_runtime')),
  check (status <> 'failed' or stop_reason = 'error'),
  check (status <> 'cancelled' or stop_reason = 'cancelled')
);
create index pipeline_jobs_ready_idx on public.pipeline_jobs(available_at, created_at) where status = 'queued';
create index pipeline_jobs_expired_idx on public.pipeline_jobs(lease_expires_at) where status = 'running' and kind <> 'full';
create index pipeline_jobs_company_idx on public.pipeline_jobs(company_id) where company_id is not null;
create index pipeline_jobs_parent_idx on public.pipeline_jobs(parent_job_id) where parent_job_id is not null;
create trigger pipeline_jobs_updated before update on public.pipeline_jobs for each row execute function public.touch_updated_at();

create function public.guard_pipeline_job_scope() returns trigger language plpgsql set search_path = public as $$
declare parent public.pipeline_jobs;
begin
  if tg_op = 'UPDATE' and row(new.kind, new.parent_job_id, new.slice_number, new.assignment_version, new.company_id, new.requested_by, new.idempotency_key, new.request,
    new.max_companies, new.max_treg_usd, new.max_ai_usd, new.max_runtime_seconds, new.callback_url)
    is distinct from row(old.kind, old.parent_job_id, old.slice_number, old.assignment_version, old.company_id, old.requested_by, old.idempotency_key, old.request,
    old.max_companies, old.max_treg_usd, old.max_ai_usd, old.max_runtime_seconds, old.callback_url) then
    raise exception 'Job scope and limits are immutable; submit a new request';
  end if;
  if new.parent_job_id is not null then
    select * into parent from public.pipeline_jobs where id = new.parent_job_id;
    if not found or parent.kind <> 'full' or parent.assignment_version is distinct from new.assignment_version then
      raise exception 'Slice parent must be a full job with the same assignment version';
    end if;
    if new.max_companies > parent.max_companies or new.max_treg_usd > parent.max_treg_usd
      or new.max_ai_usd > parent.max_ai_usd or new.max_runtime_seconds > parent.max_runtime_seconds then
      raise exception 'Slice limits cannot exceed parent limits';
    end if;
  end if;
  return new;
end;
$$;
create trigger pipeline_jobs_scope before insert or update on public.pipeline_jobs for each row execute function public.guard_pipeline_job_scope();

-- One checkpoint per stable item identity and stage. CIKs work before company admission.
create table public.pipeline_job_items (
  job_id uuid not null references public.pipeline_jobs(id),
  item_key text not null check (btrim(item_key) <> ''),
  stage text not null check (stage in ('collect', 'extract', 'identity', 'match', 'score', 'enrich')),
  company_id uuid references public.companies(id),
  status text not null default 'pending' check (status in ('pending', 'done', 'failed', 'skipped')),
  checkpoint jsonb not null default '{}' check (jsonb_typeof(checkpoint) = 'object'),
  last_error text,
  completed_at timestamptz,
  updated_at timestamptz not null default now(),
  primary key (job_id, item_key, stage),
  check ((status in ('done', 'skipped')) = (completed_at is not null))
);
create index pipeline_job_items_company_idx on public.pipeline_job_items(company_id) where company_id is not null;
create trigger pipeline_job_items_updated before update on public.pipeline_job_items for each row execute function public.touch_updated_at();

-- Uncertain paid calls keep their reservation after a crash until reconciled with the provider.
create table public.pipeline_job_spend (
  id uuid primary key default gen_random_uuid(),
  job_id uuid not null references public.pipeline_jobs(id),
  operation_key text not null check (btrim(operation_key) <> ''),
  provider text not null check (provider in ('treg', 'ai')),
  status text not null default 'reserved' check (status in ('reserved', 'settled', 'released')),
  reserved_usd numeric(14,6) not null check (reserved_usd >= 0 and reserved_usd <> 'NaN'::numeric),
  actual_usd numeric(14,6) check (actual_usd >= 0 and actual_usd <> 'NaN'::numeric),
  provider_reference text,
  created_at timestamptz not null default now(),
  settled_at timestamptz,
  unique (job_id, provider, operation_key),
  check ((status = 'settled') = (actual_usd is not null)),
  check ((status <> 'reserved') = (settled_at is not null))
);

-- An outbox: finishing a job and recording its notification happen in one transaction.
create table public.pipeline_job_callbacks (
  id uuid primary key default gen_random_uuid(),
  job_id uuid not null references public.pipeline_jobs(id),
  attempt_number integer not null check (attempt_number >= 0),
  callback_url text not null check (callback_url ~ '^https://[^[:space:]]+$'),
  payload jsonb not null check (jsonb_typeof(payload) = 'object'),
  status text not null default 'pending' check (status in ('pending', 'delivering', 'delivered', 'failed')),
  delivery_attempts integer not null default 0 check (delivery_attempts >= 0),
  available_at timestamptz not null default now(),
  claim_token uuid,
  lease_expires_at timestamptz,
  last_error text,
  created_at timestamptz not null default now(),
  delivered_at timestamptz,
  unique (job_id, attempt_number),
  check ((status = 'delivering') = (claim_token is not null)),
  check ((claim_token is null) = (lease_expires_at is null)),
  check ((status = 'delivered') = (delivered_at is not null))
);
create index pipeline_job_callbacks_ready_idx on public.pipeline_job_callbacks(available_at) where status = 'pending';

alter table public.pipeline_runs add column job_id uuid references public.pipeline_jobs(id);
create index pipeline_runs_job_id_idx on public.pipeline_runs(job_id) where job_id is not null;

create function public.enqueue_pipeline_job_callback() returns trigger language plpgsql set search_path = public as $$
begin
  if new.status in ('done', 'failed', 'cancelled') and old.status is distinct from new.status and new.callback_url is not null then
    insert into public.pipeline_job_callbacks(job_id, attempt_number, callback_url, payload)
      values(new.id, new.attempt_count, new.callback_url, jsonb_build_object('job_id', new.id, 'status', new.status,
        'stop_reason', new.stop_reason, 'finished_at', new.finished_at, 'result', new.result_summary, 'error', new.last_error));
  end if;
  return new;
end;
$$;
create trigger pipeline_jobs_callback after update on public.pipeline_jobs for each row execute function public.enqueue_pipeline_job_callback();

-- Invoker functions: only the server service role receives access. No public API key can call them.
create function public.claim_pipeline_job(p_job_id uuid default null)
returns public.pipeline_jobs language plpgsql set search_path = public as $$
declare job public.pipeline_jobs; at_time timestamptz := clock_timestamp();
begin
  select j.* into job from public.pipeline_jobs j
  where j.kind <> 'full' and (p_job_id is null or j.id = p_job_id)
    and j.cancel_requested_at is null
    and ((j.status = 'queued' and j.available_at <= at_time) or (j.status = 'running' and j.lease_expires_at <= at_time))
    and (j.parent_job_id is null or exists (
      select 1 from public.pipeline_jobs p where p.id = j.parent_job_id and p.status in ('queued', 'running') and p.cancel_requested_at is null
    ))
  order by j.available_at, j.created_at, j.id for update of j skip locked limit 1;
  if not found then return null; end if;
  update public.pipeline_jobs set
    runtime_seconds = runtime_seconds + case when job.status = 'running' then greatest(0, extract(epoch from (job.lease_expires_at - job.heartbeat_at))) else 0 end,
    status = 'running', started_at = coalesce(started_at, at_time), attempt_count = attempt_count + 1,
    claim_token = gen_random_uuid(), heartbeat_at = at_time, lease_expires_at = at_time + interval '5 minutes'
  where id = job.id returning * into job;
  return job;
end;
$$;

create function public.heartbeat_pipeline_job(p_job_id uuid, p_token uuid, p_progress jsonb default null)
returns public.pipeline_jobs language plpgsql set search_path = public as $$
declare job public.pipeline_jobs; at_time timestamptz;
begin
  select * into job from public.pipeline_jobs where id = p_job_id for update;
  at_time := clock_timestamp();
  if not found or p_token is null or job.kind = 'full' or job.status <> 'running' or job.claim_token is distinct from p_token or job.lease_expires_at <= at_time then
    raise exception 'Job claim is no longer current';
  end if;
  update public.pipeline_jobs set runtime_seconds = runtime_seconds + extract(epoch from (at_time - heartbeat_at)),
    heartbeat_at = at_time, lease_expires_at = at_time + interval '5 minutes', progress = coalesce(p_progress, progress)
  where id = p_job_id returning * into job;
  return job;
end;
$$;

create function public.checkpoint_pipeline_job(p_job_id uuid, p_token uuid, p_item_key text, p_stage text,
  p_status text, p_checkpoint jsonb default '{}', p_company_id uuid default null, p_error text default null)
returns void language plpgsql set search_path = public as $$
declare job public.pipeline_jobs;
begin
  select * into job from public.pipeline_jobs where id = p_job_id for update;
  if not found or p_token is null or job.kind = 'full' or job.status <> 'running' or job.claim_token is distinct from p_token or job.lease_expires_at <= clock_timestamp() then
    raise exception 'Job claim is no longer current';
  end if;
  insert into public.pipeline_job_items(job_id, item_key, stage, company_id, status, checkpoint, last_error, completed_at)
    values(p_job_id, p_item_key, p_stage, p_company_id, p_status, p_checkpoint, p_error,
      case when p_status in ('done', 'skipped') then clock_timestamp() end)
  on conflict (job_id, item_key, stage) do update set company_id = coalesce(excluded.company_id, pipeline_job_items.company_id),
    status = excluded.status, checkpoint = excluded.checkpoint, last_error = excluded.last_error, completed_at = excluded.completed_at
    where pipeline_job_items.status not in ('done', 'skipped');
end;
$$;

create function public.finish_pipeline_job(p_job_id uuid, p_token uuid, p_status text, p_stop_reason text,
  p_result jsonb default '{}', p_error text default null)
returns public.pipeline_jobs language plpgsql set search_path = public as $$
declare job public.pipeline_jobs; at_time timestamptz;
begin
  select * into job from public.pipeline_jobs where id = p_job_id for update;
  at_time := clock_timestamp();
  if not found or p_token is null or job.kind = 'full' or job.status <> 'running' or job.claim_token is distinct from p_token or job.lease_expires_at <= at_time then
    raise exception 'Job claim is no longer current';
  end if;
  if p_status is null or p_status not in ('done', 'failed', 'cancelled') then raise exception 'A terminal job status is required'; end if;
  update public.pipeline_jobs set status = p_status, stop_reason = p_stop_reason, last_error = p_error,
    result_summary = p_result, finished_at = at_time,
    runtime_seconds = runtime_seconds + extract(epoch from (at_time - heartbeat_at)),
    claim_token = null, lease_expires_at = null
  where id = p_job_id returning * into job;
  return job;
end;
$$;

-- Active workers receive cancellation intent. Queued/expired work is stopped immediately.
create function public.cancel_pipeline_job(p_job_id uuid)
returns public.pipeline_jobs language plpgsql set search_path = public as $$
declare job public.pipeline_jobs;
begin
  select * into job from public.pipeline_jobs where id = p_job_id for update;
  if not found then raise exception 'Job not found'; end if;
  if job.status in ('done', 'failed', 'cancelled') and not (job.kind = 'full' and job.status = 'cancelled') then return job; end if;
  update public.pipeline_jobs set cancel_requested_at = coalesce(cancel_requested_at, clock_timestamp()) where id = p_job_id;
  update public.pipeline_jobs set cancel_requested_at = coalesce(cancel_requested_at, clock_timestamp())
    where parent_job_id = p_job_id and status in ('queued', 'running');
  update public.pipeline_jobs set status = 'cancelled', stop_reason = 'cancelled', finished_at = clock_timestamp(),
    runtime_seconds = runtime_seconds + case when status = 'running' and kind <> 'full'
      then greatest(0, extract(epoch from (lease_expires_at - heartbeat_at))) else 0 end,
    claim_token = null, lease_expires_at = null
    where (id = p_job_id or parent_job_id = p_job_id) and status in ('queued', 'running')
      and (status = 'queued' or kind = 'full' or lease_expires_at <= clock_timestamp());
  select * into job from public.pipeline_jobs where id = p_job_id;
  return job;
end;
$$;

create function public.resume_pipeline_job(p_job_id uuid)
returns public.pipeline_jobs language plpgsql set search_path = public as $$
declare job public.pipeline_jobs;
begin
  select * into job from public.pipeline_jobs where id = p_job_id for update;
  if not found or job.kind = 'full' or job.status not in ('failed', 'cancelled') then
    raise exception 'Only failed or cancelled executable jobs can be resumed';
  end if;
  update public.pipeline_jobs set status = 'queued', available_at = clock_timestamp(), finished_at = null,
    cancel_requested_at = null, stop_reason = null, last_error = null, result_summary = '{}'
  where id = p_job_id returning * into job;
  -- Checkpoints, spending, runtime and attempt count deliberately survive resume.
  return job;
end;
$$;

alter table public.pipeline_jobs enable row level security;
alter table public.pipeline_job_items enable row level security;
alter table public.pipeline_job_spend enable row level security;
alter table public.pipeline_job_callbacks enable row level security;
revoke all on public.pipeline_jobs, public.pipeline_job_items, public.pipeline_job_spend, public.pipeline_job_callbacks from public, anon, authenticated;
grant select, insert, update, delete on public.pipeline_jobs, public.pipeline_job_items, public.pipeline_job_spend, public.pipeline_job_callbacks to service_role;
revoke all on function public.guard_pipeline_job_scope(), public.enqueue_pipeline_job_callback(), public.claim_pipeline_job(uuid), public.heartbeat_pipeline_job(uuid,uuid,jsonb),
  public.checkpoint_pipeline_job(uuid,uuid,text,text,text,jsonb,uuid,text), public.finish_pipeline_job(uuid,uuid,text,text,jsonb,text),
  public.cancel_pipeline_job(uuid), public.resume_pipeline_job(uuid) from public, anon, authenticated;
grant execute on function public.claim_pipeline_job(uuid), public.heartbeat_pipeline_job(uuid,uuid,jsonb),
  public.checkpoint_pipeline_job(uuid,uuid,text,text,text,jsonb,uuid,text), public.finish_pipeline_job(uuid,uuid,text,text,jsonb,text),
  public.cancel_pipeline_job(uuid), public.resume_pipeline_job(uuid) to service_role;
