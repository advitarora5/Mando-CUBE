-- Revocable, scoped credentials for agents and the CLI. Only the SHA-256 hash of a key is stored;
-- the raw key is shown once at creation. A 256-bit random key needs no slow password hash.
create table public.agent_api_keys (
  id uuid primary key default gen_random_uuid(),
  name text not null check (btrim(name) <> ''),
  kind text not null check (kind in ('read', 'operator')),
  key_hash text not null unique check (key_hash ~ '^[0-9a-f]{64}$'),
  -- Type prefix plus the first 8 random characters, e.g. mando_read_Ab3x9K_q. Identifies a key without revealing it.
  key_prefix text not null check (key_prefix ~ '^mando_(read|operator)_[A-Za-z0-9_-]{8}$'),
  created_at timestamptz not null default now(),
  last_used_at timestamptz,
  revoked_at timestamptz,
  rate_limit_per_minute integer not null default 60 check (rate_limit_per_minute > 0)
);

-- One counter row per key per minute. Shared by every server instance, unlike an in-memory limiter.
create table public.agent_api_usage (
  key_id uuid not null references public.agent_api_keys(id) on delete cascade,
  window_start timestamptz not null,
  request_count integer not null check (request_count > 0),
  primary key (key_id, window_start)
);

-- Counts one request atomically. Returns 0 when allowed, the seconds until the next window when
-- over the limit, or null when the key is unknown or was revoked after it was looked up.
create function public.consume_api_quota(p_key_id uuid)
returns integer language plpgsql set search_path = public as $$
declare
  at_time timestamptz := clock_timestamp();
  bucket timestamptz := date_trunc('minute', at_time);
  key_limit integer;
  used integer;
begin
  update public.agent_api_keys set last_used_at = at_time
    where id = p_key_id and revoked_at is null
    returning rate_limit_per_minute into key_limit;
  if not found then return null; end if;
  insert into public.agent_api_usage(key_id, window_start, request_count) values (p_key_id, bucket, 1)
    on conflict (key_id, window_start) do update set request_count = agent_api_usage.request_count + 1
    returning request_count into used;
  delete from public.agent_api_usage where key_id = p_key_id and window_start < bucket;
  if used <= key_limit then return 0; end if;
  return greatest(1, ceil(extract(epoch from (bucket + interval '1 minute' - at_time))))::integer;
end;
$$;

alter table public.agent_api_keys enable row level security;
alter table public.agent_api_usage enable row level security;
revoke all on public.agent_api_keys, public.agent_api_usage from public, anon, authenticated;
grant select, insert, update, delete on public.agent_api_keys, public.agent_api_usage to service_role;
revoke all on function public.consume_api_quota(uuid) from public, anon, authenticated;
grant execute on function public.consume_api_quota(uuid) to service_role;
