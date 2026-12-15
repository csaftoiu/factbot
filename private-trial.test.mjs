import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {factbot, mattermost} from './chat.mjs';
import {answer, contextPrompt, factbotComplete, privateTurn} from './answer.mjs';
import {privateResponder, parseQuestion} from './private-trial.mjs';
import {createKbLookup, loadCorpus} from './kb.mjs';

test('only the configured Rocky D pair can reach lookup, reset, or reply', async t=>{
  const bot='z'.repeat(26), user='a'.repeat(26), outsider='b'.repeat(26);
  const dm='d'.repeat(26), web='w'.repeat(26), general='g'.repeat(26);
  const pair=[user,bot].join('__');
  let channel, members, reads=0;
  const roomPosts=[], posts=[], lookups=[], payloads=[];
  const selected=[{url:'https://osaidefense.org/principles/',title:'Principles',body:'Policy sample'}];
  const respond=privateResponder(async (...args)=>{
    payloads.push(args);
    if (args[0]==='move') members=[user,outsider];
    return 'answer';
  }, async (q, ctx)=>{
    lookups.push([q, ctx.channel.length, ctx.thread.length]);
    if (q==='fail') throw new Error('test secret');
    return q==='unrelated' ? [] : selected;
  });
  assert.throws(()=>factbot('fixture',bot,web,general,{userId:bot,respond}),/configuration/);
  const rocky=factbot('fixture',bot,web,general,{userId:user,respond});
  const disabled=factbot('fixture',bot,web,general);
  const another=mattermost('fixture','https://mm.osaid.io');
  t.mock.method(globalThis,'fetch',async (url, opts)=>{
    const parsed=new URL(url);
    const path=parsed.pathname.replace('/api/v4/','');
    if (path==='users/login') return Response.json({id:bot},{headers:{Token:'session'}});
    if (path==='users/me') return Response.json({id:bot,username:'factbot',roles:'system_user'});
    if (path==='teams/name/osai') return Response.json({id:'team'});
    if (path==='teams/team/channels/name/web') return Response.json({id:web,team_id:'team',type:'O'});
    if (path==='teams/team/channels/name/town-square') return Response.json({id:general,team_id:'team',type:'O'});
    if ([web,general].some(id=>path==='channels/'+id+'/members/me')) return Response.json({user_id:bot});
    if (path==='channels/'+dm) { reads++; return Response.json(channel); }
    if (path==='channels/'+dm+'/members') {
      assert.equal(parsed.search,'?page=0&per_page=3');
      return Response.json(members.map(user_id=>({channel_id:dm,user_id})));
    }
    if (path==='channels/'+dm+'/posts') return Response.json({posts:roomPosts});
    assert.equal(path,'posts','No cross-room request is permitted');
    posts.push(JSON.parse(opts.body));
    return Response.json({});
  });
  for (const site of [rocky,disabled]) {
    await site.login();
    await site.event({seq_reply:1,status:'OK'},()=>{},()=>{},()=>{});
  }
  another.me=bot;
  const sentPublic=[];
  const send=(site,text,type='D',extra={})=>site.event({event:'posted',data:{channel_type:type,
    post:JSON.stringify({id:(200+send.n).toString().padStart(26,'0'),create_at:100+send.n++,
      user_id:user,channel_id:dm,message:text,...extra})}},()=>{},
    (_,msg)=>sentPublic.push(msg),()=>{});
  send.n=0;
  channel={id:dm,type:'D',name:pair,team_id:'',delete_at:0};
  members=[bot,user];
  for (const site of [disabled,another]) await send(site,'hidden');
  for (const type of ['G','P']) await send(rocky,'hidden',type);
  for (const extra of [{user_id:outsider},{edit_at:1},{delete_at:1},{props:{from_webhook:true}}])
    await send(rocky,'hidden','D',extra);
  assert.equal(reads,0);
  await send(rocky,'main @factbot public','O',{channel_id:web});
  assert.equal(sentPublic[0].text,'main @factbot public');
  for (const invalid of [{type:'G'}, {name:[bot,user].join('__')}, {team_id:'team'}, {delete_at:1}]) {
    const original=channel;
    channel={...channel,...invalid};
    await send(rocky,'hidden');
    channel=original;
  }
  members=[user,bot,outsider];
  await send(rocky,'hidden');
  members=[user,user];
  await send(rocky,'hidden');
  members=[bot,user];
  assert.deepEqual(lookups,[]);
  assert.deepEqual(posts,[]);

  await send(rocky,'related');
  await send(rocky,'unrelated');
  await send(rocky,'fail');
  await send(rocky,'@FACTBOT Reset Main.');
  await send(rocky,'baseline');
  await send(rocky,'reset kb');
  await send(rocky,'after kb reset');
  await send(rocky,'reset main');
  await send(rocky,'move');

  assert.deepEqual(lookups,[['related',0,0],['unrelated',0,0],['fail',0,0],['after kb reset',0,0]]);
  assert.deepEqual(payloads,[
    ['related',[],[],'factbot',selected],
    ['unrelated',[],[],'factbot',[]],
    ['baseline',[],[],'factbot'],
    ['after kb reset',[],[],'factbot',selected],
    ['move',[],[],'factbot'],
  ]);
  assert.equal(posts.length,8);
  assert(posts.every(p=>p.channel_id===dm));
  assert.match(posts[2].message,/couldn’t look up OSAI Defense sources/);
  assert.doesNotMatch(posts[2].message,/test secret/);
  assert.equal(posts[3].message,'Reset to main.');
  assert.equal(posts[5].message,'Reset to kb.');
  assert.equal(posts[7].message,'Reset to main.');

  assert.deepEqual(parseQuestion('main question'),{question:'main question'});
  assert.deepEqual(parseQuestion('osaid question'),{question:'osaid question'});
  assert.deepEqual(parseQuestion('reset password?'),{question:'reset password?'});
  assert.deepEqual(parseQuestion('reset'),{invalidReset:true,question:''});
  assert.deepEqual(parseQuestion('“reset kb”'),{reset:'kb',question:''});
  assert.deepEqual(parseQuestion('@factbot: reset main!'),{reset:'main',question:''});
});

test('KB lookup runs relevance gate then prefix-cached Haiku catalog selection, passing full docs with URLs and visibility framing without altering main', async t=>{
  t.mock.timers.enable({apis:['Date'],now:Date.UTC(2026,11,15,12,30,45)});
  const dir=mkdtempSync(tmpdir()+'/factbot-kb-');
  t.after(()=>rmSync(dir,{recursive:true}));
  writeFileSync(dir+'/openrouter','dedicated');
  const corpusPath=dir+'/corpus.json';
  const docs=[
    {
      url:'https://osaidefense.org/',
      title:'AI shouldn’t spy on you.',
      catalog:'Homepage: open-source AI advocacy, infrastructure capture, spying/lying/sabotage risks',
      excerpt:'Argues AI should not spy, lie, or sabotage work and open models prevent lock-in.',
      body:'Full homepage body with exact late detail A.',
    },
    {
      url:'https://osaidefense.org/principles/',
      title:'A policy framework to keep AI open.',
      catalog:'Eight policy principles on open-weight AI, maintainer liability, safety, and capture',
      excerpt:'Eight principles protecting open weights and volunteer maintainers.',
      body:'Full principles body with exact late detail B.',
    },
  ];
  writeFileSync(corpusPath,JSON.stringify({version:3,documents:docs}));
  assert.deepEqual(loadCorpus(corpusPath),docs);
  writeFileSync(dir+'/bad.json',JSON.stringify({version:2,documents:docs}));
  assert.throws(()=>loadCorpus(dir+'/bad.json'),/Invalid corpus/);

  t.mock.property(process,'env',{...process.env,CREDENTIALS_DIRECTORY:dir,
    AGENT_ROUTER_HOME:'https://usage.invalid',AGENT_ROUTER_HOME_KEY:'fixture'});

  const captured=[], usage=[];
  let gateAnswer=true;
  let pickedIds=[2,1,2];
  const rawOutput='See [Eight Principles](https://osaidefense.org/principles/), osaidefense.org/, and forum.osaidefense.org/posts/a.';
  const expectedOutput='See [Eight Principles](https://osaidefense.org/principles/), [osaidefense](https://osaidefense.org/), and [forum osaidefense](https://forum.osaidefense.org/posts/a).';

  t.mock.method(globalThis,'fetch',async (url,opts)=>{
    const payload=JSON.parse(opts.body);
    if (url==='https://usage.invalid/used') { usage.push(payload); return Response.json({}); }
    assert.equal(url,'https://openrouter.ai/api/v1/chat/completions');
    assert.equal(opts.headers.Authorization,'Bearer dedicated');
    captured.push(payload);
    if (payload.response_format) {
      const name=payload.response_format.json_schema.name;
      const content=name==='kb_relevance' ? JSON.stringify({relevant:gateAnswer}) : JSON.stringify({ids:pickedIds});
      return Response.json({choices:[{finish_reason:'stop',message:{content}}],
        usage:{prompt_tokens:120,prompt_tokens_details:{cached_tokens:100},completion_tokens:8,cost:0.0002}});
    }
    return Response.json({choices:[{finish_reason:'stop',message:{content:rawOutput}}],
      usage:{prompt_tokens:300,completion_tokens:25,cost:0.002}});
  });

  const lookup=createKbLookup(docs,factbotComplete,()=>privateTurn.getStore());
  const channel=[{speaker:'asker',time:'2026-12-15T12:30:00.000Z',text:'Earlier turn'}];
  const thread=[{speaker:'bot',time:'2026-12-15T12:30:10.000Z',text:'Earlier thread reply'}];

  // Baseline main call
  const mainReply=await answer('question',thread,channel,'factbot');
  assert.equal(mainReply,expectedOutput);

  // Relevant KB turn: gate -> catalog selection -> main prompt with {url, title, body}
  const selected=await lookup('question',{thread,channel});
  assert.deepEqual(selected,[
    {url:docs[1].url,title:docs[1].title,body:docs[1].body},
    {url:docs[0].url,title:docs[0].title,body:docs[0].body},
  ]);
  const kbReply=await answer('question',thread,channel,'factbot',selected);
  assert.equal(kbReply,expectedOutput);
  assert.match(kbReply,/https:\/\/osaidefense\.org\/principles\//);

  // Gated-out KB turn: 1 gate call, 0 catalog calls, answer payload byte-for-byte identical to main!
  gateAnswer=false;
  const gatedSelected=await lookup('unrelated',{thread,channel});
  assert.deepEqual(gatedSelected,[]);
  const gatedReply=await answer('question',thread,channel,'factbot',gatedSelected);
  assert.equal(gatedReply,expectedOutput);

  // Invalid ID rejected loudly
  gateAnswer=true;
  pickedIds=[99];
  await assert.rejects(lookup('bad id',{thread,channel}),/Invalid source IDs/);

  const [mainReq, gate1, sel1, kbAnsReq, gate2, gatedAnsReq]=captured;
  const basePrompt=readFileSync(new URL('./factbot.txt',import.meta.url),'utf8');
  assert.equal(mainReq.messages[0].content,basePrompt);
  assert.equal(kbAnsReq.messages[0].content,basePrompt+contextPrompt);
  assert.equal(gatedAnsReq.messages[0].content,basePrompt+contextPrompt);
  assert.deepEqual({
    ...gatedAnsReq,
    messages:[{role:'system',content:basePrompt},...gatedAnsReq.messages.slice(1)],
  },mainReq);

  assert.deepEqual(JSON.parse(gate1.messages[1].content),{background:{channel,thread},question:'question'});
  assert.deepEqual(JSON.parse(sel1.messages[1].content),{
    catalog:docs.map(({url,title,catalog,excerpt},i)=>({id:i+1,url,title,catalog,excerpt}))
  });
  assert.deepEqual(JSON.parse(sel1.messages[2].content),{background:{channel,thread},question:'question'});

  assert.equal(JSON.parse(mainReq.messages[1].content).sources,undefined);
  assert.equal(JSON.parse(mainReq.messages[1].content).internalReferencePages,undefined);
  assert.deepEqual(JSON.parse(kbAnsReq.messages[1].content),{
    ...JSON.parse(mainReq.messages[1].content),
    internalReferencePages:[
      {url:docs[1].url,title:docs[1].title,body:docs[1].body},
      {url:docs[0].url,title:docs[0].title,body:docs[0].body},
    ],
  });
  assert.deepEqual(kbAnsReq.plugins,[{id:'context-compression',enabled:false}]);
  assert.equal(gatedAnsReq.plugins,undefined);
  assert.deepEqual(kbAnsReq.tools,mainReq.tools);
  assert.equal(kbAnsReq.max_tool_calls,6);
  assert.equal(gate2.response_format.json_schema.name,'kb_relevance');

  assert.deepEqual(usage.map(({kind,ok})=>[kind,ok]),[
    ['answer',true],['kb-gate',true],['source-selection',true],['answer',true],
    ['kb-gate',true],['answer',true],['kb-gate',true],['source-selection',false],
  ]);
});

test('DM keeps channel and thread context like a channel, never crosses most recent reset, and recovers reset state across restarts', async t=>{
  const id=ch=>ch.repeat(26);
  const bot=id('z'), user=id('a'), room=id('d'), web=id('w'), general=id('g');
  const rootOld=id('r'), rootNew=id('s'), badRoot=id('t');
  const roomHistory=[];
  const threadMap=new Map([
    [badRoot,[{id:badRoot,message:'not a root',user_id:user,create_at:5,root_id:rootOld,channel_id:room}]],
  ]);
  const calls=[], lookups=[], sent=[];
  const selected=[{url:'https://osaidefense.org/',title:'Home',body:'Home body'}];

  const makeSite=(floor=10)=>{
    const respond=privateResponder(
      async (...args)=>{ calls.push(args); return 'reply-'+calls.length; },
      async (q, ctx)=>{ lookups.push([q, ctx.channel.map(p=>p.text), ctx.thread.map(p=>p.text)]); return selected; },
      {resetFloor:floor}
    );
    return factbot('fixture',bot,web,general,{userId:user,respond});
  };

  let postSeq=1;
  const recordPost=(p)=>{
    roomHistory.push(p);
    if (p.root_id) {
      const list=threadMap.get(p.root_id)??[];
      list.push(p);
      threadMap.set(p.root_id,list);
    } else {
      threadMap.set(p.id,[p]);
    }
  };

  // Pre-floor stale post (time=5 < resetFloor=10): must never appear!
  recordPost({id:id('0'),message:'stale pre-deploy message',user_id:user,create_at:5,root_id:'',channel_id:room});
  recordPost({id:rootOld,message:'pre-reset thread root',user_id:user,create_at:20,root_id:'',channel_id:room});
  recordPost({id:id('1'),message:'pre-reset thread bot reply',user_id:bot,create_at:25,root_id:rootOld,channel_id:room});

  let nowTime=30;
  t.mock.method(globalThis,'fetch',async (url,{body})=>{
    const parsed=new URL(url);
    const path=parsed.pathname.replace('/api/v4/','');
    if (path==='users/login') return Response.json({id:bot},{headers:{Token:'session'}});
    if (path==='users/me') return Response.json({id:bot,username:'factbot',roles:'system_user'});
    if (path==='teams/name/osai') return Response.json({id:'team'});
    if (path==='teams/team/channels/name/web') return Response.json({id:web,team_id:'team',type:'O'});
    if (path==='teams/team/channels/name/town-square') return Response.json({id:general,team_id:'team',type:'O'});
    if (path===`channels/${web}/members/me` || path===`channels/${general}/members/me`)
      return Response.json({user_id:bot});
    if (path===`channels/${room}`)
      return Response.json({id:room,type:'D',name:[user,bot].join('__'),team_id:'',delete_at:0});
    if (path===`channels/${room}/members`)
      return Response.json([user,bot].map(user_id=>({channel_id:room,user_id})));
    if (path===`channels/${room}/posts`) {
      const before=parsed.searchParams.get('before');
      const target=roomHistory.find(p=>p.id===before);
      const cutoff=target ? target.create_at : Infinity;
      const subset=roomHistory.filter(p=>p.id!==before && p.create_at<=cutoff);
      return Response.json({posts:Object.fromEntries(subset.map(p=>[p.id,p]))});
    }
    const th=path.match(/^posts\/([a-z0-9]{26})\/thread$/);
    if (th) {
      const rows=threadMap.get(th[1])??[];
      return Response.json({posts:Object.fromEntries(rows.map(r=>[r.id,r]))});
    }
    assert.equal(path,'posts');
    const out=JSON.parse(body);
    sent.push(out);
    recordPost({
      id:(900+(postSeq++)).toString().padStart(26,'0'),
      message:out.message,
      user_id:bot,
      create_at:nowTime+1,
      root_id:out.root_id??'',
      channel_id:room,
    });
    return Response.json({});
  });

  let site=makeSite(10);
  await site.login();
  await site.event({seq_reply:1,status:'OK'},()=>{},()=>{},()=>{});

  const send=async (text, time, root_id='')=>{
    nowTime=time;
    const p={
      id:(500+(postSeq++)).toString().padStart(26,'0'),
      message:text,user_id:user,create_at:time,root_id,channel_id:room,
    };
    recordPost(p);
    await site.event({event:'posted',data:{channel_type:'D',post:JSON.stringify(p)}},()=>{},
      ()=>assert.fail('public responder called'),()=>{});
    return p.id;
  };

  // 1. Default kb branch sees post-floor top-level history (rootOld at t=20), NOT stale t=5
  await send('first kb question', 30);
  await send('follow up in channel', 40);
  assert.deepEqual(lookups,[
    ['first kb question',['pre-reset thread root'],[]],
    ['follow up in channel',['pre-reset thread root','first kb question','reply-1'],[]],
  ]);

  // 2. reset main wipes all earlier channel AND thread context
  await send('reset main', 50);
  assert.equal(sent.at(-1).message,'Reset to main.');

  await send('main turn 1', 60);
  await send('main turn 2', 70);
  // Replying inside pre-reset thread rootOld after reset main drops pre-reset root & replies!
  await send('reply in old thread after reset', 80, rootOld);
  // New thread after reset keeps its own root & replies + channel history
  recordPost({id:rootNew,message:'new thread root',user_id:user,create_at:85,root_id:'',channel_id:room});
  await send('reply in new thread', 90, rootNew);
  // Invalid root is ignored cleanly
  await send('bad root reply', 95, badRoot);

  // 3. Simulate service restart: brand-new site/responder recovers 'main' mode & t=50 reset boundary from history!
  site=makeSite(10);
  await site.login();
  await site.event({seq_reply:1,status:'OK'},()=>{},()=>{},()=>{});
  await send('after restart still on main', 100);

  // 4. reset kb switches back to kb and hides all main turns!
  await send('reset kb', 110);
  assert.equal(sent.at(-1).message,'Reset to kb.');
  await send('fresh kb after reset', 120);

  // Verify lookups only ran on kb turns, and post-reset kb had completely clean context
  assert.equal(lookups.length,3);
  assert.deepEqual(lookups[2],['fresh kb after reset',[],[]]);

  // Verify main turns saw only post-reset (t > 50) context and zero control messages
  const simplified=calls.map(([q,th,ch,_h,srcs])=>({
    q,
    th:th.map(p=>[p.speaker,p.text]),
    ch:ch.map(p=>[p.speaker,p.text]),
    kb:srcs!==undefined,
  }));
  assert.deepEqual(simplified,[
    {q:'first kb question',th:[],ch:[['asker','pre-reset thread root']],kb:true},
    {q:'follow up in channel',th:[],ch:[['asker','pre-reset thread root'],['asker','first kb question'],['bot','reply-1']],kb:true},
    {q:'main turn 1',th:[],ch:[],kb:false},
    {q:'main turn 2',th:[],ch:[['asker','main turn 1'],['bot','reply-3']],kb:false},
    {q:'reply in old thread after reset',th:[],ch:[['asker','main turn 1'],['bot','reply-3'],['asker','main turn 2'],['bot','reply-4']],kb:false},
    {q:'reply in new thread',th:[['asker','new thread root']],ch:[['asker','main turn 1'],['bot','reply-3'],['asker','main turn 2'],['bot','reply-4']],kb:false},
    {q:'after restart still on main',th:[],ch:[
      ['asker','main turn 1'],['bot','reply-3'],['asker','main turn 2'],['bot','reply-4'],
      ['asker','new thread root'],['asker','after restart still on main'].slice(0,0),
    ].filter(x=>x.length),kb:false},
    {q:'fresh kb after reset',th:[],ch:[],kb:true},
  ]);
});

test('private DM logs gate, picks, submitted sha256, and context budget without DM text or secrets', async t=>{
  const dir=mkdtempSync(tmpdir()+'/factbot-privlog-');
  t.after(()=>rmSync(dir,{recursive:true}));
  writeFileSync(dir+'/openrouter','secret-openrouter-key');
  t.mock.property(process,'env',{...process.env,CREDENTIALS_DIRECTORY:dir,
    AGENT_ROUTER_HOME:'https://usage.invalid',AGENT_ROUTER_HOME_KEY:'secret-router-key'});
  const logs=[], allLogs=[];
  for (const level of ['log','warn']) t.mock.method(console,level,(label,row)=>{
    if (typeof label==='string' && label.startsWith('factbot private ')) {
      logs.push({level,label,row});
      allLogs.push({level,label,row});
    }
  });
  const corpus=[
    {url:'https://osaidefense.org/',title:'Homepage',catalog:'Home',excerpt:'Home excerpt',body:'Full homepage body text.'},
    {url:'https://osaidefense.org/principles/',title:'Principles',catalog:'Principles',excerpt:'Principles excerpt',body:'Full principles body text.'},
  ];
  let gateRelevant=true;
  let pickIds=[2,1];
  t.mock.method(globalThis,'fetch',async (url, opts)=>{
    const body=JSON.parse(opts.body);
    if (url==='https://usage.invalid/used') return Response.json({});
    assert.equal(url,'https://openrouter.ai/api/v1/chat/completions');
    if (body.response_format) {
      const name=body.response_format.json_schema.name;
      const content=name==='kb_relevance' ? JSON.stringify({relevant:gateRelevant}) : JSON.stringify({ids:pickIds});
      return Response.json({choices:[{finish_reason:'stop',message:{content}}],
        usage:{prompt_tokens:50,completion_tokens:5,cost:0.001}});
    }
    return Response.json({choices:[{finish_reason:'stop',message:{content:'SECRET-BOT-REPLY-TEXT'}}],
      usage:{prompt_tokens:200,completion_tokens:10,cost:0.002}});
  });
  const site={me:'z'.repeat(26),isTrialDM:async()=>true,post:async()=>{}};
  const respond=privateResponder(answer,createKbLookup(corpus,factbotComplete,()=>privateTurn.getStore()));
  const send=(id,text,time)=>respond(site,{id,user:'a'.repeat(26),room:'d'.repeat(26),text,time});

  await send('m'.repeat(26),'SECRET-USER-QUESTION-1',100);
  assert.equal(logs.length,2);
  const [kb1, ctx1]=logs.map(({level,label,row})=>({level,label,...JSON.parse(row)}));
  assert.equal(kb1.label,'factbot private kb');
  assert.equal(ctx1.label,'factbot private context');
  assert.equal(kb1.turnId,ctx1.turnId);
  assert.equal(kb1.gateRelevant,true);
  assert.deepEqual(kb1.selectedIds,[2,1]);
  assert.equal(kb1.selected[0].bodySha256,createHash('sha256').update(corpus[1].body).digest('hex'));
  assert.equal(ctx1.sourceCount,2);
  assert.equal(ctx1.budgetExceeded,false);

  logs.length=0;
  gateRelevant=false;
  await send('n'.repeat(26),'SECRET-USER-QUESTION-2',200);
  const [kb2, ctx2]=logs.map(({level,label,row})=>({level,label,...JSON.parse(row)}));
  assert.equal(kb2.gateRelevant,false);
  assert.equal(kb2.selectionOutcome,'gated_out');
  assert.equal(ctx2.sourceCount,0);

  logs.length=0;
  await send('p'.repeat(26),'reset main',300);
  await send('q'.repeat(26),'SECRET-USER-QUESTION-3',400);
  assert.equal(logs[0].label,'factbot private reset');
  assert.equal(logs[1].label,'factbot private turn');
  assert.equal(JSON.parse(logs[1].row).mode,'main');

  logs.length=0;
  const huge=[{url:'https://osaidefense.org/huge/',title:'Huge',body:'x'.repeat(900001)}];
  await assert.rejects(answer('SECRET-USER-QUESTION-4',[],[],'factbot',huge),{name:'SourceReadError'});
  const [ctxHuge]=logs.map(({level,label,row})=>({level,label,...JSON.parse(row)}));
  assert.equal(ctxHuge.level,'warn');
  assert.equal(ctxHuge.budgetExceeded,true);

  assert.doesNotMatch(JSON.stringify(allLogs),/SECRET-|secret-|m{26}|n{26}|p{26}|q{26}|a{26}/);
});
