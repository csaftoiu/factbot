import {responder,answer} from './answer.mjs';
import {mattermost,rocket} from './chat.mjs';
const {MM_TOKEN,ROCKET_PASSWORD,DEEPSEEK_API_KEY}=process.env;
if (!MM_TOKEN || !ROCKET_PASSWORD || !DEEPSEEK_API_KEY) throw new Error('Missing credentials');
const respond=responder((q,t)=>answer(q,t,DEEPSEEK_API_KEY));

function connect(site) {
  const socket=new WebSocket(site.url);
  const send=data=>socket.send(JSON.stringify(data));
  let online=false;
  const timer=setTimeout(()=>socket.close(),25000);
  const ready=()=>{
    clearTimeout(timer);
    online=true;
    console.log(site.name,'connected');
  };
  socket.onopen=()=>site.open(send);
  socket.onmessage=async e=>{
    try { await site.event(JSON.parse(e.data),send,respond,ready); }
    catch (err) {
      console.error(site.name, /^HTTP \d+$/.test(err.message)?err.message:err.name);
      if (!online) socket.close();
    }
  };
  socket.onerror=()=>socket.close();
  socket.onclose=()=>{
    clearTimeout(timer);
    console.warn(site.name,'disconnected');
    setTimeout(()=>connect(site),5000);
  };
}
connect(mattermost(MM_TOKEN));
connect(rocket(ROCKET_PASSWORD));
