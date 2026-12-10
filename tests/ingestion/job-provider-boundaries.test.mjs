import {test} from 'node:test';
import assert from 'node:assert/strict';
import {OpenAICompatibleProvider} from '../../src/pipeline/llm.ts';

const request={system:'Read evidence',user:'Workday implementation evidence.',schema:{type:'object'}};
const provider=fetchImpl=>new OpenAICompatibleProvider({name:'openai',baseUrl:'https://fixture.example/v1',apiKey:'fictional',model:'fixture',pricePerMTok:{input:1,output:2},fetchImpl});

test('hosted model bounds output and accounts for actual token usage',async()=>{
  let body;
  const model=provider(async(_url,init)=>{
    body=JSON.parse(init.body);
    return Response.json({choices:[{message:{content:'{}'}}],usage:{prompt_tokens:10,completion_tokens:5}});
  });
  const reply=await model.complete(request);
  assert.equal(body.max_tokens,1000);
  assert.equal(reply.cost_usd,0.00002);
  assert.ok(model.worstCaseUsd>=reply.cost_usd);
});

test('oversized model input is rejected before any provider request',async()=>{
  let calls=0;
  const result=await provider(async()=>{calls++;throw Error('must not call');}).complete({...request,user:'x'.repeat(31000)});
  assert.equal(result.ok,false);
  assert.equal(calls,0);
});

test('a provider response without usage does not masquerade as zero spend',async()=>{
  const reply=await provider(async()=>Response.json({choices:[{message:{content:'{}'}}]})).complete(request);
  assert.ok(Number.isNaN(reply.cost_usd));
});
