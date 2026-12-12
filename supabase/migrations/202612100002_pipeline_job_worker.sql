-- Worker-side fences and durable shared budgets. Existing non-job callers are unchanged.
create function public.require_pipeline_job_claim(p_job uuid, p_token uuid, p_work boolean default true)
returns public.pipeline_jobs language plpgsql set search_path = public as $$
declare j public.pipeline_jobs;
begin
  select * into j from public.pipeline_jobs where id=p_job for update;
  if not found or p_token is null or j.status<>'running' or j.claim_token is distinct from p_token or j.lease_expires_at<=clock_timestamp() then
    raise exception 'Job claim is no longer current';
  end if;
  if p_work then
    if j.cancel_requested_at is not null then raise exception 'Job cancelled'; end if;
    if j.runtime_seconds + extract(epoch from(clock_timestamp()-j.heartbeat_at)) >= j.max_runtime_seconds then raise exception 'Job max_runtime'; end if;
  end if;
  return j;
end;
$$;

create function public.fence_pipeline_job_write() returns trigger language plpgsql set search_path = public as $$
declare headers jsonb := coalesce(nullif(current_setting('request.headers',true),''),'{}')::jsonb;
begin
  if headers ? 'x-mando-job' then
    perform public.require_pipeline_job_claim((headers->>'x-mando-job')::uuid,(headers->>'x-mando-token')::uuid);
  end if;
  if tg_op='DELETE' then return old; end if;
  return new;
end;
$$;
do $$ declare tab text; begin
  foreach tab in array array['companies','contacts','scores','raw_captures','extractions','signals','review_queue',
    'company_origins','workday_sites','workday_resolver_attempts','paid_calls','enrichment_requests','website_resolutions',
    'contact_completion_locks','contact_completion_calls','contact_research_jobs','company_scoring_jobs','pipeline_runs',
    'pipeline_section_manifests','pipeline_section_issuers','pipeline_section_captures'] loop
    execute format('create trigger job_write_fence before insert or update or delete on public.%I for each statement execute function public.fence_pipeline_job_write()',tab);
  end loop;
end $$;

create function public.begin_pipeline_job_item(p_job uuid,p_token uuid,p_key text)
returns boolean language plpgsql set search_path = public as $$
declare j public.pipeline_jobs; parent uuid; used integer; cap integer;
begin
  select parent_job_id into parent from public.pipeline_jobs where id=p_job;
  if parent is not null then perform 1 from public.pipeline_jobs where id=parent for update; end if;
  j := public.require_pipeline_job_claim(p_job,p_token);
  if exists(select 1 from public.pipeline_job_items where job_id=p_job and item_key=p_key) then return true; end if;
  select count(*) into used from public.pipeline_job_items where job_id=p_job and stage='collect';
  if used>=j.max_companies then return false; end if;
  if parent is not null then
    select max_companies into cap from public.pipeline_jobs where id=parent;
    select count(*) into used from public.pipeline_job_items i join public.pipeline_jobs c on c.id=i.job_id where c.parent_job_id=parent and i.stage='collect';
    if used>=cap then return false; end if;
  end if;
  insert into public.pipeline_job_items(job_id,item_key,stage) values(p_job,p_key,'collect');
  return true;
end;
$$;

create function public.reserve_pipeline_job_spend(p_job uuid,p_token uuid,p_operation text,p_provider text,p_usd numeric)
returns uuid language plpgsql set search_path = public as $$
declare j public.pipeline_jobs; parent uuid; used numeric; cap numeric; reservation uuid;
begin
  if p_provider not in ('ai','treg') or p_provider is null or p_usd is null or p_usd<0 or p_usd='NaN'::numeric or p_usd='Infinity'::numeric then raise exception 'Invalid provider reservation'; end if;
  select parent_job_id into parent from public.pipeline_jobs where id=p_job;
  if parent is not null then perform 1 from public.pipeline_jobs where id=parent for update; end if;
  j := public.require_pipeline_job_claim(p_job,p_token);
  if exists(select 1 from public.pipeline_job_spend where job_id=p_job and status='reserved') then
    raise exception 'Unresolved provider reservation requires reconciliation';
  end if;
  cap := case when p_provider='ai' then j.max_ai_usd else j.max_treg_usd end;
  select coalesce(sum(case when status='settled' then actual_usd when status='reserved' then reserved_usd else 0 end),0)
    into used from public.pipeline_job_spend where job_id=p_job and provider=p_provider;
  if used+p_usd>cap then raise exception 'Job max_%_spend',p_provider; end if;
  if parent is not null then
    select case when p_provider='ai' then max_ai_usd else max_treg_usd end into cap from public.pipeline_jobs where id=parent;
    select coalesce(sum(case when s.status='settled' then s.actual_usd when s.status='reserved' then s.reserved_usd else 0 end),0)
      into used from public.pipeline_job_spend s join public.pipeline_jobs c on c.id=s.job_id where c.parent_job_id=parent and s.provider=p_provider;
    if used+p_usd>cap then raise exception 'Job max_%_spend',p_provider; end if;
  end if;
  insert into public.pipeline_job_spend(job_id,provider,operation_key,reserved_usd) values(p_job,p_provider,p_operation,p_usd) returning id into reservation;
  return reservation;
end;
$$;

create function public.settle_pipeline_job_spend(p_job uuid,p_token uuid,p_reservation uuid,p_usd numeric)
returns void language plpgsql set search_path = public as $$
begin
  perform public.require_pipeline_job_claim(p_job,p_token,false);
  if p_usd is null or p_usd<0 or p_usd='NaN'::numeric or p_usd='Infinity'::numeric then raise exception 'Unknown provider charge; reconciliation required'; end if;
  update public.pipeline_job_spend set status='settled',actual_usd=p_usd,settled_at=clock_timestamp()
    where id=p_reservation and job_id=p_job and status='reserved';
  if not found then raise exception 'Reservation is not current'; end if;
end;
$$;

-- Complete the stage log and its checkpoint together. Preceding domain writes are replay-safe
-- upserts/guarded inserts; interruption before this transaction replays the unfinished stage.
create function public.finish_pipeline_job_stage(p_job uuid,p_token uuid,p_run uuid,p_key text,p_stage text,p_company uuid,p_result jsonb)
returns void language plpgsql set search_path = public as $$
begin
  perform public.require_pipeline_job_claim(p_job,p_token);
  update public.pipeline_runs set status='succeeded',finished_at=clock_timestamp(),counts=coalesce(p_result->'counts','{}'),
    requests_made=coalesce((p_result->>'requests')::integer,0), llm_spend_usd=coalesce((p_result->>'llm_spend_usd')::numeric,0),
    treg_spend_usd=coalesce((p_result->>'treg_spend_usd')::numeric,0) where id=p_run and job_id=p_job;
  if not found then raise exception 'Stage run does not belong to job'; end if;
  perform public.checkpoint_pipeline_job(p_job,p_token,p_key,p_stage,'done',p_result,p_company,null);
end;
$$;
revoke all on function public.require_pipeline_job_claim(uuid,uuid,boolean),public.fence_pipeline_job_write(),
  public.begin_pipeline_job_item(uuid,uuid,text),public.reserve_pipeline_job_spend(uuid,uuid,text,text,numeric),
  public.settle_pipeline_job_spend(uuid,uuid,uuid,numeric),public.finish_pipeline_job_stage(uuid,uuid,uuid,text,text,uuid,jsonb) from public,anon,authenticated;
grant execute on function public.require_pipeline_job_claim(uuid,uuid,boolean),public.begin_pipeline_job_item(uuid,uuid,text),
  public.reserve_pipeline_job_spend(uuid,uuid,text,text,numeric),public.settle_pipeline_job_spend(uuid,uuid,uuid,numeric),
  public.finish_pipeline_job_stage(uuid,uuid,uuid,text,text,uuid,jsonb) to service_role;

create function public.close_pipeline_job_stage_logs() returns trigger language plpgsql set search_path = public as $$
begin
  update public.pipeline_runs set status='failed',finished_at=clock_timestamp(),error='Job stopped before this stage completed'
    where job_id=new.id and status='running';
  return new;
end;
$$;
create trigger pipeline_jobs_close_stages after update on public.pipeline_jobs for each row
  when (new.status in ('done','failed','cancelled') and old.status is distinct from new.status)
  execute function public.close_pipeline_job_stage_logs();
revoke all on function public.close_pipeline_job_stage_logs() from public,anon,authenticated;
