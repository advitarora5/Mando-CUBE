import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {spawnSync} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import yaml from 'js-yaml';

test('manual worker workflow targets staging, serializes duplicate IDs, and leaves a timeout margin',()=>{
  const workflow=yaml.load(readFileSync(new URL('../../.github/workflows/pipeline-worker.yml',import.meta.url),'utf8'));
  assert.deepEqual(Object.keys(workflow.on),['workflow_dispatch']);
  assert.equal(workflow.on.workflow_dispatch.inputs.job_id.required,true);
  assert.deepEqual(workflow.permissions,{contents:'read'});
  assert.equal(workflow.concurrency['cancel-in-progress'],false);
  assert.match(workflow.concurrency.group,/inputs.job_id/);
  const job=workflow.jobs.worker;
  assert.equal(job.environment,'staging');
  const step=job.steps.find(s=>s.id==='execute');
  assert.ok(job['timeout-minutes']>step['timeout-minutes']);
  assert.ok(step['timeout-minutes']*60>3000);
  assert.equal(step.env.PIPELINE_WORKER_MODE,'staging');
  assert.equal(step.env.TREG_DISABLE_CLI,'1');
  assert.match(step.run,/validate-hosted-job\.mjs --job-id "\$JOB_ID"/);
  assert.match(step.run,/pipeline-worker\.mjs --job-id "\$JOB_ID"/);
  assert.doesNotMatch(step.run,/\$\{\{.*inputs/);
  assert.ok(!job.env.PIPELINE_SUPABASE_KEY,'secrets are scoped to the worker step, not npm ci');
});

function preflight(row,{id=randomUUID(),error=false}={}) {
  const preload=`globalThis.fetch=async(input,init)=>{
    if(init.method && init.method!=='GET') throw Error('Preflight must not mutate jobs');
    if(!String(input).startsWith('https://staging-fixture.supabase.co/rest/v1/pipeline_jobs?')) throw Error('Wrong database or unexpected claim');
    return Response.json(${JSON.stringify(error?{message:'fictional private diagnostic'}:row)}, {status:${error?403:200}});
  };`;
  return spawnSync(process.execPath,['--import',`data:text/javascript,${encodeURIComponent(preload)}`,'scripts/validate-hosted-job.mjs','--job-id',id],{
    cwd:process.cwd(),encoding:'utf8',timeout:10000,env:{...process.env,GITHUB_ACTIONS:'true',PIPELINE_WORKER_MODE:'staging',
      PIPELINE_STAGING_PROJECT_REF:'staging-fixture',PIPELINE_ALLOW_REMOTE:'staging-fixture',PIPELINE_PRODUCTION_PROJECT_REF:'production-fixture',
      PIPELINE_SUPABASE_URL:'https://staging-fixture.supabase.co',PIPELINE_SUPABASE_KEY:'fictional-secret',
      PIPELINE_LLM:'none',PIPELINE_LLM_BUDGET_USD:'0',TREG_DISABLE_CLI:'1',TREG_BUDGET_USD:'0'},
  });
}

test('hosted preflight accepts bounded company and slice jobs without claiming them',()=>{
  for(const kind of ['company','slice']) {
    const result=preflight({kind,max_runtime_seconds:3000});
    assert.equal(result.status,0,result.stderr);
    assert.match(result.stdout,/Validated staging job/);
    assert.doesNotMatch(result.stdout,/fictional-secret/);
  }
});

test('hosted preflight rejects missing jobs, full coordinators and oversized runtime budgets',()=>{
  for(const row of [null,{kind:'full',max_runtime_seconds:300},{kind:'company',max_runtime_seconds:3001},
    {kind:'slice',max_runtime_seconds:0},{kind:'slice',max_runtime_seconds:1.5}]) {
    assert.notEqual(preflight(row).status,0);
  }
  assert.notEqual(preflight({kind:'company',max_runtime_seconds:1},{id:'not-a-uuid'}).status,0);
});

test('hosted preflight reports database errors without printing raw private diagnostics',()=>{
  const result=preflight(null,{error:true});
  assert.notEqual(result.status,0);
  assert.match(result.stderr,/Cannot read staging job/);
  assert.doesNotMatch(result.stderr,/fictional private diagnostic|fictional-secret/);
});
