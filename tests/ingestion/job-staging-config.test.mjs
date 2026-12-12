import {test} from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {stagingDatabase,jobControlDatabase,workerConfiguration} from '../../src/pipeline/jobs/config.ts';
import {parseJobControl} from '../../src/pipeline/jobs/controls.ts';
import {workPipelineJob} from '../../src/pipeline/jobs/worker.ts';

const staging={PIPELINE_WORKER_MODE:'staging',PIPELINE_STAGING_PROJECT_REF:'staging-fixture',PIPELINE_ALLOW_REMOTE:'staging-fixture',
  PIPELINE_SUPABASE_URL:'https://staging-fixture.supabase.co',PIPELINE_SUPABASE_KEY:'fictional-secret',
  PIPELINE_LLM:'none',PIPELINE_LLM_BUDGET_USD:'0',TREG_BUDGET_USD:'0',TREG_DISABLE_CLI:'1'};

test('remote job controls require explicit staging mode and exact project agreement',()=>{
  assert.throws(()=>jobControlDatabase(staging,false),/Refusing/);
  assert.equal(jobControlDatabase(staging,true).allowRemote,'staging-fixture');
  for(const override of [
    {PIPELINE_STAGING_PROJECT_REF:''},{PIPELINE_ALLOW_REMOTE:''},{PIPELINE_ALLOW_REMOTE:'other'},
    {PIPELINE_SUPABASE_URL:'https://staging-fixture.evil.example'},
    {PIPELINE_SUPABASE_URL:'https://staging-fixture.supabase.co.evil.example'},
    {PIPELINE_SUPABASE_URL:'http://staging-fixture.supabase.co'},
    {PIPELINE_SUPABASE_URL:'https://staging-fixture.supabase.co/rest/v1'},
    {PIPELINE_SUPABASE_URL:'https://staging-fixture.supabase.co?target=other'},
    {PIPELINE_SUPABASE_URL:'https://secret@staging-fixture.supabase.co'},
    {PIPELINE_SUPABASE_URL:'https://staging-fixture.supabase.co:54321'},
    {PIPELINE_SUPABASE_URL:'http://127.0.0.1:54321'},
    {PIPELINE_PRODUCTION_PROJECT_REF:'staging-fixture'},
  ]) assert.throws(()=>stagingDatabase({...staging,...override}));
});

test('local controls and worker preserve local Ollama development',()=>{
  const local={PIPELINE_SUPABASE_URL:'http://127.0.0.1:54321',PIPELINE_SUPABASE_KEY:'local-fixture',PIPELINE_LLM:'ollama'};
  assert.equal(jobControlDatabase(local,false).allowRemote,undefined);
  assert.equal(workerConfiguration(local).hosted,false);
});

test('hosted worker requires explicit hosted AI or none and blocks local treg fallback',()=>{
  assert.equal(workerConfiguration(staging).hosted,true);
  assert.equal(workerConfiguration({...staging,PIPELINE_WORKER_MODE:undefined,GITHUB_ACTIONS:'true'}).hosted,true);
  const invalid=[
    {PIPELINE_WORKER_MODE:'production'},
    {PIPELINE_WORKER_MODE:'local',GITHUB_ACTIONS:'true'},
    {PIPELINE_LLM:undefined},{PIPELINE_LLM:'ollama'},
    {TREG_DISABLE_CLI:undefined},{TREG_DISABLE_CLI:'0'},
    {PIPELINE_LLM_BUDGET_USD:''},{PIPELINE_LLM_BUDGET_USD:'NaN'},
    {TREG_BUDGET_USD:'-1'},{TREG_BUDGET_USD:'Infinity'},
    {TREG_BUDGET_USD:'0.1',TREG_TOKEN:undefined},
  ];
  for(const override of invalid) assert.throws(()=>workerConfiguration({...staging,...override}));
});

test('each hosted AI provider needs its model, credentials, opt-in and valid prices',()=>{
  for(const [provider,key,model] of [['openai','OPENAI_API_KEY','OPENAI_MODEL'],['gemini','GEMINI_API_KEY','GEMINI_MODEL']]) {
    const valid={...staging,PIPELINE_LLM:provider,[key]:'fictional-key',[model]:'fixture-model',PIPELINE_ALLOW_PAID_LLM:'1',
      PIPELINE_LLM_INPUT_USD_PER_MTOK:'1',PIPELINE_LLM_OUTPUT_USD_PER_MTOK:'2'};
    assert.equal(workerConfiguration(valid).hosted,true);
    for(const required of [key,model,'PIPELINE_ALLOW_PAID_LLM','PIPELINE_LLM_INPUT_USD_PER_MTOK','PIPELINE_LLM_OUTPUT_USD_PER_MTOK']) {
      assert.throws(()=>workerConfiguration({...valid,[required]:''}));
    }
    for(const value of ['-1','NaN','Infinity','not-a-price']) assert.throws(()=>workerConfiguration({...valid,PIPELINE_LLM_INPUT_USD_PER_MTOK:value}));
  }
});

test('job parser persists bounded defaults and validates every option before database access',()=>{
  const id=randomUUID();
  const company=parseJobControl(['--staging','create','company',id,'--no-llm','--no-treg']);
  assert.equal(company.company_id,id);
  assert.equal(company.max_companies,1);
  assert.equal(company.max_runtime_seconds,300);
  assert.equal(company.max_ai_usd,0);
  assert.equal(company.max_treg_usd,0);
  assert.equal(company.request.no_llm,true);
  assert.equal(parseJobControl(['create','slice','10','--staging','--max-companies','2']).slice_number,10);
  for(const args of [
    ['create','company','bad-id'],['create','slice','11'],['create','slice','0'],
    ['create','slice','1','--max-companies','0'],['create','slice','1','--max-companies','1.2'],
    ['create','slice','1','--max-runtime','-1'],['create','slice','1','--max-runtime'],
    ['create','slice','1','--max-ai','Infinity'],['create','slice','1','--max-treg','-1'],
    ['create','slice','1','--max-ai',''],['create','slice','1','--max-ai','1','--max-ai','2'],
    ['create','slice','1','--staging','--staging'],['create','slice','1','--no-llm','false'],
    ['status','bad-id'],['cancel',id,'extra'],
  ]) assert.throws(()=>parseJobControl(args));
});

test('invalid hosted config fails before claim or any network access',async()=>{
  const original=globalThis.fetch;let calls=0;
  globalThis.fetch=async()=>{calls++;throw Error('Unexpected network access');};
  try {
    await assert.rejects(workPipelineJob({env:{...staging,PIPELINE_LLM:'ollama'},jobId:randomUUID()}),/Ollama/);
    await assert.rejects(workPipelineJob({env:{...staging,TREG_DISABLE_CLI:undefined}}),/TREG_DISABLE_CLI/);
    assert.equal(calls,0);
  } finally {globalThis.fetch=original;}
});

test('hosted database policy failure happens before any job claim',async()=>{
  const original=globalThis.fetch,calls=[];
  globalThis.fetch=async(input)=>{
    calls.push(String(input));
    return Response.json({message:'Fixture database policy is unavailable'},{status:503});
  };
  try {
    await assert.rejects(workPipelineJob({env:staging,jobId:randomUUID()}),/policy is unavailable/);
    assert.ok(calls.length>0);
    assert.ok(calls.every(url=>url.includes('/pipeline_settings?')));
  } finally {globalThis.fetch=original;}
});

test('the actual staging CLI inserts bounded company jobs into only the approved target (mock transport)',()=>{
  const company=randomUUID(),job=randomUUID();
  const preload=`globalThis.fetch=async(input,init)=>{
    if(String(input)!=='https://staging-fixture.supabase.co/rest/v1/pipeline_jobs?select=id%2Cstatus') throw Error('Wrong target');
    const body=JSON.parse(init.body);
    if(body.company_id!=='${company}' || body.max_companies!==1 || body.max_ai_usd!==0 || body.request.no_llm!==true || body.request.no_treg!==true) throw Error('Wrong job payload');
    return Response.json({id:'${job}',status:'queued'});
  };`;
  const result=spawnSync(process.execPath,['--import',`data:text/javascript,${encodeURIComponent(preload)}`,'scripts/pipeline-job.mjs','--staging','create','company',company,'--no-llm','--no-treg'],
    {cwd:process.cwd(),env:{...process.env,...staging},encoding:'utf8',timeout:10000});
  assert.equal(result.status,0,result.stderr);
  const output=JSON.parse(result.stdout);
  assert.equal(output.id,job);
  assert.equal(output.mode,'staging');
  assert.equal(output.database_target,'staging-fixture.supabase.co');
  assert.doesNotMatch(result.stdout,/fictional-secret/);
});
