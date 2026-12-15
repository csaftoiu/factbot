import {test} from 'node:test';
import assert from 'node:assert/strict';
import {setTimeout as delay} from 'node:timers/promises';
import {readFileSync, mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {answer, factbotComplete, privateTurn} from './answer.mjs';
import {createKbLookup} from './kb.mjs';
import {privateResponder, parseQuestion} from './private-trial.mjs';
import {progressReaction, toolInstruction, toolReply, turnBudget} from './tool-mode.mjs';

const call={id:'python_1', type:'function', function:{
  name:'run_python', arguments:JSON.stringify({code:'print(42)'})
}};
const calls={finish_reason:'tool_calls', message:{tool_calls:[call]}};
const stop={finish_reason:'stop', message:{content:'Timed out.'}};

test('a late reaction POST is removed after delivery, while fast or unverified turns leave no reaction', async () => {
  const events=[];
  const started=Promise.withResolvers(), added=Promise.withResolvers();
  let verified=true, deletes=0;
  const site={
    isTrialDM:async()=>verified,
    trialEyes:async (msg, add)=>{
      assert.equal(msg.id, 'trigger');
      if (add) {
        started.resolve();
        await added.promise;
      }
      if (!add && ++deletes === 1) throw new Error('HTTP 503');
      events.push(add?'add':'remove');
    }
  };
  const msg={id:'trigger'};
  await progressReaction(site,msg,0)();
  assert.deepEqual(events,[]);
  const close=progressReaction(site,msg,0);
  await started.promise;
  events.push('delivered');
  const cleanup=close();
  added.resolve();
  await cleanup;
  assert.equal(deletes,2);
  assert.deepEqual(events,['delivered','add','remove']);
  verified=false;
  const unverified=progressReaction(site,msg,0);
  await delay(5);
  await unverified();
  assert.deepEqual(events,['delivered','add','remove']);
});

test('tool mode is standalone, uses active branch sources and is never inherited from a root', async () => {
  const seen=[];
  let verified=false;
  const site={
    me:'bot',
    isTrialDM:async()=>verified,
    trialThread:async()=>({root:{user:'owner',time:1,text:'tool original'}, replies:[]}),
    post:async()=>{}
  };
  const respond=privateResponder(async (...args)=>{seen.push(args); return 'fine';},async()=>['KB']);
  const message=(id,text,root,time=10)=>({id,text,root,time,user:'owner'});
  await respond(site,message('wrong','tool hidden'));
  assert.deepEqual(seen,[]);
  verified=true;
  await respond(site,message('tool','@factbot Tool compute'));
  await respond(site,message('reply','continue','tool',11));
  await respond(site,message('reset','reset main',undefined,12));
  await respond(site,message('maintool','tool compute main',undefined,13));
  assert.equal(seen[0][0],'compute');
  assert.deepEqual(seen[0][4],['KB']);
  assert.ok(seen[0][5].budget);
  assert.equal(seen[1][1][0].text,'tool original');
  assert.equal(seen[1].length,5);
  assert.equal(seen[2][0],'compute main');
  assert.equal(seen[2][4],undefined);
  assert.ok(seen[2][5].budget);
  assert.equal(parseQuestion('toolbox').tool,undefined);
});

test('deadline keeps completed evidence, aborts active Python and blocks late calls', async () => {
  for (const lateCall of [false,true]) {
    const budget=turnBudget(30);
    let executes=0, wraps=0, rounds=0;
    try {
      const result=await toolReply({
        messages:[], wrapMessages:evidence=>[
          {role:'system',content:'Wrap up.'},
          {role:'user',content:JSON.stringify({completedPythonRuns:evidence})},
          {role:'user',content:'Current question'},
        ],
        web:{tools:[{type:'openrouter:web_search'}],max_tool_calls:6}, budget,
        async request(messages, options, signal) {
          if (!options.tools) {
            wraps++;
            assert.deepEqual(options,{});
            assert.equal(signal.aborted,false);
            assert.equal(messages[0].content,'Wrap up.');
            const evidence=JSON.parse(messages[1].content).completedPythonRuns;
            assert.equal(messages.at(-1).content,'Current question');
            assert.deepEqual(evidence, lateCall ? [] : [{code:'print(42)',status:'ok',output:'42'}]);
            return stop;
          }
          rounds++;
          assert.deepEqual(options.tools.map(tool=>tool.type),
            rounds===1 ? ['openrouter:web_search','function'] : ['function']);
          assert.equal(options.max_tool_calls,rounds===1 ? 6 : undefined);
          if (lateCall) await delay(45);
          return {...calls,serverToolCalls:6};
        },
        async execute(code, current) {
          executes++;
          assert.equal(code,'print(42)');
          if (executes===1) return {status:'ok',output:'42'};
          await delay(1000,undefined,{signal:current.signal});
        }
      });
      assert.equal(result,'Timed out.');
      assert.equal(executes,lateCall?0:2);
      assert.equal(wraps,1);
    } finally { budget.close(); }
  }
});

test('Python adds only its feature instructions and deadline wrap uses no tools', async t=>{
  const dir=mkdtempSync(join(tmpdir(),'factbot-tool-'));
  const env={...process.env};
  t.after(()=>{
    for (const key of ['CREDENTIALS_DIRECTORY','AGENT_ROUTER_HOME','AGENT_ROUTER_HOME_KEY']) {
      if (env[key]===undefined) delete process.env[key];
      else process.env[key]=env[key];
    }
    rmSync(dir,{recursive:true});
  });
  writeFileSync(join(dir,'openrouter'),'capped-fixture');
  Object.assign(process.env,{CREDENTIALS_DIRECTORY:dir,AGENT_ROUTER_HOME:'https://router.invalid',
    AGENT_ROUTER_HOME_KEY:'router-fixture'});
  const calls=[];
  let stage;
  t.mock.method(globalThis,'fetch',async (url, opts)=>{
    const payload=JSON.parse(opts.body);
    calls.push({url,payload,authorization:opts.headers.Authorization});
    if (payload.response_format) {
      const name=payload.response_format.json_schema.name;
      if (name==='kb_relevance') {
        if (stage==='gate') await delay(1000,undefined,{signal:opts.signal});
        return Response.json({choices:[{...stop,message:{content:'{"relevant":true}'}}]});
      }
      if (stage==='selection') await delay(1000,undefined,{signal:opts.signal});
      return Response.json({choices:[{...stop,message:{content:'{"ids":[1]}'}}]});
    }
    return Response.json(url.endsWith('/used')?{}:{
      choices:[{...stop,message:{content:'See example.com/help.'}}],usage:{prompt_tokens:7,completion_tokens:3,cost:0.01}
    });
  });
  const corpus=[{
    url:'https://osaidefense.org/',
    title:'Fixture',
    catalog:'Foundational overview',
    excerpt:'Selection test',
    body:'Full document',
  }];
  for (stage of ['gate','selection','complete']) {
    calls.length=0;
    const reply=[];
    const respond=privateResponder(
      answer,
      createKbLookup(corpus,factbotComplete,()=>privateTurn.getStore()),
      {toolMs:stage==='complete'?1000:25}
    );
    await respond({
      isTrialDM:async()=>true, post:async (_,text)=>reply.push(text)
    },{id:'dm',text:'tool test',user:'owner',time:10});
    assert.deepEqual(reply,['See [example](https://example.com/help).']);
    const [wrap,report]=calls.slice(-2);
    assert.equal(wrap.authorization,'Bearer capped-fixture');
    assert.equal(wrap.payload.messages[2].content,'test');
    const base=readFileSync(new URL('./factbot.txt',import.meta.url),'utf8');
    assert.ok(wrap.payload.messages[0].content.startsWith(base));
    const addon=wrap.payload.messages[0].content.slice(base.length);
    const background=JSON.parse(wrap.payload.messages[1].content);
    if (stage==='complete') {
      assert.ok(wrap.payload.tools.some(tool=>tool.function?.name==='run_python'));
      assert.equal(addon,toolInstruction());
      assert.deepEqual(background.sources,[{url:'https://osaidefense.org/',title:'Fixture',body:'Full document'}]);
      assert.equal(background.completedPythonRuns,undefined);
    } else {
      assert.equal(wrap.payload.tools,undefined);
      assert.match(addon,/Stop research/);
      assert.doesNotMatch(addon,/run Python|two short sentences/);
      assert.deepEqual(background.completedPythonRuns,[]);
      assert.equal(background.sources,undefined);
    }
    assert.equal(report.payload.account_id,'openrouter:factbot');
    assert.equal(report.payload.cost_usd,0.01);
    if (stage==='gate') {
      assert.equal(calls.length,4);
      assert.equal(calls[1].payload.kind,'kb-gate');
      assert.equal(calls[1].payload.ok,false);
    } else if (stage==='selection') {
      assert.equal(calls.length,6);
      assert.equal(calls[1].payload.kind,'kb-gate');
      assert.equal(calls[1].payload.ok,true);
      assert.equal(calls[3].payload.kind,'source-selection');
      assert.equal(calls[3].payload.ok,false);
    } else {
      assert.equal(calls.length,6);
    }
  }
});
