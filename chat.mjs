import {oauth,agent} from './oauth.mjs';

function client(origin, prefix, headers) {
  return async (path, body) => {
    const res = await fetch(origin+prefix+path, {
      method: body?'POST':'GET', redirect:'error', signal:AbortSignal.timeout(10000),
      headers:{...headers,'User-Agent':agent,'Content-Type':'application/json','X-Requested-With':'XMLHttpRequest'},
      body:body && JSON.stringify(body)
    });
    if (!res.ok) throw new Error('HTTP '+res.status);
    return res.json();
  };
}

export function mattermost(token, origin='http://127.0.0.1:8872') {
  if (!['http://127.0.0.1:8872','https://mm.osaid.io'].includes(origin)) throw new Error('Invalid Mattermost origin');
  const api = client(origin,'/api/v4/',{Authorization:'Bearer '+token});
  const parse = p=>({id:p.id,room:p.channel_id,root:p.root_id,user:p.user_id,time:p.create_at,text:p.message});
  return {
    name:'mattermost', url:origin.replace(/^http/,'ws')+'/api/v4/websocket',
    open(send) { send({seq:1,action:'authentication_challenge',data:{token}}); },
    async event(e,send,onPost,ready) {
      if (e.seq_reply===1) {
        if (e.status!=='OK') throw new Error('login');
        const user = await api('users/me');
        if (user.username!=='osaidbot' || !user.is_bot || user.delete_at || user.roles!=='system_user') throw new Error('identity');
        this.me=user.id;
        ready();
      }
      if (e.event==='posted' && this.me && e.data.channel_type==='O') {
        const p=JSON.parse(e.data.post);
        if (!p.type && !p.props?.from_webhook && !p.props?.from_bot) await onPost(this,parse(p));
      }
    },
    async isPublic(id) {
      const room=await api('channels/'+id);
      return room.type==='O' && !room.delete_at;
    },
    async thread(m) {
      const {posts}=await api('posts/'+m.root+'/thread');
      return Object.values(posts).filter(p=>!p.delete_at && !p.type).map(parse);
    },
    post(m,message) { return api('posts',{channel_id:m.room,root_id:m.root||m.id,message}); }
  };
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
