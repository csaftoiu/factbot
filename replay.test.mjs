import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {guardFetch, replay} from './scripts/replay.mjs';

test('replay dry-runs a public mention at its own timestamp and can never write to Mattermost', async t=>{
  const dir=mkdtempSync(tmpdir()+'/factbot-replay-');
  t.after(()=>rmSync(dir,{recursive:true}));
  writeFileSync(dir+'/password','fixture');
  writeFileSync(dir+'/openrouter','fixture');
  writeFileSync(dir+'/corpus.json',JSON.stringify({version:3,documents:[
    {url:'https://osaidefense.org/',title:'Home',catalog:'Home',excerpt:'Home',body:'Home body'}]}));
  const origin='http://127.0.0.1:8065';
  t.mock.property(process,'env',{...process.env,CREDENTIALS_DIRECTORY:dir,MM_USER_ID:'b'.repeat(26),
    AGENT_ROUTER_HOME:'https://router.invalid',AGENT_ROUTER_HOME_KEY:'fixture',
    FACTBOT_MM_ORIGIN:origin,FACTBOT_CORPUS:dir+'/corpus.json'});
  t.mock.method(console,'error',()=>{});
  const id='q'.repeat(26), room='r'.repeat(26), created=Date.UTC(2026,11,16,15,40);
  let edited=0;
  const dates=[];
  t.mock.method(globalThis,'fetch',async(url,opts={})=>{
    if (url==='https://router.invalid/used') return Response.json({});
    if (url==='https://openrouter.ai/api/v1/chat/completions') {
      const body=JSON.parse(opts.body);
      if (body.response_format) return Response.json({choices:[{finish_reason:'stop',message:{content:'{"relevant":false}'}}]});
      dates.push(JSON.parse(body.messages[1].content).date);
      return Response.json({choices:[{finish_reason:'stop',message:{content:'Replayed answer.'}}]});
    }
    const path=new URL(url).pathname.slice('/api/v4/'.length);
    if (path==='users/login') return Response.json({id:'b'.repeat(26)},{headers:{Token:'session'}});
    if (path==='teams/name/osai') return Response.json({id:'team',name:'osai',delete_at:0});
    if (path==='posts/'+id) return Response.json({id,channel_id:room,root_id:'',user_id:'a'.repeat(26),
      create_at:created,edit_at:0,delete_at:0,type:'',message:'@factbot what changed?'});
    if (path==='channels/'+room) return Response.json({id:room,type:'O',team_id:'team',delete_at:0,name:'web'});
    if (path===`channels/${room}/posts`) return Response.json({posts:{
      old:{id:'old',channel_id:room,root_id:'',user_id:'a'.repeat(26),create_at:created-5,edit_at:edited,message:'context'}}});
    if (path==='users/ids') return Response.json([]);
    assert.fail('unexpected request '+path);
  });
  const lines=[];
  const permalink=`${origin}/osai/pl/${id}`;
  assert.equal(await replay([permalink,'--runs','2','--out',dir+'/out'],{print:line=>lines.push(JSON.parse(line))}),true);
  assert.deepEqual(lines[0],{target:{id,root:null,user:'a'.repeat(26),createdAt:new Date(created).toISOString()}});
  const [run1,run2]=lines.slice(1,3);
  for (const [i,run] of [run1,run2].entries()) {
    assert.deepEqual({...run,elapsedMs:0,contextSha256:0},{run:i+1,ok:true,elapsedMs:0,attempts:1,kb:'gated_out',
      channelCount:1,contextSha256:0,editedAfter:0,reactions:[],replyChars:16});
  }
  assert.match(run1.contextSha256,/^[a-f0-9]{64}$/);
  assert.equal(run1.contextSha256,run2.contextSha256);
  assert.deepEqual(lines[3],{pass:true,runs:2,sameContext:true});
  assert.deepEqual(dates,[new Date(created).toISOString(),new Date(created).toISOString()]);
  assert.ok(new Date().getTime()-Date.now()<1000 && Date.now()>created);
  assert.equal(readFileSync(dir+'/out/run-1.txt','utf8'),'Replayed answer.');

  // A context post edited after the question fails the run.
  edited=created+1;
  lines.length=0;
  assert.equal(await replay([permalink],{print:line=>lines.push(JSON.parse(line))}),false);
  assert.deepEqual([lines[1].ok,lines[1].editedAfter],[false,1]);

  const guarded=guardFetch(origin,async()=>Response.json({}));
  for (const [path,method] of [['posts','POST'],['reactions','POST'],[`users/x/posts/${id}/reactions/eyes`,'DELETE'],['posts/'+id,'PUT']])
    await assert.rejects(guarded(`${origin}/api/v4/${path}`,{method}),/replay blocked/);
  for (const [path,method] of [['users/login','POST'],['users/ids','POST'],['posts/'+id,'GET']])
    assert.ok((await guarded(`${origin}/api/v4/${path}`,{method})).ok);
});
