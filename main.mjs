import {responder,answer} from './answer.mjs';
import {mattermost,rocket} from './chat.mjs';
const {MM_TOKEN,ROCKET_PASSWORD,AGENT_ROUTER_HOME,AGENT_ROUTER_HOME_KEY}=process.env;
if (!MM_TOKEN || !ROCKET_PASSWORD || !AGENT_ROUTER_HOME || !AGENT_ROUTER_HOME_KEY) throw new Error('Missing credentials');
const respond=responder(answer);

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
connect(mattermost(MM_TOKEN,process.env.MM_ORIGIN));
async function watchMentions(site) {
  let loggedIn=false;
  for (;;) {
    try {
      if (!loggedIn) {
        await site.login();
        loggedIn=true;
        console.log(site.name,'connected');
      }
      await site.poll(respond);
    } catch (err) {
      if (err.message==='HTTP 401') loggedIn=false;
      console.error(site.name, /^HTTP \d+$/.test(err.message)?err.message:err.name);
    }
    // This server allows ten requests per minute per endpoint.
    await new Promise(resolve=>setTimeout(resolve,7000));
  }
}
watchMentions(rocket(ROCKET_PASSWORD));
