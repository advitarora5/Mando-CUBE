import { assertAllowedTarget } from '../store/supabase.ts';

function required(env: NodeJS.ProcessEnv, name: string): string {
  const value=env[name]?.trim();
  if (!value) throw Error(`Set ${name}`);
  return value;
}
function amount(env: NodeJS.ProcessEnv,name: string): number {
  const value=Number(required(env,name));
  if (!Number.isFinite(value) || value<0) throw Error(`${name} must be a finite nonnegative number`);
  return value;
}

export function stagingDatabase(env: NodeJS.ProcessEnv): {url:string;key:string;allowRemote:string} {
  const ref=required(env,'PIPELINE_STAGING_PROJECT_REF');
  if (!/^[a-z0-9-]+$/.test(ref)) throw Error('Invalid PIPELINE_STAGING_PROJECT_REF');
  if (required(env,'PIPELINE_ALLOW_REMOTE')!==ref) throw Error('PIPELINE_ALLOW_REMOTE must match PIPELINE_STAGING_PROJECT_REF');
  let parsed: URL;
  try { parsed=new URL(required(env,'PIPELINE_SUPABASE_URL')); }
  catch { throw Error('Invalid staging PIPELINE_SUPABASE_URL'); }
  if (parsed.protocol!=='https:' || parsed.hostname!==`${ref}.supabase.co` || parsed.port || parsed.username || parsed.password || parsed.search || parsed.hash || parsed.pathname!=='/')
    throw Error('Staging database must be the exact approved HTTPS Supabase project origin');
  if (env.PIPELINE_PRODUCTION_PROJECT_REF?.trim()===ref) throw Error('Staging project cannot match PIPELINE_PRODUCTION_PROJECT_REF');
  return {url:parsed.origin,key:required(env,'PIPELINE_SUPABASE_KEY'),allowRemote:ref};
}

export function jobControlDatabase(env: NodeJS.ProcessEnv,staging: boolean) {
  if (staging) return stagingDatabase(env);
  const url=required(env,'PIPELINE_SUPABASE_URL'),key=required(env,'PIPELINE_SUPABASE_KEY');
  assertAllowedTarget(url,undefined);
  return {url,key,allowRemote:undefined};
}

// Called before constructing a repository/claiming a job. GitHub Actions cannot opt back into local mode.
export function workerConfiguration(env: NodeJS.ProcessEnv) {
  const mode=env.PIPELINE_WORKER_MODE??(env.GITHUB_ACTIONS==='true'?'staging':'local');
  if (!['local','staging'].includes(mode)) throw Error('PIPELINE_WORKER_MODE must be local or staging');
  if (env.GITHUB_ACTIONS==='true' && mode!=='staging') throw Error('GitHub Actions requires staging worker mode');
  if (mode==='local') {
    const url=required(env,'PIPELINE_SUPABASE_URL'),key=required(env,'PIPELINE_SUPABASE_KEY');
    // Existing explicit remote allowance remains available to programmatic/local worker callers.
    assertAllowedTarget(url,env.PIPELINE_ALLOW_REMOTE);
    return {url,key,allowRemote:env.PIPELINE_ALLOW_REMOTE,hosted:false};
  }
  const database=stagingDatabase(env);
  const provider=required(env,'PIPELINE_LLM').toLowerCase();
  if (!['none','openai','gemini'].includes(provider)) throw Error('Hosted PIPELINE_LLM must be none, openai, or gemini; Ollama is local-only');
  amount(env,'PIPELINE_LLM_BUDGET_USD');
  const tregCap=amount(env,'TREG_BUDGET_USD');
  if (provider!=='none') {
    if (env.PIPELINE_ALLOW_PAID_LLM!=='1') throw Error('Hosted AI requires PIPELINE_ALLOW_PAID_LLM=1');
    required(env,provider==='openai'?'OPENAI_API_KEY':'GEMINI_API_KEY');
    required(env,provider==='openai'?'OPENAI_MODEL':'GEMINI_MODEL');
    amount(env,'PIPELINE_LLM_INPUT_USD_PER_MTOK');
    amount(env,'PIPELINE_LLM_OUTPUT_USD_PER_MTOK');
  }
  if (env.TREG_DISABLE_CLI!=='1') throw Error('Hosted worker requires TREG_DISABLE_CLI=1');
  if (tregCap>0) required(env,'TREG_TOKEN');
  return {...database,hosted:true};
}
