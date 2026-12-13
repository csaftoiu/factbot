import {responder,answer} from './answer.mjs';
import {mattermost,rocket} from './chat.mjs';
const {MM_TOKEN,MM_BOT_ID,MM_ORIGIN,ROCKET_ORIGIN,ROCKET_PASSWORD,AGENT_ROUTER_HOME,AGENT_ROUTER_HOME_KEY}=process.env;
if (!MM_TOKEN || !AGENT_ROUTER_HOME || !AGENT_ROUTER_HOME_KEY) throw new Error('Missing credentials');
if (ROCKET_ORIGIN!==undefined) {
  if (ROCKET_ORIGIN!=='https://chat.osaid.io' || MM_ORIGIN!=='https://mm.osaid.io' || !MM_BOT_ID)
    throw new Error('Invalid shared login configuration');
} else if (!ROCKET_PASSWORD) throw new Error('Missing local Rocket credential');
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
connect(mattermost(MM_TOKEN,MM_ORIGIN));
async function watchMentions(site) {
  let backoff=65000;
  for (;;) {
    let delay=7000; // ten requests/minute per endpoint
    try {
      if (site.needsLogin()) {
        await site.login();
        console.log(site.name,'connected');
      }
      await site.poll(respond);
      backoff=65000;
    } catch (err) {
      console.error(site.name, /^HTTP \d+$/.test(err.message)?err.message:err.name);
      if (site.needsLogin()) {
        delay=backoff;
        backoff=Math.min(backoff*2,900000);
      }
    }
    await new Promise(resolve=>setTimeout(resolve,delay));
  }
}
watchMentions(rocket(ROCKET_PASSWORD,ROCKET_ORIGIN,MM_TOKEN,MM_BOT_ID));
