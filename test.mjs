import {readFileSync,mkdtempSync,writeFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {setTimeout as delay} from 'node:timers/promises';
import {answer,answerPublic,createPublicAnswer,factbotComplete,incompleteReply,privateTurn,responder} from './answer.mjs';
import {privateResponder} from './private-trial.mjs';
import {createKbLookup} from './kb.mjs';
import {extractMattermostPostIds,mattermost,rocket,factbot} from './chat.mjs';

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

test('factbot auto-joins and serves all public OSAI channels with separate histories and blocks private or other-team rooms',async t=>{
  const id='u'.repeat(26), room='r'.repeat(26), general='g'.repeat(26), lab='l'.repeat(26), localAi='a'.repeat(26);
  const created='c'.repeat(26), priv='p'.repeat(26), otherTeam='x'.repeat(26), deleted='d'.repeat(26);
  const sent=[], questions=[], joined=[];
  const base='https://chat.rockylinux.org/api/v4/';
  assert.throws(()=>factbot('fixture','bad-id'),/configuration/);
  assert.throws(()=>factbot('fixture',id,undefined,{joinDelayMs:-1}),/configuration/);
  const site=factbot('fixture',id,undefined,{joinDelayMs:0});
  assert.equal(site.url,'wss://ws.chat.rockylinux.org/api/v4/websocket');
  const post=(pid,message,extra={})=>({id:pid,message,user_id:'visitor',create_at:4,channel_id:room,...extra});
  const rooms=new Map([
    [room,{id:room,team_id:'team',type:'O',name:'web',delete_at:0}],
    [general,{id:general,team_id:'team',type:'O',name:'town-square',delete_at:0}],
    [lab,{id:lab,team_id:'team',type:'O',name:'lab',delete_at:0}],
    [localAi,{id:localAi,team_id:'team',type:'O',name:'local-ai',delete_at:0}],
    [created,{id:created,team_id:'team',type:'O',name:'new-room',delete_at:0}],
    [priv,{id:priv,team_id:'team',type:'P',name:'secret',delete_at:0}],
    [otherTeam,{id:otherTeam,team_id:'other',type:'O',name:'rocky',delete_at:0}],
    [deleted,{id:deleted,team_id:'team',type:'O',name:'old',delete_at:9}],
  ]);
  let expired=false, logins=0, reads=0, teamValid=true, rateLimitedOnce=true;
  const reactions=[];
  t.mock.method(globalThis,'fetch',async(url,{headers,body,redirect,method})=>{
    assert.equal(redirect,'error');
    assert.ok(url.startsWith(base));
    const path=url.slice(base.length);
    if (/^reactions$|\/reactions\//.test(path)) {
      reactions.push([method,path,body && JSON.parse(body)]);
      return Response.json({});
    }
    if (path==='users/login') {
      assert.deepEqual(JSON.parse(body),{login_id:'factbot',password:'fixture'});
      expired=false;
      return Response.json({id},{headers:{Token:'session'+(++logins)}});
    }
    assert.equal(headers.Authorization,'Bearer session'+logins);
    if (expired) return new Response(null,{status:401});
    if (path==='users/me') return Response.json({id,username:'factbot',roles:'system_user'});
    if (path==='teams/name/osai') return teamValid
      ? Response.json({id:'team',name:'osai',delete_at:0})
      : Response.json({id:'team',name:'osai',delete_at:1});
    if (path==='users/'+id+'/teams/team/channels') return Response.json([rooms.get(room),rooms.get(general)]);
    if (path==='teams/team/channels?per_page=200&page=0') return Response.json([
      rooms.get(room),rooms.get(general),rooms.get(lab),rooms.get(localAi),
      rooms.get(priv),rooms.get(otherTeam),rooms.get(deleted),
    ]);
    const joinMatch=path.match(/^channels\/([a-z0-9]{26})\/members$/);
    if (joinMatch) {
      assert.deepEqual(JSON.parse(body),{user_id:id});
      if (joinMatch[1]===localAi && rateLimitedOnce) {
        rateLimitedOnce=false;
        return new Response(null,{status:429});
      }
      joined.push(joinMatch[1]);
      return Response.json({channel_id:joinMatch[1],user_id:id});
    }
    const chanMatch=path.match(/^channels\/([a-z0-9]{26})$/);
    if (chanMatch) return rooms.has(chanMatch[1]) ? Response.json(rooms.get(chanMatch[1])) : new Response(null,{status:404});
    if (path.startsWith('channels/'+lab+'/posts?')) return Response.json({posts:[
      post('web','web only'),post('lab-old','lab only',{channel_id:lab,create_at:1})]});
    if (path==='posts/lab-root/thread') return Response.json({posts:[
      post('lab-root','lab thread',{channel_id:lab,create_at:2}),
      post('foreign','wrong room',{root_id:'lab-root',create_at:3})]});
    if (path.startsWith('channels/'+localAi+'/posts?')) return Response.json({posts:[
      post('local-old','local-ai only',{channel_id:localAi,create_at:1})]});
    if (path.startsWith('channels/'+created+'/posts?')) return Response.json({posts:[]});
    if (path.startsWith('channels/'+general+'/posts?')) return Response.json({posts:[
      post('web','web only'),post('general','general only',{channel_id:general})]});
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
  teamValid=false;
  await assert.rejects(event({seq_reply:1,status:'OK'}),/team/);
  teamValid=true;
  await event({seq_reply:1,status:'OK'});
  assert.deepEqual(joined,[lab,localAi]);
  await event({event:'channel_created',data:{channel_id:priv,team_id:'team'}});
  await event({event:'channel_created',data:{channel_id:otherTeam,team_id:'other'}});
  await event({event:'channel_created',data:{channel_id:created,team_id:'team'}});
  assert.deepEqual(joined,[lab,localAi,created]);
  const send=(p,channel_type='O',extraData={})=>event({event:'posted',data:{post:JSON.stringify(p),channel_type,...extraData}});
  const ping=post('ping','@FACTBOT why?',{root_id:'root'});
  for(const text of ['hello','@osaidbot','> @factbot quoted','`@factbot`','@factbot-extra']) await send({...ping,message:text});
  await send({...ping,id:'bad-id-1',user_id:'blocked1',channel_id:'not-a-valid-id'});
  await send({...ping,id:'priv-1',user_id:'blocked2',channel_id:priv});
  await send({...ping,id:'other-1',user_id:'blocked3',channel_id:otherTeam},'O',{team_id:'other'});
  await send({...ping,id:'other-2',user_id:'blocked4',channel_id:otherTeam});
  await send({...ping,id:'del-1',user_id:'blocked5',channel_id:deleted});
  await send(ping,'P');
  await send({...ping,user_id:id});
  assert.equal(reads,0);
  await send(ping);
  await send(post('next','@factbot next?',{user_id:'another',root_id:''}));
  await send(post('new','@factbot here?',{user_id:'third',channel_id:general}));
  const labPing=post('lab-ping','@factbot lab thread?',{user_id:'fourth',channel_id:lab,root_id:'lab-root'});
  await send({...labPing,message:'unmentioned'});
  await send({...labPing,edit_at:1});
  await send(labPing,'P');
  await send(labPing);
  await send(post('local-top','@factbot local ai?',{user_id:'fifth',channel_id:localAi}));
  await send(post('created-top','@factbot new channel?',{user_id:'sixth',channel_id:created}));
  assert.deepEqual(questions.map(([q,thread,channel,handle])=>[q,thread.map(p=>[p.speaker,p.text]),channel.map(p=>p.text),handle]),
    [['why?',[['asker','original'],['@factbot','answer']],['channel 1'],'factbot'],['next?',[],['channel 2'],'factbot'],
     ['here?',[],['general only'],'factbot'],
     ['lab thread?',[['person 1','lab thread']],['lab only'],'factbot'],
     ['local ai?',[],['local-ai only'],'factbot'],
     ['new channel?',[],[] ,'factbot']]);
  assert.deepEqual(sent,[
    {channel_id:room,root_id:'root',message:'yes'},
    {channel_id:room,message:'yes'},
    {channel_id:general,message:'yes'},
    {channel_id:lab,root_id:'lab-root',message:'yes'},
    {channel_id:localAi,message:'yes'},
    {channel_id:created,message:'yes'},
  ]);
  const target={id:'t'.repeat(26)};
  await site.react(target,'eyes',true);
  await site.react(target,'clock3',false);
  for (const [m,emoji] of [[{id:'bad-id'},'eyes'],[target,'clock'],[target,'thumbsup'],[undefined,'eyes']])
    assert.equal(await site.react(m,emoji,true),false);
  site.me=undefined; // Reconnecting: no new reactions, but removal still works.
  assert.equal(await site.react(target,'eyes',true),false);
  await site.react(target,'eyes',false);
  assert.deepEqual(reactions,[
    ['POST','reactions',{user_id:id,post_id:target.id,emoji_name:'eyes'}],
    ['DELETE',`users/${id}/posts/${target.id}/reactions/clock3`,undefined],
    ['DELETE',`users/${id}/posts/${target.id}/reactions/eyes`,undefined],
  ]);
  site.close();
});

test('factbot keeps Mattermost presence online via heartbeat, status_change recovery, and cleans up on close',async t=>{
  const id='u'.repeat(26), other='o'.repeat(26);
  assert.throws(()=>factbot('fixture',id,undefined,{presenceIntervalMs:-1}),/configuration/);
  const site=factbot('fixture',id,undefined,{joinDelayMs:0,presenceIntervalMs:25});
  const sent=[];
  const warnings=[];
  t.mock.method(console,'warn',(...args)=>warnings.push(args));
  t.mock.method(globalThis,'fetch',async url=>{
    const path=url.slice('https://chat.rockylinux.org/api/v4/'.length);
    if (path==='users/login') return Response.json({id},{headers:{Token:'tok'}});
    if (path==='users/me') return Response.json({id,username:'factbot',roles:'system_user'});
    if (path==='teams/name/osai') return Response.json({id:'team',name:'osai',delete_at:0});
    if (path==='users/'+id+'/teams/team/channels') return Response.json([]);
    if (path==='teams/team/channels?per_page=200&page=0') return Response.json([]);
    throw new Error('unexpected '+path);
  });
  const send=msg=>sent.push(msg);
  await site.login();
  site.open(send);
  await site.event({seq_reply:1,status:'OK'},send,()=>{},()=>{});
  // Immediate auth challenge + initial online status.
  assert.deepEqual(sent.slice(0,2),[
    {seq:1,action:'authentication_challenge',data:{token:'tok'}},
    {seq:2,action:'user_update_active_status',data:{user_is_active:true,manual:true}},
  ]);
  // Wait for at least one periodic heartbeat.
  await new Promise(resolve=>setTimeout(resolve,70));
  const afterBeat=sent.length;
  assert.ok(afterBeat>=3,'expected periodic online heartbeat');
  assert.deepEqual(sent[2],{seq:3,action:'user_update_active_status',data:{user_is_active:true,manual:true}});
  // Ignore other users and online status_change; recover immediately on non-online for self (with cooldown).
  await site.event({event:'status_change',data:{user_id:other,status:'away'}},send,()=>{},()=>{});
  await site.event({event:'status_change',data:{user_id:id,status:'online'}},send,()=>{},()=>{});
  const beforeAway=sent.length;
  await site.event({event:'status_change',data:{user_id:id,status:'away'}},send,()=>{},()=>{});
  assert.equal(sent.length,beforeAway+1);
  assert.equal(sent.at(-1).action,'user_update_active_status');
  await site.event({event:'status_change',data:{user_id:id,status:'dnd'}},send,()=>{},()=>{});
  assert.equal(sent.length,beforeAway+1,'cooldown prevents tight status_change loop');
  // Non-401 presence failure warns; 401 throws so main.mjs reconnects and re-authenticates.
  await site.event({seq_reply:2,status:'FAIL',error:{status_code:503}},send,()=>{},()=>{});
  assert.equal(warnings.length,1);
  await assert.rejects(site.event({seq_reply:2,status:'FAIL',error:{status_code:401}},send,()=>{},()=>{}),/HTTP 401/);
  // Closing stops periodic heartbeats cleanly.
  site.close();
  const afterClose=sent.length;
  await new Promise(resolve=>setTimeout(resolve,70));
  assert.equal(sent.length,afterClose);
});

const fakeSite=events=>({
  name:'rocky',me:'bot',isPublic:async()=>true,recent:async()=>[],thread:async()=>[],
  react:async(m,emoji,add)=>{ events.push(`${add?'add':'remove'} ${emoji}`); },
  post:async(m,text)=>{ events.push('post '+text); },
});

test('public progress lifecycle: eyes then clock while slow, removed after the reply on every path',async t=>{
  const rows=[];
  for (const level of ['log','warn','error']) t.mock.method(console,level,(label,row)=>{
    if (label==='factbot public reaction') rows.push(JSON.parse(row));
  });
  let generate;
  const onPost=responder((...args)=>generate(...args),'factbot',{eyesMs:5,clockMs:15});
  const ping=id=>({id,user:'asker',room:'web',text:'@factbot why?',time:1});
  const removals=['remove clock3','remove eyes'];
  const sorted=events=>[...events.slice(0,3),...events.slice(3).sort()];

  const events=[];
  generate=async()=>{ await delay(40); return 'answer'; };
  await onPost(fakeSite(events),ping('slow'));
  assert.deepEqual(sorted(events),['add eyes','add clock3','post answer',...removals]);
  assert.deepEqual(rows.map(r=>[r.emoji,r.action]).slice(0,2),[['eyes','added'],['clock3','added']]);
  assert.ok(rows.every(r=>/^[a-f0-9-]{36}$/.test(r.turnId)));

  events.length=0;
  generate=async()=>{ await delay(40); throw new Error('boom'); };
  await onPost(fakeSite(events),ping('failed'));
  assert.deepEqual(sorted(events),['add eyes','add clock3','post '+incompleteReply,...removals]);

  events.length=0;
  generate=async()=>{ await delay(40); return 'answer'; };
  const broken={...fakeSite(events),post:async()=>{ events.push('post failed'); throw new Error('HTTP 500'); }};
  await assert.rejects(onPost(broken,ping('post-throws')),/HTTP 500/);
  assert.deepEqual(sorted(events),['add eyes','add clock3','post failed',...removals]);

  events.length=0;
  generate=async()=>'fast';
  await onPost(fakeSite(events),ping('fast'));
  await delay(20);
  assert.deepEqual(events,['post fast']);
});

test('four independent pings from one person run together; a fifth turn anywhere is busy until a slot frees',async t=>{
  const skipped=[];
  t.mock.method(console,'warn',(label,row)=>{ if (label==='factbot public skipped') skipped.push(JSON.parse(row)); });
  t.mock.method(console,'log',()=>{});
  const turns={active:0,live:new Set()};
  const gate=Promise.withResolvers();
  let started=0;
  const onPost=responder(async question=>{ started++; await gate.promise; return 'answer '+question; },'factbot',{turns});
  const dmPosts=[];
  const dm=privateResponder(async()=>'dm answer',async()=>[],{turns});
  const posts=[];
  const site={...fakeSite([]),react:undefined,post:async(m,text)=>posts.push([m.room,text])};
  const ping=(id,room)=>({id,user:'same',room,text:'@factbot q'+id,time:1});
  const pending=[1,2,3,4].map(n=>onPost(site,ping(n,n%2 ? 'web' : 'lab')));
  await delay(5);
  assert.equal(started,4);
  assert.equal(turns.active,4);
  await onPost(site,ping(5,'web'));
  assert.deepEqual(skipped,[{reason:'busy'}]);
  await dm({isTrialDM:async()=>true,post:async(_,text)=>dmPosts.push(text)},{id:'dm1',user:'owner',text:'hi',time:1});
  assert.deepEqual(dmPosts,['The private trial is busy. Please try again shortly.']);
  gate.resolve();
  await Promise.all(pending);
  assert.deepEqual(posts.sort(),[['lab','answer q2'],['lab','answer q4'],['web','answer q1'],['web','answer q3']]);
  assert.equal(turns.active,0);
  await onPost(site,ping(6,'web'));
  assert.deepEqual(posts.at(-1),['web','answer q6']);
});

test('turn deadline aborts a hanging OpenRouter request, still reports usage, and starts no request after expiry',async t=>{
  const dir=mkdtempSync(tmpdir()+'/factbot-deadline-');
  t.after(()=>rmSync(dir,{recursive:true}));
  writeFileSync(dir+'/openrouter','fixture');
  t.mock.property(process,'env',{...process.env,CREDENTIALS_DIRECTORY:dir,AGENT_ROUTER_HOME:'https://router.invalid'});
  const rows=[];
  for (const level of ['log','warn','error']) t.mock.method(console,level,(label,row)=>{
    if (label.startsWith('factbot public')) rows.push({label,...JSON.parse(row)});
  });
  const usage=[], requests=[];
  let replies;
  t.mock.method(globalThis,'fetch',async(url,{body,signal})=>{
    if (url==='https://router.invalid/used') { usage.push(JSON.parse(body)); return Response.json({}); }
    requests.push(JSON.parse(body));
    const next=replies.shift();
    if (next==='hang') return new Promise((_,reject)=>signal.addEventListener('abort',()=>reject(signal.reason)));
    if (next==='late') await delay(60); // Ignores the abort; the result arrives after the deadline.
    return Response.json({choices:[{finish_reason:'stop',message:{content:'  '}}]});
  });
  const onPost=responder(answerPublic,'factbot',{turnMs:30});
  const cases=[
    [['hang'],['timeout']],
    [['blank','hang'],['blank','timeout']],
    [['late'],['blank']],
  ];
  for (const [index,[script,outcomes]] of cases.entries()) {
    rows.length=usage.length=requests.length=0;
    replies=[...script];
    const events=[];
    await onPost({...fakeSite(events),react:undefined},{id:'deadline'+index,user:'u',room:'web',text:'@factbot slow?',time:1});
    assert.equal(requests.length,script.length);
    assert.deepEqual(usage.map(u=>u.ok),script.map(()=>false));
    const completions=rows.filter(r=>r.label==='factbot public completion');
    assert.deepEqual(completions.map(r=>r.outcome),outcomes);
    assert.ok(completions.every(r=>Number.isInteger(r.elapsedMs)));
    const [failed]=rows.filter(r=>r.label==='factbot public answer failed');
    assert.deepEqual([failed.outcome,failed.reason],['generation','timeout']);
    assert.ok(failed.elapsedMs>=30 && failed.elapsedMs<1000);
    assert.deepEqual(events,['post '+incompleteReply]);
  }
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
    assert.match(system.content,/only thanks.*dry\/deadpan joke/);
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

// Historical Mattermost cases (e.g. public /pl/ permalinks) for offline harness
// checks and future live prompt replays.
test('Mattermost corpus replays saved mentions with permalinks and @usernames without leaking future posts',async t=>{
  const cases=JSON.parse(readFileSync(new URL('./fixtures/mattermost.json',import.meta.url)));
  assert.ok(cases.length>=1);
  assert.equal(new Set(cases.map(c=>c.case)).size,cases.length);
  assert.equal(new Set(cases.map(c=>c.id)).size,cases.length);
  const dir=mkdtempSync(tmpdir()+'/factbot-mm-corpus-');
  t.after(()=>rmSync(dir,{recursive:true}));
  writeFileSync(dir+'/openrouter','fixture');
  t.mock.property(process,'env',{...process.env,CREDENTIALS_DIRECTORY:dir,
    AGENT_ROUTER_HOME:'https://router.invalid',AGENT_ROUTER_HOME_KEY:'fixture'});
  t.mock.timers.enable({apis:['Date']});
  t.mock.method(console,'log',()=>{});
  t.mock.method(console,'error',()=>{});
  t.mock.method(console,'warn',()=>{});

  const makeId=(prefix,n)=>(prefix+String(n)).padEnd(26,'0').slice(0,26);
  const botId=makeId('bot',0);
  const baseChannels=[
    ['web','Web',makeId('chanweb',1)],
    ['town-square','General',makeId('changen',2)],
    ['off-topic','Off-Topic',makeId('chanoff',3)],
  ];
  const baseBySlug=new Map(baseChannels.map(([slug,display,id])=>[slug,{id,name:slug,display_name:display,type:'O',team_id:'osai-team',delete_at:0}]));
  let onFetch;
  t.mock.method(globalThis,'fetch',(url,opts)=>onFetch(url,opts));

  for (const c of cases) {
    const time=Date.parse(c.timestamp);
    t.mock.timers.setTime(time);

    const channelsBySlug=new Map(baseBySlug);
    const ensureChannel=(slug,display)=>{
      if (!channelsBySlug.has(slug)) {
        const id=makeId('chanx',channelsBySlug.size+1);
        channelsBySlug.set(slug,{id,name:slug,display_name:display||slug,type:'O',team_id:'osai-team',delete_at:0});
      }
      return channelsBySlug.get(slug);
    };
    const room=ensureChannel(c.channel.slug,c.channel.name);
    for (const lp of c.linkedPosts??[]) ensureChannel(lp.channelSlug,lp.channelName);
    const channelsById=new Map([...channelsBySlug.values()].map(ch=>[ch.id,ch]));

    const userIdByName=new Map([['factbot',botId]]);
    const ensureUser=name=>{
      const key=name.toLowerCase();
      if (!userIdByName.has(key)) userIdByName.set(key,makeId('usr',userIdByName.size));
      return userIdByName.get(key);
    };
    const askerId=ensureUser(c.author);
    for (const p of [...(c.channelHistory??[]),...(c.thread??[])]) ensureUser(p.author);
    for (const lp of c.linkedPosts??[]) {
      ensureUser(lp.author);
      if (lp.threadRoot) ensureUser(lp.threadRoot.author);
    }
    const usersById=new Map([...userIdByName.entries()].map(([username,id])=>[id,{id,username}]));

    const toPost=(p,channelId,rootId='')=>({
      id:p.id,channel_id:channelId,root_id:rootId,user_id:ensureUser(p.author),
      create_at:Date.parse(p.timestamp),delete_at:0,type:'',message:p.text,
    });
    const postsById=new Map();
    const channelPosts={};
    for (const p of c.channelHistory??[]) {
      const row=toPost(p,room.id,'');
      postsById.set(row.id,row);
      channelPosts[row.id]=row;
    }
    const futureChanId=makeId('futurec',1);
    channelPosts[futureChanId]={id:futureChanId,channel_id:room.id,root_id:'',user_id:botId,
      create_at:time+1,delete_at:0,type:'',message:'FUTURE-CHANNEL-POST'};

    const threadPosts={};
    for (const p of c.thread??[]) {
      const row=toPost(p,room.id,p.id===c.root?'':(c.root??''));
      postsById.set(row.id,row);
      threadPosts[row.id]=row;
    }
    if (c.root) {
      const futureThreadId=makeId('futuret',1);
      threadPosts[futureThreadId]={id:futureThreadId,channel_id:room.id,root_id:c.root,user_id:botId,
        create_at:time+1,delete_at:0,type:'',message:'FUTURE-THREAD-POST'};
    }
    for (const lp of c.linkedPosts??[]) {
      const ch=channelsBySlug.get(lp.channelSlug);
      if (lp.threadRoot) {
        const rootRow=toPost(lp.threadRoot,ch.id,'');
        postsById.set(rootRow.id,rootRow);
      }
      const row=toPost(lp,ch.id,lp.threadRoot?.id??'');
      postsById.set(row.id,row);
    }

    let packet=null;
    const posted=[];
    onFetch=async(url,opts)=>{
      if (url==='https://router.invalid/used') return Response.json({});
      if (url==='https://openrouter.ai/api/v1/chat/completions') {
        packet=JSON.parse(opts.body);
        return Response.json({id:`gen-mm-${c.case}`,choices:[{finish_reason:'stop',native_finish_reason:'stop',
          message:{content:c.reference.reply}}],usage:{prompt_tokens:100,completion_tokens:50}});
      }
      const path=new URL(url).pathname.replace('/api/v4/','');
      if (path==='users/login') return Response.json({id:botId},{headers:{Token:'session'}});
      if (path==='teams/name/osai') return Response.json({id:'osai-team',name:'osai',delete_at:0});
      if (path==='users/ids') {
        const ids=JSON.parse(opts.body);
        return Response.json(ids.map(u=>usersById.get(u)).filter(Boolean));
      }
      if (path===`channels/${room.id}/posts`) return Response.json({posts:channelPosts});
      if (c.root && path===`posts/${c.root}/thread`) return Response.json({posts:threadPosts});
      const pm=path.match(/^posts\/([a-z0-9]{26})$/);
      if (pm) return postsById.has(pm[1]) ? Response.json(postsById.get(pm[1])) : new Response(null,{status:404});
      const cm=path.match(/^channels\/([a-z0-9]{26})$/);
      if (cm) return channelsById.has(cm[1]) ? Response.json(channelsById.get(cm[1])) : new Response(null,{status:404});
      assert.equal(path,'posts',c.case);
      posted.push(JSON.parse(opts.body));
      return Response.json({});
    };

    const site=factbot('fixture',botId,undefined,{joinDelayMs:0});
    await site.login();
    site.me=botId;
    await responder(answerPublic,'factbot')(site,{
      id:c.id,room:room.id,root:c.root??'',user:askerId,time,text:c.question,
    });

    const expectedQuestion=c.question.replace(/(?<![\w@.])@factbot(?![\w-]|\.[\w])/i,'').trim();
    assert.equal(packet?.messages.at(-1).content,expectedQuestion,c.case);
    const {date,background}=JSON.parse(packet.messages[1].content);
    assert.equal(date,c.timestamp,c.case);
    assert.equal(background.asker,'@'+c.author.toLowerCase(),c.case);
    assert.deepEqual(background.channel,(c.channelHistory??[]).map(p=>({
      speaker:'@'+p.author.toLowerCase(),time:new Date(Date.parse(p.timestamp)).toISOString(),text:p.text.slice(0,1200),
    })),c.case);
    assert.deepEqual(background.thread,(c.thread??[]).map(p=>({
      speaker:'@'+p.author.toLowerCase(),time:new Date(Date.parse(p.timestamp)).toISOString(),text:p.text.slice(0,1200),
    })),c.case);
    if ((c.linkedPosts??[]).length) {
      assert.deepEqual(background.linkedPosts,c.linkedPosts.map(lp=>({
        url:lp.url,
        channel:lp.channelName,
        speaker:'@'+lp.author.toLowerCase(),
        time:new Date(Date.parse(lp.timestamp)).toISOString(),
        text:lp.text.slice(0,2400),
        ...(lp.threadRoot?{threadRoot:{
          speaker:'@'+lp.threadRoot.author.toLowerCase(),
          time:new Date(Date.parse(lp.threadRoot.timestamp)).toISOString(),
          text:lp.threadRoot.text.slice(0,1200),
        }}:{}),
      })),c.case);
    } else {
      assert.equal(background.linkedPosts,undefined,c.case);
    }
    assert.equal(posted.length,1,c.case);
    assert.equal(posted[0].channel_id,room.id,c.case);
    assert.equal(posted[0].root_id,c.root??undefined,c.case);
    assert.equal(posted[0].message,c.reference.reply,c.case);
  }
});

test('factbot resolves public OSAI permalinks safely into KB and answer context while blocking private, DM and foreign posts',async t=>{
  const id=ch=>ch.repeat(26);
  const bot=id('u'), web=id('w'), general=id('g'), offTopic=id('o'), legals=id('l');
  const dmRoom=id('d'), privRoom=id('p'), delRoom=id('x'), otherTeamRoom=id('y');
  const asker=id('a'), author=id('e'), rootAuthor=id('r');
  const pubPost=id('1'), replyPost=id('2'), rootPost=id('3');
  const dmPost=id('4'), groupPost=id('5'), privPost=id('6'), delRoomPost=id('7'), otherTeamPost=id('8');
  const delPost=id('9'), futurePost=id('0'), sysPost=id('s'), selfPost=id('m'), fourthPost=id('f');

  // 1. Extractor parses clean permalinks, deduplicates, caps at 3, ignores invalid/spoofed URLs
  const extracted=extractMattermostPostIds([
    `Check https://chat.rockylinux.org/osai/pl/${pubPost} ?, ` +
    `[reply](https://chat.rockylinux.org/osai/pl/${replyPost}/) and ` +
    `<https://chat.rockylinux.org/osai/pl/${pubPost}?dup=1> ` +
    `http://chat.rockylinux.org/osai/pl/${dmPost} ` +
    `https://chat.rockylinux.org.evil.com/osai/pl/${privPost} ` +
    `https://evil.com/https://chat.rockylinux.org/osai/pl/${privPost} ` +
    `https://chat.rockylinux.org/other/pl/${otherTeamPost} ` +
    `https://chat.rockylinux.org/osai/pl/${delPost}/extra ` +
    `https://chat.rockylinux.org/osai/pl/${selfPost}`,
    `Earlier thread: https://chat.rockylinux.org/osai/pl/${rootPost}#frag ` +
    `and https://chat.rockylinux.org/osai/pl/${fourthPost}`,
  ],'https://chat.rockylinux.org','osai',{excludeId:selfPost});
  assert.deepEqual(extracted,[pubPost,replyPost,rootPost]);

  // 2. Adapter enforces public type O, non-deleted, OSAI team, non-future, and optional threadRoot
  const dir=mkdtempSync(tmpdir()+'/factbot-pl-');
  t.after(()=>rmSync(dir,{recursive:true}));
  writeFileSync(dir+'/openrouter','dedicated-pl-key');
  t.mock.property(process,'env',{...process.env,CREDENTIALS_DIRECTORY:dir,
    AGENT_ROUTER_HOME:'https://router.invalid',AGENT_ROUTER_HOME_KEY:'fixture'});

  const postsById=new Map([
    [pubPost,{id:pubPost,channel_id:general,root_id:'',user_id:author,create_at:100,delete_at:0,type:'',
      message:'https://openintelligence.foundation/protect-open-models/\n\nI have signed this.'}],
    [rootPost,{id:rootPost,channel_id:legals,root_id:'',user_id:rootAuthor,create_at:90,delete_at:0,type:'',
      message:'Root bill discussion in legals'}],
    [replyPost,{id:replyPost,channel_id:legals,root_id:rootPost,user_id:author,create_at:110,delete_at:0,type:'',
      message:'See section 4 on open weights'}],
    [dmPost,{id:dmPost,channel_id:dmRoom,root_id:'',user_id:asker,create_at:100,delete_at:0,type:'',message:'SECRET-DM'}],
    [groupPost,{id:groupPost,channel_id:id('k'),root_id:'',user_id:asker,create_at:100,delete_at:0,type:'',message:'SECRET-GROUP'}],
    [privPost,{id:privPost,channel_id:privRoom,root_id:'',user_id:asker,create_at:100,delete_at:0,type:'',message:'SECRET-PRIV'}],
    [delRoomPost,{id:delRoomPost,channel_id:delRoom,root_id:'',user_id:asker,create_at:100,delete_at:0,type:'',message:'SECRET-DELROOM'}],
    [otherTeamPost,{id:otherTeamPost,channel_id:otherTeamRoom,root_id:'',user_id:asker,create_at:100,delete_at:0,type:'',message:'SECRET-OTHERTEAM'}],
    [delPost,{id:delPost,channel_id:general,root_id:'',user_id:asker,create_at:100,delete_at:5,type:'',message:'SECRET-DELETED'}],
    [futurePost,{id:futurePost,channel_id:general,root_id:'',user_id:asker,create_at:500,delete_at:0,type:'',message:'SECRET-FUTURE'}],
    [sysPost,{id:sysPost,channel_id:general,root_id:'',user_id:asker,create_at:100,delete_at:0,type:'system_join_channel',message:'joined'}],
  ]);
  const channelsById=new Map([
    [general,{id:general,name:'town-square',display_name:'General',type:'O',team_id:'osai-team',delete_at:0}],
    [legals,{id:legals,name:'legals',display_name:'Legals',type:'O',team_id:'osai-team',delete_at:0}],
    [dmRoom,{id:dmRoom,name:[asker,bot].sort().join('__'),type:'D',team_id:'',delete_at:0}],
    [id('k'),{id:id('k'),name:'group',type:'G',team_id:'',delete_at:0}],
    [privRoom,{id:privRoom,name:'secret',type:'P',team_id:'osai-team',delete_at:0}],
    [delRoom,{id:delRoom,name:'archived',type:'O',team_id:'osai-team',delete_at:9}],
    [otherTeamRoom,{id:otherTeamRoom,name:'rocky-pub',type:'O',team_id:'other-team',delete_at:0}],
  ]);

  const usersById=new Map([
    [bot,{id:bot,username:'factbot'}],
    [asker,{id:asker,username:'claudiu-s'}],
    [author,{id:author,username:'esr'}],
    [rootAuthor,{id:rootAuthor,username:'legal_lead'}],
  ]);

  const orRequests=[], posted=[], logs=[], userLookups=[];
  for (const level of ['log','warn']) t.mock.method(console,level,(label,row)=>{
    if (typeof label==='string' && label.startsWith('factbot ')) logs.push({label,row});
  });

  t.mock.method(globalThis,'fetch',async(url,opts)=>{
    if (url==='https://router.invalid/used') return Response.json({});
    if (url==='https://openrouter.ai/api/v1/chat/completions') {
      const packet=JSON.parse(opts.body);
      orRequests.push(packet);
      if (packet.response_format?.json_schema?.name==='kb_relevance')
        return Response.json({choices:[{finish_reason:'stop',message:{content:'{"relevant":true}'}}]});
      if (packet.response_format?.json_schema?.name==='selected_sources')
        return Response.json({choices:[{finish_reason:'stop',message:{content:'{"ids":[1]}'}}]});
      return Response.json({id:'gen-pl-1',choices:[{finish_reason:'stop',native_finish_reason:'stop',
        message:{content:'@esr signed it; see @esr., @legal_lead, @all, @channel, @here, @everyone, @factbot, @stranger, esr@example.com, `@esr`, [@esr](https://example.com), @esr.com.'}}],
        usage:{prompt_tokens:200,completion_tokens:20}});
    }
    const parsed=new URL(url);
    const path=parsed.pathname.replace('/api/v4/','');
    if (path==='users/login') return Response.json({id:bot},{headers:{Token:'session'}});
    if (path==='users/ids') {
      const ids=JSON.parse(opts.body);
      userLookups.push(ids);
      return Response.json(ids.map(u=>usersById.get(u)).filter(Boolean));
    }
    if (path==='teams/name/osai') return Response.json({id:'osai-team',name:'osai',delete_at:0});
    if (path===`channels/${general}/posts`) return Response.json({posts:{}});
    if (path===`channels/${dmRoom}/posts`) return Response.json({posts:{}});
    if (path===`channels/${dmRoom}/members`)
      return Response.json([asker,bot].map(user_id=>({channel_id:dmRoom,user_id})));
    const pm=path.match(/^posts\/([a-z0-9]{26})$/);
    if (pm) return postsById.has(pm[1]) ? Response.json(postsById.get(pm[1])) : new Response(null,{status:404});
    const cm=path.match(/^channels\/([a-z0-9]{26})$/);
    if (cm) return channelsById.has(cm[1]) ? Response.json(channelsById.get(cm[1])) : new Response(null,{status:404});
    assert.equal(path,'posts');
    posted.push(JSON.parse(opts.body));
    return Response.json({});
  });

  const corpus=[{
    url:'https://osaidefense.org/principles/',title:'Principles',catalog:'Principles',
    excerpt:'Open-weight principles',body:'Full principles text.',
  }];
  const lookup=createKbLookup(corpus,factbotComplete,()=>privateTurn.getStore());
  const dmRespond=privateResponder(answer,lookup);
  const site=factbot('fixture',bot,{userId:asker,respond:dmRespond},{joinDelayMs:0});
  await site.login();
  site.me=bot;

  // Blocked targets must never resolve (checked individually past the 3-link cap)
  for (const blocked of [dmPost,groupPost,privPost,delRoomPost,otherTeamPost,delPost,futurePost,sysPost,id('z')]) {
    const res=await site.linkedPosts([`https://chat.rockylinux.org/osai/pl/${blocked}`],{id:selfPost,time:200});
    assert.deepEqual(res,[],`blocked post ${blocked} must not resolve`);
  }

  // Public mention with linked General post + linked Legals reply resolves both + usernames into KB and answer
  const onPublic=responder(createPublicAnswer(lookup),'factbot');
  await onPublic(site,{
    id:selfPost,room:general,root:'',user:asker,time:200,
    text:`@factbot what is this https://chat.rockylinux.org/osai/pl/${pubPost} and https://chat.rockylinux.org/osai/pl/${replyPost} ?`,
  });
  assert.equal(posted.length,1);
  assert.equal(userLookups.length,1);
  assert.equal(orRequests.length,3); // gate, selection, answer
  const gatePayload=JSON.parse(orRequests[0].messages[1].content);
  const selPayload=JSON.parse(orRequests[1].messages[2].content);
  const ansPayload=JSON.parse(orRequests[2].messages[1].content);
  for (const bg of [gatePayload.background, selPayload.background, ansPayload.background]) {
    assert.equal(bg.asker,'@claudiu-s');
    assert.equal(bg.linkedPosts.length,2);
    assert.equal(bg.linkedPosts[0].url,`https://chat.rockylinux.org/osai/pl/${pubPost}`);
    assert.equal(bg.linkedPosts[0].channel,'General');
    assert.equal(bg.linkedPosts[0].speaker,'@esr');
    assert.match(bg.linkedPosts[0].text,/protect-open-models/);
    assert.equal(bg.linkedPosts[0].threadRoot,undefined);
    assert.equal(bg.linkedPosts[1].channel,'Legals');
    assert.equal(bg.linkedPosts[1].speaker,'@esr');
    assert.equal(bg.linkedPosts[1].threadRoot.speaker,'@legal_lead');
    assert.equal(bg.linkedPosts[1].threadRoot.text,'Root bill discussion in legals');
  }
  assert.equal(posted[0].message,
    '@esr signed it; see @esr., @legal_lead, @\u200ball, @\u200bchannel, @\u200bhere, @\u200beveryone, @\u200bfactbot, @\u200bstranger, ' +
    'esr@\u200bexample.com, `@\u200besr`, [@\u200besr](https://example.com), @\u200besr.com.');
  const ctxLog=logs.find(l=>l.label==='factbot public context');
  assert.equal(JSON.parse(ctxLog.row).linkedCount,2);
  assert.doesNotMatch(JSON.stringify(logs),new RegExp(`SECRET-|${pubPost}|protect-open-models|claudiu-s|legal_lead`));

  // Private DM also resolves public OSAI links + cached usernames while blocking private/DM links
  orRequests.length=0;
  await dmRespond(site,{
    id:id('q'),room:dmRoom,root:'',user:asker,time:200,
    text:`what is this https://chat.rockylinux.org/osai/pl/${pubPost} and https://chat.rockylinux.org/osai/pl/${dmPost} ?`,
  });
  assert.equal(userLookups.length,1); // served from cache
  const dmAnsBg=JSON.parse(orRequests.at(-1).messages[1].content).background;
  assert.equal(dmAnsBg.asker,'@claudiu-s');
  assert.equal(dmAnsBg.linkedPosts.length,1);
  assert.equal(dmAnsBg.linkedPosts[0].url,`https://chat.rockylinux.org/osai/pl/${pubPost}`);
  assert.equal(dmAnsBg.linkedPosts[0].speaker,'@esr');
});

test('threaded turns mark replyScope as thread, order thread before channel in KB and answer packets, and carry broad self-correction rules',async t=>{
  const dir=mkdtempSync(tmpdir()+'/factbot-scope-');
  t.after(()=>rmSync(dir,{recursive:true}));
  writeFileSync(dir+'/openrouter','fixture');
  t.mock.property(process,'env',{...process.env,CREDENTIALS_DIRECTORY:dir,AGENT_ROUTER_HOME:'https://router.invalid'});
  t.mock.method(console,'log',()=>{});
  const captured=[];
  t.mock.method(globalThis,'fetch',async(url,opts)=>{
    if (url==='https://router.invalid/used') return Response.json({});
    const body=JSON.parse(opts.body);
    captured.push(body);
    if (body.response_format?.json_schema?.name==='kb_relevance')
      return Response.json({choices:[{finish_reason:'stop',message:{content:'{"relevant":true}'}}]});
    if (body.response_format?.json_schema?.name==='selected_sources')
      return Response.json({choices:[{finish_reason:'stop',message:{content:'{"ids":[1]}'}}]});
    return Response.json({choices:[{finish_reason:'stop',message:{content:'Ok.'}}]});
  });
  const corpus=[{url:'https://osaidefense.org/',title:'Home',catalog:'Home',excerpt:'Home',body:'Home body'}];
  const lookup=createKbLookup(corpus,factbotComplete,()=>privateTurn.getStore());
  const chan=[{speaker:'@alice',time:'2026-12-16T20:00:00.000Z',text:'Unrelated channel topic'}];
  const thr=[{speaker:'@factbot',time:'2026-12-16T20:05:00.000Z',text:'Prior thread claim'}];

  // Top-level channel turn: replyScope is "channel", channel before thread
  await answer('top-level?',[],chan,'factbot');
  const chPacket=JSON.parse(captured.at(-1).messages[1].content);
  assert.equal(chPacket.replyScope,'channel');
  assert.deepEqual(Object.keys(chPacket.background),['channel','thread']);

  // Threaded turn (KB + answer): replyScope is "thread", thread before channel
  captured.length=0;
  const selected=await lookup('follow-up?',{thread:thr,channel:chan,asker:'@bob'});
  await answer('follow-up?',thr,chan,'factbot',selected,undefined,{asker:'@bob'});
  const [gateReq,selReq,ansReq]=captured;
  assert.deepEqual(Object.keys(JSON.parse(gateReq.messages[1].content).background),['asker','thread','channel']);
  assert.deepEqual(Object.keys(JSON.parse(selReq.messages[2].content).background),['asker','thread','channel']);
  const thPacket=JSON.parse(ansReq.messages[1].content);
  assert.equal(thPacket.replyScope,'thread');
  assert.deepEqual(Object.keys(thPacket.background),['asker','thread','channel']);

  // Broad rules present in system prompts (no legislative-only hardcoding)
  const prompt=ansReq.messages[0].content;
  assert.match(prompt,/Never assume two items, documents, proposals, claims, or events are connected/);
  assert.match(prompt,/State the exact scope of any clause, exemption, caveat, or rule/);
  assert.match(prompt,/Treat your own earlier @factbot replies in background as fallible claims/);
  assert.match(prompt,/openly own and correct the mistake first/);
  assert.match(prompt,/replyScope is "thread".*separate channel chatter/);
  assert.match(gateReq.messages[0].content,/background\.thread is non-empty/);
  assert.match(selReq.messages[0].content,/background\.thread is non-empty/);
});
