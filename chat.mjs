import {oauth,agent} from './oauth.mjs';

function client(origin, prefix, headers) {
  return async (path, body, {method = body ? 'POST' : 'GET', signal} = {}) => {
    const res = await fetch(origin+prefix+path, {
      method, redirect:'error', signal:signal ? AbortSignal.any([signal, AbortSignal.timeout(10000)]) : AbortSignal.timeout(10000),
      headers:{...headers,'User-Agent':agent,'Content-Type':'application/json','X-Requested-With':'XMLHttpRequest'},
      body:body && JSON.stringify(body)
    });
    if (!res.ok) throw new Error('HTTP '+res.status);
    return res.json();
  };
}

export function mattermost(token, origin='http://127.0.0.1:8872') {
  if (!['http://127.0.0.1:8872','https://mm.osaid.io'].includes(origin)) throw new Error('Invalid Mattermost origin');
  return mmAdapter(origin,{Authorization:'Bearer '+token});
}

const mmId = /^[a-z0-9]{26}$/;
const mmUsername = /^[a-z0-9][a-z0-9._-]{0,63}$/i;
const maxLinkedPosts = 3;

export function extractMattermostPostIds(texts, origin, team, {max = maxLinkedPosts, excludeId} = {}) {
  if (!origin || !team) return [];
  const escapedOrigin = origin.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const escapedTeam = team.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const pattern = new RegExp(
    String.raw`(?<![\w./-])(${escapedOrigin}\/${escapedTeam}\/pl\/([a-z0-9]{26}))(?:\/)?(?=$|[^a-zA-Z0-9_/-])`,
    'gi'
  );
  const seen = new Set(excludeId ? [excludeId] : []);
  const ids = [];
  for (const text of texts) {
    if (typeof text !== 'string' || !text) continue;
    pattern.lastIndex = 0;
    for (const match of text.matchAll(pattern)) {
      const id = match[2];
      if (!mmId.test(id) || seen.has(id)) continue;
      seen.add(id);
      ids.push(id);
      if (ids.length >= max) return ids;
    }
  }
  return ids;
}

export function factbot(password,userId,trial,{origin='https://chat.rockylinux.org',wsUrl,joinDelayMs=250,presenceIntervalMs=60000}={}) {
  if (!password || !mmId.test(userId) || !Number.isFinite(joinDelayMs) || joinDelayMs<0 ||
      !Number.isFinite(presenceIntervalMs) || presenceIntervalMs<0)
    throw new Error('Invalid factbot configuration');
  if (trial && (!mmId.test(trial.userId) || trial.userId===userId || typeof trial.respond!=='function'))
    throw new Error('Invalid private trial configuration');
  if (origin!=='https://chat.rockylinux.org' && !/^http:\/\/127\.0\.0\.1:\d{2,5}$/.test(origin))
    throw new Error('Invalid factbot origin');
  const defaultWs=origin==='https://chat.rockylinux.org'
    ? 'wss://ws.chat.rockylinux.org/api/v4/websocket'
    : origin.replace(/^http/,'ws')+'/api/v4/websocket';
  if (wsUrl!==undefined && wsUrl!==defaultWs) throw new Error('Invalid factbot websocket origin');
  const headers={};
  const api=client(origin,'/api/v4/',headers);
  const site=mmAdapter(origin,headers,{userId,trial,joinDelayMs,presenceIntervalMs});
  site.url=wsUrl ?? defaultWs;
  site.login=async()=>{
    if (headers.Authorization) {
      try { await api('users/me'); return; }
      catch (err) {
        if (err.message!=='HTTP 401') throw err;
        delete headers.Authorization;
      }
    }
    const response=await fetch(origin+'/api/v4/users/login',{
      method:'POST',redirect:'error',signal:AbortSignal.timeout(10000),
      headers:{'Content-Type':'application/json','User-Agent':agent},
      body:JSON.stringify({login_id:'factbot',password})
    });
    if (!response.ok) throw new Error('HTTP '+response.status);
    const token=response.headers.get('token');
    if (!token || (await response.json()).id!==userId) throw new Error('identity');
    headers.Authorization='Bearer '+token;
  };
  return site;
}

function extractPostFiles(p) {
  const metaById=new Map();
  if (Array.isArray(p?.metadata?.files)) {
    for (const f of p.metadata.files) {
      if (f && mmId.test(f.id) && (!f.post_id || !p.id || f.post_id===p.id)) metaById.set(f.id,f);
    }
  }
  const ordered=[];
  const seen=new Set();
  const add=id=>{
    if (!mmId.test(id) || seen.has(id) || ordered.length>=12) return;
    const meta=metaById.get(id);
    if (meta && (meta.delete_at || (meta.post_id && p?.id && meta.post_id!==p.id))) return;
    seen.add(id);
    ordered.push({
      id,
      ...(typeof meta?.name==='string' ? {name:meta.name} : {}),
      ...(typeof meta?.mime_type==='string' ? {mimeType:meta.mime_type} : {}),
      ...(Number.isSafeInteger(meta?.size) && meta.size>=0 ? {size:meta.size} : {}),
      ...(Number.isSafeInteger(meta?.width) && meta.width>0 ? {width:meta.width} : {}),
      ...(Number.isSafeInteger(meta?.height) && meta.height>0 ? {height:meta.height} : {}),
    });
  };
  if (Array.isArray(p?.file_ids)) for (const id of p.file_ids) add(id);
  for (const id of metaById.keys()) add(id);
  return ordered;
}

function hasPostContent(p) {
  return Boolean((typeof p?.message==='string' && p.message.trim()) || extractPostFiles(p).length);
}

function mmAdapter(origin,headers,scope) {
  const api=client(origin,'/api/v4/',headers);
  const parse = p=>{
    const files=extractPostFiles(p);
    return {
      id:p.id,room:p.channel_id,root:p.root_id,user:p.user_id,time:p.create_at,text:p.message,
      ...(files.length ? {files} : {}),
    };
  };
  const postValues = posts=>Array.isArray(posts) ? posts : Object.values(posts??{});
  const byTime = (a,b)=>a.create_at-b.create_at || a.id.localeCompare(b.id);
  let osaiTeamId;
  let syncing=false;
  let seq=1;
  let connId=0;
  let presenceTimer;
  let lastStatusRecoveryAt=0;
  const recoveryCooldownMs=scope ? Math.min(scope.presenceIntervalMs || 10000, 10000) : 0;
  const stopPresence=()=>{
    if (presenceTimer) { clearInterval(presenceTimer); presenceTimer=undefined; }
  };
  const sendOnline=(send, expectedConn)=>{
    if (!scope || connId!==expectedConn || site.me!==scope.userId) return false;
    try {
      send({seq:++seq,action:'user_update_active_status',data:{user_is_active:true,manual:true}});
      return true;
    } catch {
      stopPresence();
      return false;
    }
  };
  const startPresence=(send, expectedConn)=>{
    stopPresence();
    if (!scope) return;
    sendOnline(send, expectedConn);
    if (scope.presenceIntervalMs>0) {
      presenceTimer=setInterval(()=>{
        if (!sendOnline(send, expectedConn)) stopPresence();
      }, scope.presenceIntervalMs);
      presenceTimer.unref?.();
    }
  };
  const sleep=ms=>ms>0 ? new Promise(resolve=>setTimeout(resolve,ms)) : Promise.resolve();
  const userCache=new Map();
  const rememberUser=u=>{
    if (!u || !mmId.test(u.id) || typeof u.username!=='string' || !mmUsername.test(u.username)) return;
    if (userCache.size>=500) userCache.delete(userCache.keys().next().value);
    userCache.set(u.id,{name:u.username.toLowerCase(),expires:Date.now()+600000});
  };
  async function getOsaiTeamId(signal) {
    if (osaiTeamId) return osaiTeamId;
    const team=await api('teams/name/osai',undefined,{signal});
    if (!team || typeof team.id!=='string' || !team.id || team.delete_at ||
        (team.name!==undefined && team.name!=='osai')) throw new Error('team');
    osaiTeamId=team.id;
    return osaiTeamId;
  }
  async function joinChannel(userId, channelId) {
    try {
      await api('channels/'+channelId+'/members',{user_id:userId});
    } catch (err) {
      if (err.message!=='HTTP 429') throw err;
      await sleep(scope?.joinDelayMs>0 ? Math.max(scope.joinDelayMs,2000) : 0);
      await api('channels/'+channelId+'/members',{user_id:userId});
    }
  }
  async function syncPublicChannels(userId, teamId, myChannels) {
    if (syncing) return;
    syncing=true;
    try {
      const joined=new Set(myChannels.map(c=>c?.id).filter(Boolean));
      const pub=[];
      for (let page=0; page<20; page++) {
        const batch=await api('teams/'+teamId+'/channels?per_page=200&page='+page);
        if (!Array.isArray(batch) || !batch.length) break;
        for (const c of batch) {
          if (c && mmId.test(c.id) && c.type==='O' && !c.delete_at && c.team_id===teamId) pub.push(c);
        }
        if (batch.length<200) break;
      }
      const missing=pub.filter(c=>!joined.has(c.id));
      let joinedCount=0, failedCount=0;
      for (const c of missing) {
        if (site.me!==userId) break;
        try {
          await joinChannel(userId,c.id);
          joinedCount++;
        } catch {
          failedCount++;
        }
        if (scope.joinDelayMs>0) await sleep(scope.joinDelayMs);
      }
      console.log('factbot public sync',JSON.stringify({publicChannels:pub.length,joined:joinedCount,failed:failedCount}));
    } catch (err) {
      console.warn('factbot public sync failed',/^HTTP \d+$/.test(err.message)?err.message:err.name);
    } finally {
      syncing=false;
    }
  }
  const site={
    name:'mattermost', url:origin.replace(/^http/,'ws')+'/api/v4/websocket',
    open(send) {
      connId++;
      seq=1;
      stopPresence();
      this.me=undefined;
      send({seq:1,action:'authentication_challenge',data:{token:headers.Authorization.slice(7)}});
    },
    close() {
      connId++;
      stopPresence();
      this.me=undefined;
    },
    async event(e,send,onPost,ready) {
      if (e.seq_reply===1) {
        if (e.status!=='OK') throw new Error('login');
        const activeConn=connId;
        const user = await api('users/me');
        if (connId!==activeConn) return;
        if (user.delete_at || user.roles!=='system_user') throw new Error('identity');
        let myChannels;
        if (scope) {
          if (user.username!=='factbot' || user.id!==scope.userId || user.is_bot) throw new Error('identity');
          rememberUser(user);
          const team=await api('teams/name/osai');
          if (connId!==activeConn) return;
          if (!team || typeof team.id!=='string' || !team.id || team.delete_at ||
              (team.name!==undefined && team.name!=='osai')) throw new Error('team');
          osaiTeamId=team.id;
          myChannels=await api('users/'+user.id+'/teams/'+team.id+'/channels');
          if (connId!==activeConn) return;
          if (!Array.isArray(myChannels)) throw new Error('channel');
        } else if (user.username!=='osaidbot' || !user.is_bot) throw new Error('identity');
        this.me=user.id;
        ready();
        if (scope) {
          startPresence(send, activeConn);
          await syncPublicChannels(user.id,osaiTeamId,myChannels);
        }
        return;
      }
      if (scope && Number.isInteger(e.seq_reply) && e.seq_reply>1 && e.status && e.status!=='OK') {
        const code=e.error?.status_code;
        if (code===401) throw new Error('HTTP 401');
        console.warn('factbot presence failed',JSON.stringify({status:e.status,code:code??null}));
        return;
      }
      if (scope && this.me && e.event==='status_change' && e.data?.user_id===this.me &&
          typeof e.data?.status==='string' && e.data.status!=='online') {
        const now=Date.now();
        if (now-lastStatusRecoveryAt>=recoveryCooldownMs) {
          lastStatusRecoveryAt=now;
          sendOnline(send, connId);
        }
        return;
      }
      if (scope && this.me && (e.event==='channel_created' || e.event==='channel_converted')) {
        const channelId=e.data?.channel_id;
        if (mmId.test(channelId) && (!e.data?.team_id || !osaiTeamId || e.data.team_id===osaiTeamId)) {
          try {
            const teamId=await getOsaiTeamId();
            const room=await api('channels/'+channelId);
            if (room?.id===channelId && room.type==='O' && !room.delete_at && room.team_id===teamId) {
              await joinChannel(this.me,channelId);
              console.log('factbot public channel joined',JSON.stringify({channelId}));
            }
          } catch (err) {
            console.warn('factbot public channel join failed',/^HTTP \d+$/.test(err.message)?err.message:err.name);
          }
        }
        return;
      }
      if (scope?.trial && e.event==='posted' && this.me && e.data.channel_type==='D') {
        const p=JSON.parse(e.data.post);
        if (p.user_id===scope.trial.userId && mmId.test(p.id) && mmId.test(p.channel_id) &&
            (!p.root_id || mmId.test(p.root_id)) && typeof p.message==='string' &&
            !p.type && !p.delete_at && !p.edit_at && !p.props?.from_webhook && !p.props?.from_bot)
          await scope.trial.respond(this,parse(p));
        return;
      }
      if (e.event==='posted' && this.me && e.data.channel_type==='O') {
        const p=JSON.parse(e.data.post);
        if (scope && (!mmId.test(p.channel_id) || (e.data.team_id && osaiTeamId && e.data.team_id!==osaiTeamId) ||
            p.delete_at || p.edit_at)) return;
        if (!p.type && !p.props?.from_webhook && !p.props?.from_bot) await onPost(this,parse(p));
      }
    },
    async isTrialDM(m,signal) {
      if (!scope?.trial || this.me!==scope.userId || m.user!==scope.trial.userId || !mmId.test(m.room)) return false;
      const pair=[scope.userId,scope.trial.userId].sort().join('__');
      const room=await api('channels/'+m.room,undefined,{signal});
      if (room.id!==m.room || room.type!=='D' || room.name!==pair || room.team_id!=='' || room.delete_at!==0)
        return false;
      const members=await api('channels/'+m.room+'/members?page=0&per_page=3',undefined,{signal});
      return this.me===scope.userId && Array.isArray(members) && members.length===2 &&
        members.every(member=>member.channel_id===m.room) &&
        members.map(member=>member.user_id).sort().join('__')===pair;
    },
    async trialThread(m,signal) {
      if (!scope?.trial || this.me!==scope.userId || m.user!==scope.trial.userId ||
          !mmId.test(m.root) || !mmId.test(m.room) || !Number.isSafeInteger(m.time)) return null;
      const {posts}=await api('posts/'+m.root+'/thread',undefined,{signal});
      const earlier=p=>p && mmId.test(p.id) && p.id!==m.id && p.channel_id===m.room &&
        (p.user_id===scope.userId || p.user_id===scope.trial.userId) &&
        Number.isSafeInteger(p.create_at) && p.create_at>0 && p.create_at<m.time &&
        (!p.edit_at || p.edit_at<m.time) && typeof p.message==='string' &&
        !p.delete_at && !p.type && !p.props?.from_webhook && !p.props?.from_bot;
      const root=posts?.[m.root];
      if (!earlier(root) || root.id!==m.root || root.root_id) return null;
      const replies=Object.entries(posts)
        .filter(([id,p])=>id===p?.id && earlier(p) && p.root_id===root.id &&
          p.create_at>=root.create_at && hasPostContent(p))
        .sort((a,b)=>a[1].create_at-b[1].create_at || a[0].localeCompare(b[0]))
        .map(([,p])=>parse(p));
      return {root:parse(root),replies};
    },
    async trialHistory(m,{floorTime=0,isReset,signal}={}) {
      if (!scope?.trial || this.me!==scope.userId || m.user!==scope.trial.userId ||
          !mmId.test(m.id) || !mmId.test(m.room) || (m.root && !mmId.test(m.root)) ||
          !Number.isSafeInteger(m.time)) return null;
      const valid=p=>p && mmId.test(p.id) && p.id!==m.id && p.channel_id===m.room &&
        (p.user_id===scope.userId || p.user_id===scope.trial.userId) &&
        Number.isSafeInteger(p.create_at) && p.create_at>0 && p.create_at<=m.time &&
        (!p.edit_at || p.edit_at<=m.time) && typeof p.message==='string' &&
        !p.delete_at && !p.type && !p.props?.from_webhook && !p.props?.from_bot;
      const [firstPage,threadData]=await Promise.all([
        api('channels/'+m.room+'/posts?per_page=100&before='+m.id,undefined,{signal}),
        m.root ? api('posts/'+m.root+'/thread',undefined,{signal}) : null,
      ]);
      let thread=[];
      if (m.root) {
        const rawMap=Array.isArray(threadData?.posts)
          ? Object.fromEntries(threadData.posts.filter(p=>p?.id).map(p=>[p.id,p]))
          : (threadData?.posts??{});
        const root=rawMap[m.root];
        if (!valid(root) || root.id!==m.root || root.root_id) return null;
        thread=[
          root,
          ...Object.entries(rawMap)
            .filter(([id,p])=>id===p?.id && id!==root.id && valid(p) && p.root_id===root.id &&
              p.create_at>=root.create_at && hasPostContent(p))
            .map(([,p])=>p),
        ].sort(byTime).map(parse);
      }
      const seenIds=new Set();
      const collected=[];
      const ingest=rawPosts=>{
        const batch=[];
        for (const p of postValues(rawPosts)) {
          if (valid(p) && !seenIds.has(p.id)) {
            seenIds.add(p.id);
            collected.push(p);
            batch.push(p);
          }
        }
        return batch;
      };
      let lastRaw=postValues(firstPage?.posts);
      ingest(lastRaw);
      const foundReset=()=>isReset && collected.some(p=>p.user_id===scope.trial.userId &&
        p.create_at>=floorTime && isReset(p.message));
      for (let page=1; page<5 && lastRaw.length>=100 && !foundReset(); page++) {
        const validBatch=lastRaw.filter(p=>p && mmId.test(p.id) && Number.isSafeInteger(p.create_at));
        if (!validBatch.length) break;
        const oldest=validBatch.reduce((min,p)=>p.create_at<min.create_at ||
          (p.create_at===min.create_at && p.id<min.id) ? p : min);
        if (oldest.create_at<=floorTime) break;
        const nextPage=await api('channels/'+m.room+'/posts?per_page=100&before='+oldest.id,undefined,{signal});
        lastRaw=postValues(nextPage?.posts);
        if (!ingest(lastRaw).length) break;
      }
      return {recent:collected.sort(byTime).map(parse),thread};
    },
    async isPublic(id) {
      if (scope && !mmId.test(id)) return false;
      const room=await api('channels/'+id);
      if (!room || room.type!=='O' || room.delete_at) return false;
      if (scope) {
        const teamId=await getOsaiTeamId();
        if (room.id!==id || room.team_id!==teamId) return false;
      }
      return true;
    },
    async recent(m) {
      const {posts}=await api('channels/'+m.room+'/posts?per_page=40&before='+m.id+'&collapsed_threads=true');
      return Object.values(posts).filter(p=>!p.root_id && !p.delete_at && !p.type).map(parse);
    },
    async thread(m) {
      const {posts}=await api('posts/'+m.root+'/thread');
      return Object.values(posts).filter(p=>!p.delete_at && !p.type).map(parse);
    },
    ...(scope ? {
      // Removal skips the identity check so cleanup still works while the websocket reconnects.
      async react(m, emoji, add) {
        if (!mmId.test(m?.id) || (emoji!=='eyes' && emoji!=='clock3') || (add && this.me!==scope.userId)) return false;
        return add
          ? api('reactions',{user_id:scope.userId,post_id:m.id,emoji_name:emoji})
          : api('users/'+scope.userId+'/posts/'+m.id+'/reactions/'+emoji,undefined,{method:'DELETE'});
      },
      async usernames(ids, {signal}={}) {
        const now=Date.now();
        const out=new Map();
        const missing=[];
        const seen=new Set();
        for (const id of ids) {
          if (!mmId.test(id) || seen.has(id)) continue;
          seen.add(id);
          const cached=userCache.get(id);
          if (cached && cached.expires>now) out.set(id,cached.name);
          else missing.push(id);
        }
        for (let i=0; i<missing.length; i+=100) {
          try {
            const users=await api('users/ids',missing.slice(i,i+100),{signal});
            if (Array.isArray(users)) {
              for (const u of users) {
                rememberUser(u);
                if (u && mmId.test(u.id) && typeof u.username==='string' && mmUsername.test(u.username))
                  out.set(u.id,u.username.toLowerCase());
              }
            }
          } catch (err) {
            if (signal?.aborted) throw err;
          }
        }
        return out;
      },
      async linkedPosts(texts, m, {signal}={}) {
        const ids=extractMattermostPostIds(texts,origin,'osai',{excludeId:m?.id});
        if (!ids.length) return [];
        let teamId;
        try { teamId=await getOsaiTeamId(signal); }
        catch (err) {
          if (signal?.aborted) throw err;
          return [];
        }
        const channels=new Map();
        const getPublicOsaiChannel=async channelId=>{
          if (channels.has(channelId)) return channels.get(channelId);
          let room=null;
          try {
            const candidate=await api('channels/'+channelId,undefined,{signal});
            if (candidate?.id===channelId && candidate.type==='O' && !candidate.delete_at &&
                candidate.team_id===teamId) room=candidate;
          } catch (err) {
            if (signal?.aborted) throw err;
          }
          channels.set(channelId,room);
          return room;
        };
        const validPost=(p,expectedId)=>p && p.id===expectedId && mmId.test(p.channel_id) &&
          !p.delete_at && !p.type && typeof p.message==='string' && hasPostContent(p) &&
          Number.isSafeInteger(p.create_at) && p.create_at>0 &&
          (!Number.isSafeInteger(m?.time) || p.create_at<=m.time);
        const resolved=[];
        for (const id of ids) {
          let p;
          try { p=await api('posts/'+id,undefined,{signal}); }
          catch (err) {
            if (signal?.aborted) throw err;
            continue;
          }
          if (!validPost(p,id)) continue;
          const room=await getPublicOsaiChannel(p.channel_id);
          if (!room) continue;
          let threadRoot;
          if (p.root_id && mmId.test(p.root_id)) {
            try {
              const root=await api('posts/'+p.root_id,undefined,{signal});
              if (validPost(root,p.root_id) && !root.root_id &&
                  root.channel_id===p.channel_id && root.create_at<=p.create_at)
                threadRoot=parse(root);
            } catch (err) {
              if (signal?.aborted) throw err;
            }
          }
          resolved.push({
            ...parse(p),
            url:`${origin}/osai/pl/${id}`,
            channelName:room.display_name || room.name || undefined,
            ...(threadRoot ? {threadRoot} : {}),
          });
        }
        return resolved;
      },
      async fileInfo(fileId, postId, {signal}={}) {
        if (!mmId.test(fileId) || (postId && !mmId.test(postId))) return null;
        const info=await api('files/'+fileId+'/info',undefined,{signal});
        if (!info || info.id!==fileId || info.delete_at || (postId && info.post_id && info.post_id!==postId))
          return null;
        return {
          id:fileId,
          ...(typeof info.name==='string' ? {name:info.name} : {}),
          ...(typeof info.mime_type==='string' ? {mimeType:info.mime_type} : {}),
          ...(Number.isSafeInteger(info.size) && info.size>=0 ? {size:info.size} : {}),
          ...(Number.isSafeInteger(info.width) && info.width>0 ? {width:info.width} : {}),
          ...(Number.isSafeInteger(info.height) && info.height>0 ? {height:info.height} : {}),
        };
      },
      async fetchFile(fileId, {maxBytes=5*1024*1024, signal}={}) {
        if (!mmId.test(fileId)) throw new Error('Invalid file ID');
        const abort=new AbortController();
        const combined=signal
          ? AbortSignal.any([signal,abort.signal,AbortSignal.timeout(15000)])
          : AbortSignal.any([abort.signal,AbortSignal.timeout(15000)]);
        const res=await fetch(origin+'/api/v4/files/'+fileId,{
          method:'GET',
          redirect:'error',
          signal:combined,
          headers:{...headers,'User-Agent':agent,'X-Requested-With':'XMLHttpRequest'},
        });
        if (!res.ok) throw new Error('HTTP '+res.status);
        const declared=Number(res.headers.get('content-length'));
        if (Number.isFinite(declared) && declared>maxBytes) {
          abort.abort();
          return {tooLarge:true,bytes:declared};
        }
        if (!res.body) return {buffer:Buffer.alloc(0)};
        const chunks=[];
        let total=0;
        for await (const chunk of res.body) {
          const buf=Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          total+=buf.length;
          if (total>maxBytes) {
            abort.abort();
            return {tooLarge:true,bytes:total};
          }
          chunks.push(buf);
        }
        return {buffer:Buffer.concat(chunks,total)};
      },
    } : {}),
    post(m,message) {
      // Factbot follows the mention's location. OSAID Bot always threads.
      const root_id=m.root || (scope ? undefined : m.id);
      return api('posts',{channel_id:m.room,root_id,message});
    }
  };
  return site;
}

export function rocket(password,origin='http://127.0.0.1:8874',token,botId) {
  const hosted=origin==='https://chat.osaid.io';
  if (!hosted && origin!=='http://127.0.0.1:8874') throw new Error('Invalid Rocket origin');
  const headers={}, call=client(origin,'/api/v1/',headers);
  let renewAt=0;
  async function api(path,body) {
    try { return await call(path,body); }
    catch (err) {
      if (err.message==='HTTP 401') renewAt=0;
      throw err;
    }
  }
  const parse = p=>({id:p._id,room:p.rid,root:p.tmid,user:p.u?._id,time:new Date(p.ts?.$date??p.ts).getTime(),text:p.msg});
  let rooms=[], cursor=0;
  const started=Date.now(), since=new Map();
  return {
    name:'rocket',
    needsLogin() { return Date.now()>=renewAt; },
    async login() {
      renewAt=0;
      if (hosted) {
        const credentials=await oauth(token,botId);
        const me=await client(origin,'/api/v1/',credentials)('me');
        if (me._id!==credentials['X-User-Id'] || me.username!=='osaidbot' || me.name!=='OSAID Bot' ||
            me.active===false || me.roles?.length!==1 || me.roles[0]!=='user' ||
            (this.me && this.me!==me._id)) throw new Error('Rocket identity');
        Object.assign(headers,credentials);
        this.me=me._id;
      } else {
        const {data}=await api('login',{user:'osaidbot',password});
        this.me=data.userId;
        headers['X-User-Id']=this.me;
        headers['X-Auth-Token']=data.authToken;
      }
      const {channels}=await api('channels.list.joined?count=100');
      rooms=channels.filter(r=>r.t==='c' && !r.archived).map(r=>r._id);
      if (!rooms.length) throw new Error('no public rooms');
      renewAt=hosted ? Date.now()+20*3600000 : Infinity;
    },
    async poll(onPost) {
      const id=rooms[cursor++ % rooms.length];
      const {messages}=await api('chat.getMentionedMessages?count=50&roomId='+encodeURIComponent(id));
      const after=since.get(id)??started;
      for(const p of messages.reverse()) {
        const m=parse(p);
        if(m.room!==id || m.time<=after || p.t || p.editedAt || p.bot) continue;
        since.set(id,Math.max(since.get(id)??started,m.time));
        onPost(this,m).catch(err=>console.error(this.name,'reply failed',err.name));
      }
    },
    async isPublic(id) {
      const {channel}=await api('channels.info?roomId='+encodeURIComponent(id));
      return channel.t==='c' && !channel.archived;
    },
    async thread(m) {
      const id=encodeURIComponent(m.root);
      const {message}=await api('chat.getMessage?msgId='+id);
      const {messages}=await api('chat.getThreadMessages?count=8&tmid='+id);
      return [message,...messages].filter(p=>!p.t).map(parse);
    },
    post(m,msg) { return api('chat.sendMessage',{message:{rid:m.room,tmid:m.root||m.id,msg}}); }
  };
}
