function client(port, prefix, headers) {
  return async (path, body) => {
    const res = await fetch('http://127.0.0.1:'+port+prefix+path, {
      method: body?'POST':'GET', redirect:'error', signal:AbortSignal.timeout(10000),
      headers:{...headers,'Content-Type':'application/json','X-Requested-With':'XMLHttpRequest'},
      body:body && JSON.stringify(body)
    });
    if (!res.ok) throw new Error('HTTP '+res.status);
    return res.json();
  };
}

export function mattermost(token) {
  const api = client(8872,'/api/v4/',{Authorization:'Bearer '+token});
  const parse = p=>({id:p.id,room:p.channel_id,root:p.root_id,user:p.user_id,time:p.create_at,text:p.message});
  return {
    name:'mattermost', url:'ws://127.0.0.1:8872/api/v4/websocket',
    open(send) { send({seq:1,action:'authentication_challenge',data:{token}}); },
    async event(e,send,onPost,ready) {
      if (e.seq_reply===1) {
        if (e.status!=='OK') throw new Error('login');
        const user = await api('users/me');
        if (user.username!=='osaidbot') throw new Error('identity');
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

export function rocket(password) {
  const headers={}, api=client(8874,'/api/v1/',headers);
  const parse = p=>({id:p._id,room:p.rid,root:p.tmid,user:p.u?._id,time:new Date(p.ts?.$date??p.ts).getTime(),text:p.msg});
  const rooms = new Set();
  let token;
  return {
    name:'rocket', url:'ws://127.0.0.1:8874/websocket',
    open(send) { rooms.clear(); send({msg:'connect',version:'1',support:['1']}); },
    async event(e,send,onPost,ready) {
      if (e.msg==='ping') send({msg:'pong',id:e.id});
      if (e.msg==='connected') {
        if (!token) {
          const {data}=await api('login',{user:'osaidbot',password});
          token=data.authToken;
          this.me=data.userId;
          headers['X-User-Id']=this.me;
          headers['X-Auth-Token']=token;
        }
        send({msg:'method',method:'login',id:'auth',params:[{resume:token}]});
      }
      if (e.msg==='result' && e.id==='auth') {
        if (e.error || e.result.id!==this.me) { token=null; throw new Error('login'); }
        const {channels}=await api('channels.list.joined?count=100');
        for (const room of channels) if (!room.archived && room.t==='c') {
          rooms.add(room._id);
          send({msg:'sub',id:room._id,name:'stream-room-messages',params:[room._id,false]});
        }
        if (!rooms.size) throw new Error('rooms');
      }
      if (e.msg==='nosub') throw new Error('subscription');
      if (e.msg==='ready' && e.subs.some(id=>rooms.has(id))) ready();
      if (e.msg==='changed' && e.collection==='stream-room-messages') {
        const p=e.fields.args[0];
        if (rooms.has(p.rid) && !p.t && !p.editedAt && !p.bot) await onPost(this,parse(p));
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
