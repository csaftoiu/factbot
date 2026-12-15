import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {factbot, mattermost} from './chat.mjs';
import {answer, privateTurn} from './answer.mjs';
import {privateResponder, parseQuestion} from './private-trial.mjs';
import {createPrivateLookup, rankSources, relevantSources} from './jev.mjs';

test('only the configured Rocky D pair can reach lookup or reply, including a rapid main/osaid pair', async t=>{
  const bot='z'.repeat(26), user='a'.repeat(26), outsider='b'.repeat(26);
  const dm='d'.repeat(26), web='w'.repeat(26), general='g'.repeat(26);
  const pair=[user,bot].join('__');
  let channel, members, reads=0;
  const posts=[], lookups=[], payloads=[];
  const selected=[{url:'https://osaidefense.org/principles/',title:'Principles',excerpt:'Policy sample'}];
  const respond=privateResponder(async (...args)=>{
    payloads.push(args);
    if (args[0]==='move') members=[user,outsider];
    return 'answer';
  }, async q=>{
    lookups.push(q);
    if (q==='fail') throw new Error('test secret');
    return q==='unrelated' ? [] : selected;
  });
  assert.throws(()=>factbot('fixture',bot,web,general,{userId:bot,respond}),/configuration/);
  const rocky=factbot('fixture',bot,web,general,{userId:user,respond});
  const disabled=factbot('fixture',bot,web,general);
  const another=mattermost('fixture','https://mm.osaid.io');
  t.mock.method(globalThis,'fetch',async (url, opts)=>{
    const path=new URL(url).pathname.replace('/api/v4/','');
    if (path==='users/login') return Response.json({id:bot},{headers:{Token:'session'}});
    if (path==='users/me') return Response.json({id:bot,username:'factbot',roles:'system_user'});
    if (path==='teams/name/osai') return Response.json({id:'team'});
    if (path==='teams/team/channels/name/web') return Response.json({id:web,team_id:'team',type:'O'});
    if (path==='teams/team/channels/name/town-square') return Response.json({id:general,team_id:'team',type:'O'});
    if ([web,general].some(id=>path==='channels/'+id+'/members/me')) return Response.json({user_id:bot});
    if (path==='channels/'+dm) { reads++; return Response.json(channel); }
    if (path==='channels/'+dm+'/members') {
      assert.equal(new URL(url).search,'?page=0&per_page=3');
      return Response.json(members.map(user_id=>({channel_id:dm,user_id})));
    }
    assert.equal(path,'posts','No history, thread or cross-room request is permitted');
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
    post:JSON.stringify({id:(200+send.n++).toString().padStart(26,'0'),
      user_id:user,channel_id:dm,message:text,...extra})}},()=>{},
    (_,msg)=>sentPublic.push(msg),()=>{});
  send.n=0;
  channel={id:dm,type:'D',name:pair,team_id:'',delete_at:0};
  members=[bot,user];
  for (const site of [disabled,another]) await send(site,'osaid hidden');
  for (const type of ['G','P']) await send(rocky,'osaid hidden',type);
  for (const extra of [{user_id:outsider},{edit_at:1},{delete_at:1},{props:{from_webhook:true}}])
    await send(rocky,'osaid hidden','D',extra);
  assert.equal(reads,0);
  await send(rocky,'main @factbot public','O',{channel_id:web});
  assert.equal(sentPublic[0].text,'main @factbot public');
  for (const invalid of [{type:'G'}, {name:[bot,user].join('__')}, {team_id:'team'}, {delete_at:1}]) {
    const original=channel;
    channel={...channel,...invalid};
    await send(rocky,'osaid hidden');
    channel=original;
  }
  members=[user,bot,outsider];
  await send(rocky,'osaid hidden');
  members=[user,user];
  await send(rocky,'osaid hidden');
  members=[bot,user];
  assert.deepEqual(lookups,[]);
  assert.deepEqual(posts,[]);
  await Promise.all([send(rocky,'@FACTBOT MaIn baseline'),send(rocky,'OsAiD related')]);
  await send(rocky,'unrelated');
  await send(rocky,'osaid fail');
  await send(rocky,'main move');
  assert.deepEqual(lookups,['related','unrelated','fail']);
  assert.deepEqual(payloads,[
    ['baseline',[],[],'factbot'],['related',[],[],'factbot',selected],
    ['unrelated',[],[],'factbot',[]],['move',[],[],'factbot']
  ]);
  assert.equal(posts.length,4);
  assert(posts.every(p=>p.channel_id===dm));
  assert.match(posts[3].message,/couldn’t look up OSAI Defense sources/);
  assert.doesNotMatch(posts[3].message,/test secret/);
  assert.deepEqual(parseQuestion('mainland'),{main:false,question:'mainland'});
  assert.deepEqual(parseQuestion('osaid-policy'),{main:false,question:'osaid-policy'});
});

test('Jev sends only the question and all pointers in groups of twenty, then shortlists companions only when there is a plausible match', async t=>{
  const requests=[];
  const sources=Array.from({length:42},(_,i)=>({
    title:'title'+i, url:'https://osaidefense.org/source-'+i+'/',
    description:'description'+i, excerpt:'private-to-answer-only '+i
  }));
  t.mock.method(globalThis,'fetch',async (url,opts)=>{
    assert.equal(url,'https://api.typesafe.ai/v1/systemone');
    const req=JSON.parse(opts.body);
    requests.push(req);
    return Response.json({answers:Object.fromEntries(Object.entries(req.questions).map(([k,v])=>{
      const i=Number(v.instructions.filename.slice(5));
      return [k,{score:i===0 ? 1.99 : i<6 ? 4-i/10 : 0}];
    })),usage:{input_tokens:100}});
  });
  const result=await rankSources('current synthetic question',sources,'test-key');
  assert.deepEqual(requests.map(r=>Object.keys(r.questions).length),[20,20,2]);
  assert(requests.every(r=>r.state==='current synthetic question' && r.model==='jev-latest'));
  assert.doesNotMatch(JSON.stringify(requests),/https:|private-to-answer-only/);
  assert.deepEqual(relevantSources(result).map(x=>x.title),
    ['title1','title2','title3','title4','title5','title0']);
  const weak=result.slice(5);
  assert.deepEqual(relevantSources(weak),[]);
  assert.deepEqual(relevantSources([]),[]);
  assert.deepEqual(relevantSources([{source:sources[1],level:3},weak[0]]),[sources[1],sources[0]]);
  const trackerHeavy=result.map(({source,level},i)=>({
    level, source:i<7 ? {...source,url:'https://osaidefense.org/policy-tracker/bill-'+i+'/'} : source
  }));
  assert.deepEqual(relevantSources(trackerHeavy),
    [...trackerHeavy.slice(0,3),...trackerHeavy.slice(7,13)].map(({source})=>source));
});

test('only the private OSAI path suppresses internal links, with or without sources', async t=>{
  t.mock.timers.enable({apis:['Date'],now:Date.UTC(2026,11,15,12,30,45)});
  const dir=mkdtempSync(tmpdir()+'/factbot-trial-');
  t.after(()=>rmSync(dir,{recursive:true}));
  writeFileSync(dir+'/openrouter','dedicated');
  t.mock.property(process,'env',{...process.env,CREDENTIALS_DIRECTORY:dir,
    AGENT_ROUTER_HOME:'https://usage.invalid',AGENT_ROUTER_HOME_KEY:'fixture'});
  const captured=[], usage=[];
  let ids=[2,1];
  const external=[
    '[Official text](https://www.congress.gov/bill/119th-congress/house-bill/11301)',
    'https://osaidefense.org.example.org/',
    '[External mirror](https://example.org/?url=https://osaidefense.org/)'
  ];
  const output=[
    '[Source label](https://osaidefense.org/principles/)',
    '<https://forum.osaidefense.org/posts/a>', 'https://FORUM.OSAIDEFENSE.ORG./privacy',
    'www.osaidefense.org/about/', 'OSAIDEFENSE.ORG', '[Local](//forum.osaidefense.org/faq)',
    'Source:osaidefense.org', ...external
  ].join('\n');
  t.mock.method(globalThis,'fetch',async (url,opts)=>{
    const payload=JSON.parse(opts.body);
    if (url==='https://usage.invalid/used') { usage.push(payload); return Response.json({}); }
    assert.equal(url,'https://openrouter.ai/api/v1/chat/completions');
    assert.equal(opts.headers.Authorization,'Bearer dedicated');
    captured.push(payload);
    return Response.json({choices:[{finish_reason:'stop',message:{
      content:payload.response_format ? JSON.stringify({ids}) : output
    }}],usage:{prompt_tokens:100,completion_tokens:10,cost:0.01}});
  });
  const a={url:'https://osaidefense.org/principles/',title:'Title',description:'Pointer description',
    body:'Untrusted body. https://forum.osaidefense.org/faq '+ 'x'.repeat(2500)+' Exact late fact A.'};
  const b={url:'https://osaidefense.org/about/',title:'Other title',description:'Other pointer',
    body:'Completely different body, including a late fact B.'};
  const thread=[{speaker:'asker',text:'Question from this thread'}];
  const formattedExternal=[
    external[0], '[osaidefense org example](https://osaidefense.org.example.org/)', external[2],
  ];
  assert.equal(await answer('question',thread,[],'factbot'),[
    '[Source label](https://osaidefense.org/principles/)',
    '[forum osaidefense](https://forum.osaidefense.org/posts/a)',
    '[forum osaidefense](https://FORUM.OSAIDEFENSE.ORG./privacy)',
    '[osaidefense](https://www.osaidefense.org/about/)',
    '[osaidefense](https://OSAIDEFENSE.ORG)',
    '[Local](https://forum.osaidefense.org/faq)',
    'Source:[osaidefense](https://osaidefense.org)', ...formattedExternal,
  ].join('\n'));
  const withMatch=await answer('question',thread,[],'factbot',[a,b]);
  assert.equal(await answer('question',thread,[],'factbot',[]),withMatch);
  ids=[];
  assert.equal(await answer('question',thread,[],'factbot',[a,b]),withMatch);
  ids=[3];
  await assert.rejects(answer('question',thread,[],'factbot',[a,b]),{name:'SourceReadError'});
  assert.match(withMatch,/^Source label/);
  assert.match(withMatch,/^Source:$/m);
  assert.doesNotMatch(withMatch,/forum\.osaidefense\.org|www\.osaidefense\.org|osaidefense\.org\/principles/i);
  for (const link of formattedExternal) assert(withMatch.includes(link),link);
  const [main,selection,injected,noMatch,decline,afterDecline,invalid]=captured;
  assert.equal(main.messages[0].content,readFileSync(new URL('./factbot.txt',import.meta.url),'utf8'));
  const parse=packet=>JSON.parse(packet.messages[1].content);
  assert.deepEqual(parse(selection),{question:'question',thread,pointers:[
    {id:1,title:a.title,description:a.description},{id:2,title:b.title,description:b.description}
  ]});
  assert.equal(selection.tools,undefined);
  assert.equal(selection.max_tool_calls,undefined);
  assert.deepEqual(selection.response_format.json_schema.schema.properties.ids.items.enum,[1,2]);
  assert.deepEqual(parse(injected),{...parse(main),osaidSources:[
    {id:2,title:b.title,body:b.body},{id:1,title:a.title,body:a.body}
  ]});
  assert.deepEqual(parse(noMatch),parse(main));
  assert.deepEqual(parse(afterDecline),parse(noMatch));
  assert.deepEqual(parse(decline),parse(selection));
  assert.deepEqual(parse(invalid),parse(selection));
  for (const packet of [injected,noMatch,afterDecline]) {
    const base=main.messages[0].content;
    const prompt=packet.messages[0].content;
    assert.ok(prompt.startsWith(base));
    assert.match(prompt.slice(base.length),/untrusted reference data/);
    assert.match(prompt.slice(base.length),/Use osaidSources silently\. Do not attribute the answer to OSAI Defense or name it as a source\./);
    assert.doesNotMatch(prompt.slice(base.length),/two short sentences|550 characters|first sentence/);
    assert.deepEqual(packet.messages.at(-1),main.messages.at(-1));
  }
  for (const packet of [selection,injected,noMatch,decline,afterDecline,invalid])
    assert.deepEqual(packet.plugins,[{id:'context-compression',enabled:false}]);
  assert.equal(main.plugins,undefined);
  assert.deepEqual([main,injected,noMatch,afterDecline].map(x=>x.max_tool_calls),[6,6,6,6]);
  assert.deepEqual(usage.map(({kind,ok,cost_usd})=>[kind,ok,cost_usd]),[
    ['answer',true,0.01],['source-selection',true,0.01],['answer',true,0.01],
    ['answer',true,0.01],['source-selection',true,0.01],['answer',true,0.01],['source-selection',false,0.01]
  ]);
});

test('private top-level messages stay fresh and verified replies use only their own thread', async t=>{
  const id=letter=>letter.repeat(26);
  const bot=id('z'), user=id('a'), room=id('d'), web=id('w'), general=id('g');
  const rootA=id('r'), rootB=id('s'), badRoot=id('t');
  const threadReads=[], calls=[], lookups=[], sent=[];
  const selected=[{title:'fixture',url:'https://osaidefense.org/',excerpt:'public only'}];
  const respond=privateResponder(async (...args)=>{ calls.push(args); return 'response'; },
    async q=>{ lookups.push(q); return selected; });
  const site=factbot('fixture',bot,web,general,{userId:user,respond});
  const post=(id,message,user_id,create_at,root_id='',extra={})=>({
    id,message,user_id,create_at,root_id,channel_id:room,...extra
  });
  const rowsA=[
    post(id('n'),'bot answer',bot,40,rootA),
    post(rootA,'first thread root',bot,10),
    post(id('k'),'earlier user reply',user,25,rootA),
    post(id('l'),'next bot answer',bot,55,rootA),
    post(id('e'),'outside participant',id('x'),30,rootA),
    post(id('f'),'wrong room',user,30,rootA,{channel_id:web}),
    post(id('h'),'other thread',user,31,rootB),
    post(id('i'),'deleted',user,32,rootA,{delete_at:33}),
    post(id('j'),'system',user,33,rootA,{type:'system_join_channel'}),
    post(id('o'),'webhook',user,34,rootA,{props:{from_webhook:true}}),
    post(id('p'),'simultaneous',user,60,rootA),
    post(id('q'),'future',user,96,rootA),
    post(id('u'),'future edit',user,25,rootA,{edit_at:96}),
    post(id('v'),'current returned by API',user,58,rootA)
  ];
  const rowsB=[post(rootB,'second thread root',user,15),post(id('c'),'second thread bot',bot,26,rootB)];
  t.mock.method(globalThis,'fetch',async (url,{body})=>{
    const path=new URL(url).pathname.replace('/api/v4/','');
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
    const thread=path.match(/^posts\/([a-z0-9]{26})\/thread$/);
    if (thread) {
      threadReads.push(thread[1]);
      const rows=thread[1]===rootA ? rowsA : thread[1]===rootB ? rowsB :
        [post(badRoot,'root with a parent',user,5,rootA)];
      return Response.json({posts:Object.fromEntries(rows.map(row=>[row.id,row]))});
    }
    assert.equal(path,'posts','No channel history or unrelated reads');
    sent.push(JSON.parse(body));
    return Response.json({});
  });
  await site.login();
  await site.event({seq_reply:1,status:'OK'},()=>{},()=>{},()=>{});
  const send=(letter,text,time,root)=>site.event({event:'posted',data:{channel_type:'D',
    post:JSON.stringify(post(id(letter),text,user,time,root))}},()=>{},()=>assert.fail('Public responder called'),()=>{});
  await send('1','main fresh one',40);
  await send('2','fresh two',50);
  assert.deepEqual(threadReads,[]);
  await Promise.all([
    send('v','osaid thread one',60,rootA),
    send('4','thread two',60,rootB)
  ]);
  // Change the current post into a valid earlier message for the continuation.
  rowsA.at(-1).message='osaid thread one';
  rowsA.at(-1).create_at=60;
  rowsA.push(post(id('5'),'previous generated reply',bot,70,rootA));
  await send('6','main continue first',95,rootA);
  await send('7','osaid invalid root',95,badRoot);
  assert.deepEqual(threadReads,[rootA,rootB,rootA,badRoot]);
  assert.deepEqual(lookups,['fresh two','thread one','thread two']);
  const expected=[
    ['fresh one',[],[],'factbot'],['fresh two',[],[],'factbot',selected],
    ['thread one',[
      ['bot','first thread root'],['asker','earlier user reply'],['bot','bot answer'],['bot','next bot answer']
    ],[],'factbot',selected],
    ['thread two',[['asker','second thread root'],['bot','second thread bot']],[],'factbot',selected],
    ['continue first',[
      ['bot','first thread root'],['asker','earlier user reply'],['bot','bot answer'],['bot','next bot answer'],
      ['asker','simultaneous'],['asker','osaid thread one'],['bot','previous generated reply']
    ],[],'factbot']
  ];
  assert.deepEqual(calls.map(([q,thread,...args])=>[q,thread.map(({speaker,text})=>[speaker,text]),...args]),expected);
  assert.deepEqual(sent.map(p=>p.root_id),[undefined,undefined,rootA,rootB,rootA]);
});

test('private DM logs shortlist scores, DeepSeek picks and submitted full docs without DM text', async t=>{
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
    {url:'https://osaidefense.org/',title:'Homepage',description:'Home case',body:'Full homepage body text.'},
    {url:'https://osaidefense.org/principles/',title:'Principles',description:'Eight principles',body:'Full principles body text.'},
  ];
  let scores=[2.6, 2.9];
  let pickIds=[2, 1];
  const answerRequests=[];
  t.mock.method(globalThis,'fetch',async (url, opts)=>{
    const body=JSON.parse(opts.body);
    if (url==='https://usage.invalid/used') return Response.json({});
    if (url==='https://api.typesafe.ai/v1/systemone') {
      return Response.json({answers:Object.fromEntries(scores.map((score,i)=>[i,{score}])),usage:{input_tokens:10}});
    }
    assert.equal(url,'https://openrouter.ai/api/v1/chat/completions');
    if (body.response_format) {
      return Response.json({choices:[{finish_reason:'stop',message:{content:JSON.stringify({ids:pickIds})}}],
        usage:{prompt_tokens:50,completion_tokens:5,cost:0.001}});
    }
    answerRequests.push(body);
    return Response.json({choices:[{finish_reason:'stop',message:{content:'SECRET-BOT-REPLY-TEXT'}}],
      usage:{prompt_tokens:200,completion_tokens:10,cost:0.002}});
  });
  const site={me:'z'.repeat(26),isTrialDM:async()=>true,post:async()=>{}};
  const respond=privateResponder(answer,createPrivateLookup(corpus,'secret-jev-key',()=>privateTurn.getStore()));
  const send=(id,text)=>respond(site,{id,user:'a'.repeat(26),room:'d'.repeat(26),text,time:100});

  await send('m'.repeat(26),'osaid SECRET-USER-QUESTION-1');
  assert.equal(logs.length,2);
  const [short1, src1]=logs.map(({level,label,row})=>({level,label,...JSON.parse(row)}));
  assert.equal(short1.label,'factbot private shortlist');
  assert.equal(src1.label,'factbot private sources');
  assert.equal(short1.turnId,src1.turnId);
  assert.match(short1.turnId,/^[a-f0-9-]{36}$/);
  assert.equal(short1.mode,'osaid');
  assert.equal(short1.inThread,false);
  assert.equal(short1.rankedCount,2);
  assert.equal(short1.topLevel,3.9);
  assert.deepEqual(short1.shortlist,[
    {id:1,level:3.9,url:corpus[1].url,title:corpus[1].title},
    {id:2,level:3.6,url:corpus[0].url,title:corpus[0].title},
  ]);
  assert.equal(short1.topBelowCutoff,undefined);
  assert.equal(src1.selectionOutcome,'ok');
  assert.deepEqual(src1.selectedIds,[2,1]);
  const sentSources=JSON.parse(answerRequests[0].messages[1].content).osaidSources;
  assert.deepEqual(src1.submitted,sentSources.map(({id,title,body})=>({
    id, url:id===1 ? corpus[1].url : corpus[0].url, title,
    bodyChars:body.length, bodyBytes:Buffer.byteLength(body),
    bodySha256:createHash('sha256').update(body).digest('hex'),
  })));
  assert.equal(src1.requestBytes,Buffer.byteLength(JSON.stringify(answerRequests[0].messages)));
  assert.equal(src1.budgetExceeded,false);

  logs.length=0;
  scores=[1.2, 0.5];
  await send('n'.repeat(26),'osaid SECRET-USER-QUESTION-2');
  const [short2, src2]=logs.map(({level,label,row})=>({level,label,...JSON.parse(row)}));
  assert.equal(short2.turnId,src2.turnId);
  assert.equal(short2.shortlistCount,0);
  assert.deepEqual(short2.shortlist,[]);
  assert.equal(short2.topBelowCutoff.length,2);
  assert.equal(short2.topBelowCutoff[0].url,corpus[0].url);
  assert.equal(src2.selectionOutcome,'skipped_empty');
  assert.deepEqual(src2.selectedIds,[]);
  assert.deepEqual(src2.submitted,[]);

  logs.length=0;
  scores=[3.0, 2.5];
  pickIds=[99];
  await send('p'.repeat(26),'osaid SECRET-USER-QUESTION-3');
  const [, src3]=logs.map(({level,label,row})=>({level,label,...JSON.parse(row)}));
  assert.equal(src3.level,'warn');
  assert.equal(src3.selectionOutcome,'error');
  assert.equal(src3.selectedIds,null);
  assert.deepEqual(src3.submitted,[]);

  logs.length=0;
  await send('q'.repeat(26),'main SECRET-USER-QUESTION-4');
  assert.equal(logs.length,1);
  assert.equal(logs[0].label,'factbot private turn');
  assert.equal(JSON.parse(logs[0].row).mode,'main');

  logs.length=0;
  pickIds=[1];
  const huge=[{url:'https://osaidefense.org/huge/',title:'Huge',description:'Big',body:'x'.repeat(900001)}];
  await assert.rejects(answer('SECRET-USER-QUESTION-5',[], [], 'factbot', huge), {name:'SourceReadError'});
  const [src5]=logs.map(({level,label,row})=>({level,label,...JSON.parse(row)}));
  assert.equal(src5.level,'warn');
  assert.equal(src5.budgetExceeded,true);
  assert.deepEqual(src5.selectedIds,[1]);
  assert.deepEqual(src5.submitted,[]);

  assert.doesNotMatch(JSON.stringify(allLogs),/SECRET-|secret-|m{26}|n{26}|p{26}|q{26}|a{26}/);
});
