import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createServer} from 'node:net';
import {setTimeout as delay} from 'node:timers/promises';
import {readFileSync, mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {answer, factbotComplete, privateTurn} from './answer.mjs';
import {createKbLookup} from './kb.mjs';
import {privateResponder, parseQuestion} from './private-trial.mjs';
import {progressReaction, runPython, stopTurns, toolInstruction, toolReply, turnBudget} from './tool-mode.mjs';

const call={id:'python_1', type:'function', function:{
  name:'run_python', arguments:JSON.stringify({code:'print(42)'})
}};
const calls={finish_reason:'tool_calls', message:{tool_calls:[call]}};
const stop={finish_reason:'stop', message:{content:'Timed out.'}};

test('progress reactions add eyes then clock, are always removed, and stop at shutdown', async t => {
  const rows=[];
  for (const level of ['log','warn']) t.mock.method(console,level,(label,row)=>rows.push({label,...JSON.parse(row)}));
  const calls=[];
  const msg={id:'trigger'};
  const fake=handler=>({react:async (m, emoji, add)=>{
    assert.equal(m, msg);
    calls.push([emoji, add]);
    return handler?.(emoji, add);
  }});
  const start=(site, options)=>progressReaction(site, msg, {
    verify:async()=>true, eyesMs:0, clockMs:1000, turnId:'turn', label:'test reaction', ...options,
  });

  // A fast turn makes no calls.
  await start(fake(), {eyesMs:50, clockMs:50})();
  assert.deepEqual(calls, []);

  // An eyes POST still in flight when cleanup starts is awaited, then removed; a 503 DELETE is retried once.
  const posting=Promise.withResolvers(), release=Promise.withResolvers();
  let deletes=0;
  const slow=start(fake(async (_, add)=>{
    if (add) { posting.resolve(); await release.promise; }
    else if (++deletes===1) throw new Error('HTTP 503');
  }));
  await posting.promise;
  const cleaning=slow();
  calls.push('cleanup');
  release.resolve();
  await cleaning;
  await slow();
  assert.deepEqual(calls, [['eyes',true],'cleanup',['eyes',false],['eyes',false]]);
  assert.deepEqual(slow.state, {added:true, clockAdded:false});

  // Clock follows eyes; a DELETE answered 404 counts as removed.
  calls.length=rows.length=0;
  const both=start(fake((emoji, add)=>{ if (!add && emoji==='clock3') throw new Error('HTTP 404'); }), {clockMs:10});
  await delay(30);
  await both();
  assert.deepEqual(calls.slice(0,2), [['eyes',true],['clock3',true]]);
  assert.deepEqual(calls.slice(2).sort(), [['clock3',false],['eyes',false]]);
  assert.deepEqual(rows.map(r=>[r.label,r.emoji,r.action]).sort(), [
    ['test reaction','clock3','added'],['test reaction','clock3','removed'],
    ['test reaction','eyes','added'],['test reaction','eyes','removed'],
  ]);
  assert.ok(rows.every(r=>r.turnId==='turn' && Number.isInteger(r.elapsedMs)));

  // Failed or refused verification, and an adapter refusal, add nothing.
  calls.length=rows.length=0;
  for (const verify of [async()=>false, async()=>{ throw new Error('HTTP 502'); }]) {
    const unverified=start(fake(), {verify});
    await delay(5);
    await unverified();
  }
  assert.deepEqual(calls, []);
  assert.deepEqual(rows.map(r=>[r.action,r.error]), [['verify_failed','HTTP 502']]);
  const refused=start(fake(()=>false));
  await delay(5);
  await refused();
  assert.deepEqual(calls, [['eyes',true]]);

  // Shutdown removes outstanding reactions, including an add whose POST failed; later turns add none.
  calls.length=0;
  const turns={active:0, live:new Set()};
  const live=start(fake((emoji, add)=>{ if (add) throw new Error('HTTP 500'); }), {turns});
  await delay(5);
  assert.equal(turns.live.size, 1);
  await stopTurns(turns, 100);
  assert.deepEqual(calls, [['eyes',true],['eyes',false]]);
  assert.equal(turns.live.size, 0);
  const late=start(fake(), {turns});
  await delay(5);
  await late();
  await live();
  assert.deepEqual(calls, [['eyes',true],['eyes',false]]);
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
      assert.deepEqual(background.internalReferencePages,[{url:'https://osaidefense.org/',title:'Fixture',body:'Full document'}]);
      assert.equal(background.sources,undefined);
      assert.equal(background.completedPythonRuns,undefined);
    } else {
      assert.equal(wrap.payload.tools,undefined);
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
    react:async()=>{},
    post:async(_,text)=>replies.push(text),
  };
  const lookup=createKbLookup(corpus,factbotComplete,()=>privateTurn.getStore());
  const respond=privateResponder(answer,lookup,{eyesMs:1, toolMs:5000});
  // Point SOCKET-less unavailable worker on first turn to verify unavailable Python logging + eyes + completions + follow-up DM completion.
  await respond(site,{id:'m1',user:'owner',room:'dm',time:10,text:'tool sleep 8s and print random'});
  await privateResponder(answer,lookup)(site,{id:'m2',user:'owner',room:'dm',time:20,text:'SECRET-FOLLOWUP-QUESTION'});
  assert.deepEqual(replies,['Result was 99.','SECRET-FOLLOWUP-REPLY']);

  const labels=records.map(r=>r.label);
  assert.deepEqual(labels,[
    'factbot private kb',
    'factbot private context',
    'factbot tool start',
    'factbot private reaction',
    'factbot tool completion',
    'factbot tool python',
    'factbot tool python',
    'factbot tool completion',
    'factbot tool done',
    'factbot private reaction',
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
  assert.deepEqual(records.filter(r=>r.label==='factbot private reaction').map(r=>[r.turnId,r.emoji,r.action]),
    [[start.turnId,'eyes','added'],[start.turnId,'eyes','removed']]);
  const defaultBudget=turnBudget();
  defaultBudget.close();
  assert.equal(Number((defaultBudget.end-process.hrtime.bigint())/1_000_000_000n),289);
  assert.equal(dmComp.attempt,1);
  assert.equal(dmComp.outputTokens,16);

  const serialized=JSON.stringify(records);
  assert.doesNotMatch(serialized,/secret-openrouter-cred|secret-router-cred|SECRET-URL-TOKEN|SECRET-FOLLOWUP/);
});
