import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createServer} from 'node:net';
import {setTimeout as delay} from 'node:timers/promises';
import {readFileSync, mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {answer, contextPrompt, factbotComplete, privateTurn} from './answer.mjs';
import {createKbLookup} from './kb.mjs';
import {privateResponder, parseQuestion} from './private-trial.mjs';
import {progressReaction, runPython, toolInstruction, toolReply, turnBudget} from './tool-mode.mjs';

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
      assert.equal(addon,contextPrompt+toolInstruction());
      assert.deepEqual(background.internalReferencePages,[{url:'https://osaidefense.org/',title:'Fixture',body:'Full document'}]);
      assert.equal(background.sources,undefined);
      assert.equal(background.completedPythonRuns,undefined);
    } else {
      assert.equal(wrap.payload.tools,undefined);
      assert.ok(addon.startsWith(contextPrompt));
      assert.match(addon,/Stop research/);
      assert.doesNotMatch(addon,/run Python|two short sentences|supplied evidence/);
      assert.deepEqual(background.completedPythonRuns,[]);
      assert.equal(background.internalReferencePages,undefined);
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

test('tool mode logs start, completions, exact Python code and output, HTTP targets, eyes and turn summary', async t=>{
  const dir=mkdtempSync(join(tmpdir(),'factbot-toollog-'));
  const sockPath=join(dir,'python.sock');
  const env={...process.env};
  const server=createServer(peer=>{
    let buf='';
    peer.on('data',chunk=>{
      buf+=chunk;
      const nl=buf.indexOf('\n');
      if (nl<0) return;
      const frame=JSON.parse(buf.slice(0,nl));
      buf='';
      if (frame.code!==undefined) {
        peer.write(JSON.stringify({
          type:'http',method:'GET',
          url:'https://95.217.200.110/probe?token=SECRET-URL-TOKEN&mode=1',
          body:'',contentType:null,
        })+'\n');
      } else {
        assert.match(frame.error,/public IPv4/);
        peer.end(JSON.stringify({status:'ok',output:'ran:'+frame.error.slice(0,6)+'\n'}));
      }
    });
  });
  await new Promise(resolve=>server.listen(sockPath,resolve));
  t.after(async ()=>{
    await new Promise(resolve=>server.close(resolve));
    for (const key of ['CREDENTIALS_DIRECTORY','AGENT_ROUTER_HOME','AGENT_ROUTER_HOME_KEY','FACTBOT_SANDBOX_BLOCKED_IPS']) {
      if (env[key]===undefined) delete process.env[key];
      else process.env[key]=env[key];
    }
    rmSync(dir,{recursive:true});
  });
  writeFileSync(join(dir,'openrouter'),'secret-openrouter-cred');
  Object.assign(process.env,{
    CREDENTIALS_DIRECTORY:dir,
    AGENT_ROUTER_HOME:'https://router.invalid',
    AGENT_ROUTER_HOME_KEY:'secret-router-cred',
    FACTBOT_SANDBOX_BLOCKED_IPS:'95.217.200.110',
  });

  const records=[];
  for (const level of ['log','warn']) t.mock.method(console,level,(label,row)=>{
    if (typeof label==='string' && label.startsWith('factbot ')) {
      records.push({level,label,...JSON.parse(row)});
    }
  });

  let modelRound=0;
  t.mock.method(globalThis,'fetch',async (url, opts)=>{
    if (String(url).endsWith('/used')) return Response.json({});
    const payload=JSON.parse(opts.body);
    if (payload.response_format)
      return Response.json({choices:[{finish_reason:'stop',message:{content:'{"relevant":false}'}}]});
    modelRound++;
    if (modelRound===1) {
      await delay(15);
      return Response.json({
        id:'gen-round-0',
        choices:[{finish_reason:'tool_calls',native_finish_reason:'tool_calls',message:{
          content:'Checking in Python.',
          tool_calls:[
            {id:'call_py1',type:'function',function:{name:'run_python',arguments:JSON.stringify({code:'import random\nprint(99)'})}},
            {id:'call_bad',type:'function',function:{name:'unknown_tool',arguments:'{}'}},
          ],
        }}],
        usage:{prompt_tokens:120,completion_tokens:40,cost:0.0002,
          prompt_tokens_details:{cached_tokens:64},
          completion_tokens_details:{reasoning_tokens:18},
          server_tool_use_details:{tool_calls_requested:1}},
      });
    }
    if (modelRound===2) {
      return Response.json({
        id:'gen-round-1',
        choices:[{finish_reason:'stop',native_finish_reason:'stop',message:{content:'Result was 99.'}}],
        usage:{prompt_tokens:180,completion_tokens:12,cost:0.0001},
      });
    }
    return Response.json({
      id:'gen-dm-followup',
      choices:[{finish_reason:'stop',native_finish_reason:'stop',message:{content:'SECRET-FOLLOWUP-REPLY'}}],
      usage:{prompt_tokens:210,completion_tokens:16,cost:0.00015},
    });
  });

  const corpus=[{url:'https://osaidefense.org/',title:'Home',catalog:'Home',excerpt:'Ex',body:'Body'}];
  const directBudget=turnBudget(2000);
  try {
    const meta={turnId:'direct-turn',round:0,run:1,httpCalls:0};
    const out=await runPython('print(1)',directBudget,sockPath,meta);
    assert.equal(out.status,'ok');
    assert.equal(meta.httpCalls,1);
  } finally { directBudget.close(); }
  const httpLog=records.find(r=>r.label==='factbot tool http');
  assert.equal(httpLog.url,'https://95.217.200.110/probe');
  assert.deepEqual(httpLog.queryKeys,['token','mode']);
  assert.equal(httpLog.outcome,'error');

  records.length=0;
  const replies=[];
  const site={
    me:'bot',
    isTrialDM:async()=>true,
    trialEyes:async()=>{},
    post:async(_,text)=>replies.push(text),
  };
  const respond=privateResponder(
    answer,
    createKbLookup(corpus,factbotComplete,()=>privateTurn.getStore()),
    {eyesMs:1, toolMs:5000}
  );
  // Point SOCKET-less unavailable worker on first turn to verify unavailable Python logging + eyes + completions + follow-up DM completion.
  await respond(site,{id:'m1',user:'owner',room:'dm',time:10,text:'tool sleep 8s and print random'});
  await respond(site,{id:'m2',user:'owner',room:'dm',time:20,text:'SECRET-FOLLOWUP-QUESTION'});
  assert.deepEqual(replies,['Result was 99.','SECRET-FOLLOWUP-REPLY']);

  const labels=records.map(r=>r.label);
  assert.deepEqual(labels,[
    'factbot private kb',
    'factbot private context',
    'factbot tool start',
    'factbot tool eyes',
    'factbot tool completion',
    'factbot tool python',
    'factbot tool python',
    'factbot tool completion',
    'factbot tool done',
    'factbot tool eyes',
    'factbot tool turn',
    'factbot private kb',
    'factbot private context',
    'factbot dm completion',
  ]);
  const start=records.find(r=>r.label==='factbot tool start');
  const pyCalls=records.filter(r=>r.label==='factbot tool python');
  const comps=records.filter(r=>r.label==='factbot tool completion');
  const done=records.find(r=>r.label==='factbot tool done');
  const turnRec=records.find(r=>r.label==='factbot tool turn');
  const dmComp=records.find(r=>r.label==='factbot dm completion');

  assert.equal(start.question,'sleep 8s and print random');
  assert.equal(comps[0].turnId,start.turnId);
  assert.equal(comps[0].round,0);
  assert.deepEqual(comps[0].toolNames,['run_python','unknown_tool']);
  assert.equal(comps[0].reasoningTokens,18);
  assert.equal(comps[0].assistantText,'Checking in Python.');
  assert.equal(pyCalls[0].run,1);
  assert.equal(pyCalls[0].code,'import random\nprint(99)');
  assert.equal(pyCalls[1].status,'rejected');
  assert.equal(pyCalls[1].reason,'unknown_tool');
  assert.equal(done.turnId,start.turnId);
  assert.equal(done.rounds,2);
  assert.equal(done.pythonRuns,1);
  assert.equal(done.serverToolCalls,1);
  assert.equal(done.reply,'Result was 99.');
  assert.equal(turnRec.turnId,start.turnId);
  assert.equal(turnRec.eyesAdded,true);
  assert.equal(turnRec.delivered,true);
  assert.equal(dmComp.attempt,1);
  assert.equal(dmComp.outputTokens,16);

  const serialized=JSON.stringify(records);
  assert.doesNotMatch(serialized,/secret-openrouter-cred|secret-router-cred|SECRET-URL-TOKEN|SECRET-FOLLOWUP/);
});
