import {readFileSync,mkdtempSync,writeFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {answer,answerPublic,responder} from './answer.mjs';
import {privateResponder} from './private-trial.mjs';
import {mattermost,rocket,factbot} from './chat.mjs';

test('respond once, only to a full mention in a public channel, with same-thread context',async()=>{
  const answers=[],posts=[];
  const onPost=responder(async (...args)=>{answers.push(args);return 'answer'});
  const msg={id:'1',user:'asker',room:'open',text:'Hi @OSAIDBOT, why?',root:'root',time:4};
  const site={name:'chat',me:'me',isPublic:async id=>id==='open',
    thread:async()=>[msg,{...msg,id:'root',time:1,text:'claim'}, {...msg,id:'2',time:2,user:'me',text:'prior'},
      {...msg,id:'3',time:3,room:'other'}, {...msg,id:'4',time:5}],
    post:async (...args)=>posts.push(args)};
  for(const text of ['person@osaidbot.com','@osaidbot-2','@osaidbot2','question']) await onPost(site,{...msg,text});
  await onPost(site,{...msg,user:'me'});
  await onPost(site,{...msg,user:'other',room:'private',id:'secret'});
  await Promise.all([onPost(site,msg),onPost(site,msg)]);
  assert.deepEqual(answers,[['Hi , why?',[{speaker:'participant',text:'claim'},{speaker:'bot',text:'prior'}]]]);
  assert.deepEqual(posts,[[msg,'answer']]);
});

test('both chat adapters preserve thread roots and post to the same room',async t=>{
  const sent=[], timestamp=new Date(Date.now()+1000);
  t.mock.method(globalThis,'fetch',async(url,opts)=>{
    const data=JSON.parse(opts.body||'{}');
    if(url.endsWith('/login')) return Response.json({data:{authToken:'fixture',userId:'me'}});
    if(url.includes('channels.list.joined')) return Response.json({channels:[{t:'c',_id:'open'}]});
    if(url.endsWith('users/me')) {
      assert.equal(url,'https://mm.osaid.io/api/v4/users/me');
      assert.equal(opts.redirect,'error');
      return Response.json({username:'osaidbot',id:'me',is_bot:true,roles:'system_user'});
    }
    if(url.includes('chat.getMentionedMessages')) return Response.json({messages:[
      {rid:'open',_id:'msg',tmid:'root',ts:timestamp},
      {rid:'open',_id:'old',ts:new Date(0)}
    ]});
    sent.push(data);
    return Response.json({});
  });
  const reply=(site,m)=>site.post(m,'yes');
  const mm=mattermost('fixture','https://mm.osaid.io'), rc=rocket('fixture');
  assert.equal(mm.url,'wss://mm.osaid.io/api/v4/websocket');
  assert.equal(mattermost('fixture').url,'ws://127.0.0.1:8872/api/v4/websocket');
  assert.throws(()=>mattermost('fixture','http://mm.osaid.io'));
  const event=(site,e)=>site.event(e,()=>{},reply,()=>{});
  await event(mm,{seq_reply:1,status:'OK'});
  const post=JSON.stringify({id:'msg',root_id:'root',channel_id:'open'});
  for(const channel_type of ['D','P','O']) await event(mm,{event:'posted',data:{post,channel_type}});
  await rc.login();
  await rc.poll(async (...args)=>reply(...args));
  await rc.poll(async (...args)=>reply(...args));
  assert.deepEqual(sent,[{channel_id:'open',root_id:'root',message:'yes'},{message:{rid:'open',tmid:'root',msg:'yes'}}]);
});

test('Flash 1214 uses one prompt, web tools and neutralizes pings',async t=>{
  const dir=mkdtempSync(tmpdir()+'/factbot-');
  t.after(()=>rmSync(dir,{recursive:true}));
  t.mock.property(process,'env',{...process.env,CREDENTIALS_DIRECTORY:dir});
  let picks=0;
  t.mock.method(globalThis,'fetch',async(url,opts)=>{
    const data=JSON.parse(opts.body);
    if (url.endsWith('/pick')) {
      picks++;
      return Response.json({account_id:'fixture',env:{OPENROUTER_API_KEY:'fixture'}});
    }
    if (url.endsWith('/used')) return Response.json({});
    assert.equal(url,'https://openrouter.ai/api/v1/chat/completions');
    assert.equal(data.model,'deepseek/deepseek-v4.1-flash-1214');
    const prompt=data.messages[0].content;
    const handle=data.messages.at(-1).content==='current news'?'factbot':'osaidbot';
    if(opts.headers.Authorization==='Bearer exhausted') return new Response(null,{status:402});
    assert.equal(opts.headers.Authorization,handle==='factbot'?'Bearer dedicated':'Bearer fixture');
    const template=readFileSync(new URL(handle==='factbot'?'./factbot.txt':'./osaidbot-legacy.txt',import.meta.url),'utf8');
    assert.equal(prompt,template.replace('@factbot','@'+handle));
    const fact=handle==='factbot';
    assert.deepEqual(data.reasoning,fact ? {enabled:true,exclude:true} : {enabled:false});
    assert.equal(data.max_tokens,fact ? 8192 : 512);
    const {date}=JSON.parse(data.messages[1].content);
    assert.equal(date.length,fact ? 24 : 10);
    assert.doesNotMatch(prompt,/grok|xai|X tools|deployment overrides/i);
    assert.deepEqual(data.tools.map(t=>t.type),['openrouter:web_search','openrouter:web_fetch']);
    assert.equal(data.max_tool_calls,6);
    return Response.json({choices:[{finish_reason:'stop',message:{content:fact
      ? 'Try spacexsi.com, or <https://x.ai>. See [Guide](https://example.com/@guide/Topic_(A)?q=1&n=2) and ' +
        '[EXAMPLE.ORG](https://example.org/help). (https://docs.example.com/Topic_(A)?ids[]=1). ' +
        'Source:https://example.org/a. `https://example.com`, `x.ai`. ' +
        '@all, mail person@example.net, and see `fetch(https://x.ai)`, `answer.mjs` and notes.md.'
      : '@all @channel'}}]});
  });
  await assert.rejects(answer('current news',[],[],'factbot'),{code:'ENOENT'});
  writeFileSync(dir+'/openrouter','dedicated\n');
  assert.equal(await answer('current news',[],[],'factbot'),
    'Try [spacexsi](https://spacexsi.com), or [x](https://x.ai). ' +
    'See [Guide](https://example.com/@guide/Topic_(A)?q=1&n=2) and [example](https://example.org/help). ' +
    '([docs example](https://docs.example.com/Topic_(A)?ids[]=1)). ' +
    'Source:[example](https://example.org/a). [example](https://example.com), [x](https://x.ai). ' +
    '@\u200ball, mail person@\u200bexample.net, and see `fetch(https://x.ai)`, `answer.mjs` and notes.md.');
  writeFileSync(dir+'/openrouter','exhausted');
  await assert.rejects(answer('current news',[],[],'factbot'),/HTTP 402/);
  assert.equal(picks,0);
  assert.doesNotMatch(await answer('question',[]),/@\w/);
});

test('hosted Rocket binds provider, cookie and token to exact hops and renews on 401',async t=>{
  const chat='https://chat.osaid.io', mm='https://mm.osaid.io', id='m'.repeat(26);
  const challenge='a'.repeat(43), code='b'.repeat(64);
  const params=new URLSearchParams({response_type:'code',client_id:'client',state:'trip',
    redirect_uri:chat+'/_oauth/osai',code_challenge_method:'S256',code_challenge:challenge});
  const redirect=(location,cookie)=>new Response(null,{status:302,headers:{location,
    ...(cookie?{'Set-Cookie':cookie+'; Path=/; Secure; HttpOnly'}:{})}});
  let malicious=true, revoked=false, checks=0;
  const sent=[], mentions=[];
  let stamp=Date.now()+1000;
  const message=(_id,user,msg,tmid)=>({_id,u:{_id:user},msg,tmid,rid:'open',ts:new Date(stamp++)});
  const site=rocket(undefined,chat,'fixture',id);
  t.mock.method(globalThis,'fetch',async(url,{headers,body,redirect:mode})=>{
    if(url.startsWith(mm+'/')){
      assert.equal(headers.Authorization,'Bearer fixture');
      assert(!headers.Cookie);
    }else{
      assert(url.startsWith(chat+'/'));
      assert(!headers.Authorization);
    }
    if(url===mm+'/api/v4/users/me')return Response.json({id,is_bot:true,delete_at:0,roles:'system_user',
      username:'osaidbot',first_name:'OSAID Bot',nickname:'OSAID Bot'});
    if(url===chat+'/oauth/osai')return redirect(chat+'/auth/osai/authorize?'+params,'oauth=session');
    if(url.startsWith(chat+'/auth/osai/authorize?')){
      assert.equal(headers.Cookie,'oauth=session');
      return redirect((malicious?mm+'.invalid':mm)+'/oauth/authorize?'+params+'&prompt=none','__Host-osai_pending=trip');
    }
    if(url.startsWith(mm+'/oauth/authorize?')){
      assert.equal(mode,'manual');
      return redirect(chat+'/_oauth/osai?code=once&state=trip');
    }
    if(url===chat+'/_oauth/osai?code=once&state=trip'){
      assert.equal(headers.Cookie,'oauth=session');
      return redirect(chat+'/home?loginCode='+code);
    }
    if(url===chat+'/api/v1/loginCode.redeem'){
      assert.equal(headers.Cookie,'__Host-osai_pending=trip');
      assert.deepEqual(JSON.parse(body),{code});
      return Response.json({userId:'rocket',loginToken:'temporary'},
        {headers:{'Set-Cookie':'__Host-osai_gate=gate; Secure; HttpOnly; Path=/'}});
    }
    assert.equal(headers.Cookie,'__Host-osai_gate=gate');
    assert.equal(headers['X-Auth-Token'],'temporary');
    if(url.endsWith('/me'))return Response.json({_id:'rocket',username:'osaidbot',name:'OSAID Bot',roles:['user']});
    if(url.includes('channels.list.joined'))return Response.json({channels:[{t:'c',_id:'open'}]});
    assert.equal(mode,'error');
    assert.equal(headers['X-User-Id'],'rocket');
    if(revoked)return new Response(null,{status:401});
    if(url.endsWith('/chat.getMentionedMessages?count=50&roomId=open'))return Response.json({messages:[...mentions]});
    if(url.endsWith('/channels.info?roomId=open')){
      checks++;
      return Response.json({channel:{t:'c',_id:'open'}});
    }
    if(url.endsWith('/chat.getMessage?msgId=root'))return Response.json({message:mentions[0]});
    if(url.endsWith('/chat.getThreadMessages?count=8&tmid=root'))return Response.json({messages:[sent[0]]});
    assert.equal(url,chat+'/api/v1/chat.sendMessage');
    const {rid,tmid,msg}=JSON.parse(body).message;
    assert.equal(rid,'open');
    assert.equal(tmid,'root');
    sent.push(message('answer'+sent.length,'rocket',msg,tmid));
    return Response.json({success:true});
  });
  await assert.rejects(site.login(),/redirect target/);
  malicious=false;
  await site.login();
  assert(!site.needsLogin());
  const reply=responder(async (question,thread)=>thread.length ? thread.at(-1).speaker+' said '+thread.at(-1).text : '143');
  async function mention(post){
    mentions.push(post);
    let pending;
    await site.poll((s,m)=>pending=reply(s,m));
    await pending;
  }
  await mention(message('root','one','@osaidbot 13 times 11?'));
  await mention(message('follow','two','@osaidbot repeat the answer','root'));
  assert.deepEqual(sent.map(p=>p.msg),['143','bot said 143']);
  assert.equal(checks,4);
  revoked=true;
  await assert.rejects(site.poll(()=>{}),/HTTP 401/);
  assert(site.needsLogin());
});

test('factbot uses only explicit public Web, General and Off-Topic mentions with separate histories',async t=>{
  const id='u'.repeat(26), room='r'.repeat(26), general='g'.repeat(26), offTopic='o'.repeat(26), sent=[], questions=[];
  const base='https://chat.rockylinux.org/api/v4/';
  assert.throws(()=>factbot('fixture',id,room,general,general),/configuration/);
  const site=factbot('fixture',id,room,general,offTopic);
  assert.equal(site.url,'wss://ws.chat.rockylinux.org/api/v4/websocket');
  const post=(id,message,extra={})=>({id,message,user_id:'visitor',create_at:4,channel_id:room,...extra});
  let expired=false, logins=0, reads=0, offTopicType='O', offTopicMember=id;
  t.mock.method(globalThis,'fetch',async(url,{headers,body,redirect})=>{
    assert.equal(redirect,'error');
    assert.ok(url.startsWith(base));
    const path=url.slice(base.length);
    if (path==='users/login') {
      assert.deepEqual(JSON.parse(body),{login_id:'factbot',password:'fixture'});
      expired=false;
      return Response.json({id},{headers:{Token:'session'+(++logins)}});
    }
    assert.equal(headers.Authorization,'Bearer session'+logins);
    if (expired) return new Response(null,{status:401});
    if (path==='users/me') return Response.json({id,username:'factbot',roles:'system_user'});
    if (path==='teams/name/osai') return Response.json({id:'team'});
    if (path==='teams/team/channels/name/web') return Response.json({id:room,team_id:'team',type:'O'});
    if (path==='teams/team/channels/name/town-square') return Response.json({id:general,team_id:'team',type:'O'});
    if (path==='teams/team/channels/name/off-topic') return Response.json({id:offTopic,team_id:'team',type:offTopicType});
    if (path==='channels/'+offTopic+'/members/me') return Response.json({user_id:offTopicMember});
    if (path==='channels/'+offTopic) return Response.json({type:offTopicType});
    if (path.startsWith('channels/'+offTopic+'/posts?')) return Response.json({posts:[
      post('web','web only'),post('off-old','off-topic only',{channel_id:offTopic,create_at:1})]});
    if (path==='posts/off-root/thread') return Response.json({posts:[
      post('off-root','off-topic thread',{channel_id:offTopic,create_at:2}),
      post('foreign','wrong room',{root_id:'off-root',create_at:3})]});
    if (path==='channels/'+general+'/members/me') return Response.json({user_id:id});
    if (path==='channels/'+general) return Response.json({type:'O'});
    if (path.startsWith('channels/'+general+'/posts?')) return Response.json({posts:[
      post('web','web only'),post('general','general only',{channel_id:general})]});
    if (path==='channels/'+room+'/members/me') return Response.json({user_id:id});
    if (path==='channels/'+room) return Response.json({type:'O'});
    if (path.startsWith('channels/'+room+'/posts?')) {
      reads++;
      return Response.json({posts:[post('old','channel '+reads,{create_at:1}),
        post('future','later',{create_at:6}),post('other','unrelated',{root_id:'else'}),
        post('secret','wrong room',{channel_id:general}),post('hidden','gone',{delete_at:1})]});
    }
    if (path==='posts/root/thread') return Response.json({posts:[
      post('reply','answer',{root_id:'root',user_id:id,create_at:3}),
      post('root','original',{create_at:2}),post('ping','current',{root_id:'root'})]});
    assert.equal(path,'posts');
    sent.push(JSON.parse(body));
    return Response.json({});
  });
  const reply=responder(async(...args)=>{questions.push(args);return 'yes'},'factbot');
  const event=e=>site.event(e,()=>{},reply,()=>{});
  await site.login();
  await site.login();
  assert.equal(logins,1);
  expired=true;
  await site.login();
  site.open(({data})=>assert.equal(data.token,'session2'));
  offTopicType='P';
  await assert.rejects(event({seq_reply:1,status:'OK'}),/channel/);
  offTopicType='O';
  offTopicMember='wrong user';
  await assert.rejects(event({seq_reply:1,status:'OK'}),/channel/);
  offTopicMember=id;
  await event({seq_reply:1,status:'OK'});
  const send=(p,channel_type='O')=>event({event:'posted',data:{post:JSON.stringify(p),channel_type}});
  const ping=post('ping','@FACTBOT why?',{root_id:'root'});
  for(const text of ['hello','@osaidbot','> @factbot quoted','`@factbot`','@factbot-extra']) await send({...ping,message:text});
  await send({...ping,channel_id:'other'});
  await send(ping,'P');
  await send({...ping,user_id:id});
  assert.equal(reads,0);
  await send(ping);
  await send(post('next','@factbot next?',{user_id:'another',root_id:''}));
  await send(post('new','@factbot here?',{user_id:'third',channel_id:general}));
  const offPing=post('off-ping','@factbot off topic?',{user_id:'fourth',channel_id:offTopic,root_id:'off-root'});
  await send({...offPing,message:'unmentioned'});
  await send({...offPing,edit_at:1});
  await send(offPing,'P');
  await send({...offPing,user_id:'third'});
  await send(offPing);
  await send(post('off-top','@factbot top level?',{user_id:'fifth',channel_id:offTopic}));
  assert.deepEqual(questions.map(([q,thread,channel,handle])=>[q,thread.map(p=>[p.speaker,p.text]),channel.map(p=>p.text),handle]),
    [['why?',[['asker','original'],['bot','answer']],['channel 1'],'factbot'],['next?',[],['channel 2'],'factbot'],
     ['here?',[],['general only'],'factbot'],
     ['off topic?',[['person 1','off-topic thread']],['off-topic only'],'factbot'],
     ['top level?',[],['off-topic only'],'factbot']]);
  assert.deepEqual(sent,[
    {channel_id:room,root_id:'root',message:'yes'},
    {channel_id:room,message:'yes'},
    {channel_id:general,message:'yes'},
    {channel_id:offTopic,root_id:'off-root',message:'yes'},
    {channel_id:offTopic,message:'yes'}
  ]);
});

test('public Factbot recovers once, bills each attempt and posts only the complete answer',async t=>{
  t.mock.timers.enable({apis:['Date'],now:Date.UTC(2026,11,15,12,30,45)});
  const dir=mkdtempSync(tmpdir()+'/factbot-');
  t.after(()=>rmSync(dir,{recursive:true}));
  writeFileSync(dir+'/openrouter','private-credential-fixture');
  t.mock.property(process,'env',{...process.env,CREDENTIALS_DIRECTORY:dir,AGENT_ROUTER_HOME:'https://router.invalid'});
  const diagnostics=[];
  for (const level of ['warn','log','error']) t.mock.method(console,level,(label,row)=>{
    if (label.startsWith('factbot public')) diagnostics.push(row);
  });
  const requests=[], usage=[], posts=[];
  const choice=(finish_reason,content,details={})=>({
    id:'gen-123-fixture',usage:{prompt_tokens:100,completion_tokens:105},
    choices:[{finish_reason,native_finish_reason:finish_reason,message:{content,...details}}],
  });
  const partial=choice('length','private-partial-fixture');
  const complete=choice('stop','Complete @everyone');
  let replies;
  t.mock.method(globalThis,'fetch',async(url,{body})=>{
    const packet=JSON.parse(body);
    if (url==='https://router.invalid/used') {
      usage.push(packet);
      return Response.json({});
    }
    assert.equal(url,'https://openrouter.ai/api/v1/chat/completions');
    requests.push(packet);
    assert.ok(replies.length,'unexpected completion attempt');
    const reply=replies.shift();
    return reply instanceof Response ? reply : Response.json(reply);
  });
  const root={id:'root',user:'asker',room:'web',text:'What is WebAuthn?',time:1};
  const prior={id:'prior',user:'me',room:'web',root:'root',text:'WebAuthn background answer',time:2};
  const site={name:'rocky',me:'me',isPublic:async()=>true,recent:async()=>[],thread:async()=>[root,prior],
    post:async(_,text)=>posts.push(text)};
  const onPost=responder(answerPublic,'factbot');
  const declined=choice('stop',null,{refusal:'private-refusal-fixture'});
  const providerError={...choice('stop',null),error:{code:403,message:'private-error-fixture'}};
  const cases=[
    [[partial,complete],['length','success'],16384],
    [[choice('tool_calls',null,{tool_calls:[{id:'tool-fixture'}]}),complete],['pending_tools','success'],8192],
    [[choice('stop','  '),complete],['blank','success'],8192],
    [[choice('stop','private-partial-fixture',{tool_calls:[{id:'tool-fixture'}]}),complete],['pending_tools','success'],8192],
    [[partial,partial],['length','length'],16384],
    [[declined],['refusal']],
    [[choice('content_filter','private-filtered-fixture')],['filter']],
    [[providerError],['provider_error']],
    [[new Response(null,{status:403})],['http']],
    [[new Response('private-invalid-json-fixture')],['invalid_json']],
    [[{...complete,choices:[]}],['missing_choice']],
    [[choice('stop',[])],['malformed']],
  ];
  const turns=new Set();
  let publicRequests;
  for (const [index,[responses,outcomes,recoveryTokens]] of cases.entries()) {
    requests.length=usage.length=posts.length=diagnostics.length=0;
    replies=[...responses];
    const latest=['Ty','Thanks! Is this true?','Is this true?'][index]??'private-question-fixture';
    const msg={id:'private-post-id-'+index,user:'user'+index,room:'web',root:'root',text:'@factbot '+latest,time:4};
    await Promise.all([onPost(site,msg),onPost(site,msg)]);
    assert.equal(replies.length,0);
    assert.equal(requests.length,responses.length);
    assert.equal(requests[0].max_tokens,8192);
    const [system,background,current]=requests[0].messages;
    assert.deepEqual(requests[0].messages.map(message=>message.role),['system','user','user']);
    assert.match(system.content,/only thanks.*social remark/);
    assert.doesNotMatch(system.content,/Answer the question field|Your reply is a news alert|WebAuthn/);
    assert.deepEqual(JSON.parse(background.content).background,{
      channel:[],thread:[
        {speaker:'person 1',time:new Date(1).toISOString(),text:root.text},
        {speaker:'bot',time:new Date(2).toISOString(),text:prior.text},
      ],
    });
    assert.equal(current.content,latest);
    if (recoveryTokens) assert.deepEqual(requests[1],{...requests[0],max_tokens:recoveryTokens});
    if (index===0) publicRequests=[...requests];
    assert.deepEqual(usage.map(report=>[report.account_id,report.ok,report.output_tokens]),
      responses.map((response,i)=>['openrouter:factbot',outcomes[i]==='success',response instanceof Response ? undefined : 105]));
    assert.doesNotMatch(diagnostics.join('\n'),/private-|Complete|Bearer|tool-fixture/);
    const rows=diagnostics.map(JSON.parse);
    assert.deepEqual(rows.slice(0,responses.length).map(row=>[row.attempt,row.outcome]),
      outcomes.map((outcome,i)=>[i+1,outcome]));
    const {turnId}=rows[0];
    assert.match(turnId,/^[a-f0-9-]{36}$/);
    assert.ok(!turns.has(turnId) && rows.every(row=>row.turnId===turnId));
    turns.add(turnId);
    if (outcomes[0]==='blank') {
      assert.deepEqual([rows[0].status,rows[0].finishReason,rows[0].nativeFinishReason,rows[0].outputTokens,rows[0].textChars],
        [200,'stop','stop',105,0]);
      assert.equal(rows[0].generationId,'gen-123-fixture');
    }
    if (outcomes[0]==='http') assert.equal(rows[0].status,403);
    const succeeds=outcomes.includes('success');
    assert.deepEqual(posts,[succeeds ? 'Complete @\u200beveryone' : 'I couldn’t get a complete answer from DeepSeek. Please try again.']);
  }
  requests.length=usage.length=diagnostics.length=posts.length=0;
  replies=[partial,complete];
  const dm=privateResponder(answer,()=>assert.fail('main unexpectedly looked up OSAID sources'));
  const dmSite={me:'me',isTrialDM:async()=>true,trialThread:async()=>({root,replies:[prior]}),post:site.post};
  await dm(dmSite,{id:'private-post-id-reset',user:'user0',text:'reset main',time:0});
  assert.deepEqual(posts,['Reset to main.']);
  posts.length=0;
  await dm(dmSite,{id:'private-post-id-main',user:'user0',root:'root',text:'Ty',time:4});
  assert.deepEqual(requests,publicRequests);
  assert.deepEqual(usage.map(report=>report.ok),[false,true]);
  assert.deepEqual(posts,['Complete @\u200beveryone']);
  assert.deepEqual(diagnostics,[]);
  const msg={id:'private-post-id-credentials',user:'credentials',room:'web',text:'@factbot private-question-fixture',time:4};
  rmSync(dir+'/openrouter');
  await onPost(site,msg);
  await onPost({...site,recent:async()=>{throw new Error('private-history-fixture')}},
    {...msg,id:'private-post-id-history',user:'history'});
  assert.deepEqual(diagnostics.map(row=>JSON.parse(row).outcome),['credentials','history']);
  assert.doesNotMatch(diagnostics.join('\n'),/private-/);
});

// Both replies are historical comparisons, not truth labels. Replay the public
// questions offline to verify the cutoff, context boundaries and final post.
test('Grok corpus replays all 100 mentions without leaking future answers',async t=>{
  const cases=JSON.parse(readFileSync(new URL('./fixtures/grok.json',import.meta.url)));
  assert.equal(cases.length,100);
  assert.equal(new Set(cases.map(c=>c.id)).size,100);
  assert.equal(cases.filter(c=>c.factbotV8===null).length,3); // Original timeouts.
  const dir=mkdtempSync(tmpdir()+'/factbot-');
  t.after(()=>rmSync(dir,{recursive:true}));
  writeFileSync(dir+'/openrouter','fixture');
  t.mock.property(process,'env',{CREDENTIALS_DIRECTORY:dir,AGENT_ROUTER_HOME:'https://router.invalid'});
  t.mock.timers.enable({apis:['Date']});
  t.mock.method(console,'log',()=>{});
  t.mock.method(console,'error',()=>{});
  t.mock.method(console,'warn',()=>{});
  let packet,reply;
  t.mock.method(globalThis,'fetch',async(url,opts)=>{
    if (url.endsWith('/used')) return Response.json({});
    packet=JSON.parse(opts.body);
    if (reply===null) throw new DOMException('Timed out','TimeoutError');
    return Response.json({choices:[{finish_reason:'stop',message:{content:reply}}]});
  });
  const formattedLinks={
    '001':{'FWD.us':'[fwd](https://FWD.us)'},
    '022':{'mediaite.com/media/tv/you-dont-go-full-bondi-joe-scarborough-warns-pete-hegseth-how-petulant-hearing-flex-may-backfire/':
      '[mediaite](https://mediaite.com/media/tv/you-dont-go-full-bondi-joe-scarborough-warns-pete-hegseth-how-petulant-hearing-flex-may-backfire/)'},
    '025':{'bls.gov/web/empsit/cpssigsuma.pdf':'[bls](https://bls.gov/web/empsit/cpssigsuma.pdf)',
      'bls.gov/cpi/technical-notes/':'[bls](https://bls.gov/cpi/technical-notes/)'},
    '034':{'nber.org/papers/w27538':'[nber](https://nber.org/papers/w27538)'},
    '044':{'X.com':'[x](https://X.com)'},
    '075':{'bls.gov/news.release/archives/cpi_01152025.htm':'[bls](https://bls.gov/news.release/archives/cpi_01152025.htm)',
      'bls.gov/news.release/archives/empsit_02072025.htm':'[bls](https://bls.gov/news.release/archives/empsit_02072025.htm)'},
    '085':{'Dictionary.com':'[dictionary](https://Dictionary.com)'},
  };
  for (const c of cases) {
    const time=Date.parse(c.timestamp);
    t.mock.timers.setTime(time);
    const root=c.root===c.id ? null : c.root;
    const thread=c.thread.map(p=>({room:'x',id:p.id,root:p.id===root?null:root,
      user:p.author.toLowerCase(),time:Date.parse(p.timestamp),text:p.text}));
    const question=c.question.replace(/@grok\b/i,'').trim();
    const posts=[];
    const site={name:'replay',me:'grok',isPublic:async()=>true,recent:async()=>[],
      thread:async()=>[...thread,{id:c.grokId,room:'x',root,user:'grok',time:time+1,text:c.grok}],
      post:async(_,text)=>posts.push(text)};
    packet=null;
    reply=c.factbotV8;
    await responder(answerPublic,'factbot')(site,{
      room:'x',id:c.id,root,user:c.author.toLowerCase(),time,text:'@factbot '+question
    });
    assert.equal(packet?.messages.at(-1).content,question,c.case);
    const {date,background}=JSON.parse(packet.messages[1].content);
    assert.equal(date,c.timestamp,c.case);
    assert.deepEqual(background.thread.map(p=>p.text),thread.map(p=>p.text.slice(0,1200)),c.case);
    let expected=reply===null ? 'I couldn’t get a complete answer from DeepSeek. Please try again.' :
      reply.trim().replaceAll('@','@\u200b');
    for (const [raw,formatted] of Object.entries(formattedLinks[c.case]??{}))
      expected=expected.replaceAll(raw,formatted);
    assert.deepEqual(posts,[expected],c.case);
  }
});
