import {readFileSync} from 'node:fs';
import {responder,answer,createPublicAnswer,factbotComplete,privateTurn} from './answer.mjs';
import {createKbLookup,loadCorpus} from './kb.mjs';
import {privateResponder} from './private-trial.mjs';
import {stopTurns} from './tool-mode.mjs';
import {mattermost,rocket,factbot} from './chat.mjs';
const {MM_TOKEN,MM_BOT_ID,MM_ORIGIN,ROCKET_ORIGIN,ROCKET_PASSWORD,AGENT_ROUTER_HOME,AGENT_ROUTER_HOME_KEY}=process.env;
const rocky=process.argv[2]==='factbot';
if (!AGENT_ROUTER_HOME || !AGENT_ROUTER_HOME_KEY) throw new Error('Missing router credentials');
let publicGenerate=answer;
// Factbot's public and private responders share one limit of four turns in flight.
const turns={active:0,live:new Set()};
let trial;
if (rocky) {
  const {FACTBOT_CORPUS, FACTBOT_TRIAL_USER_ID, FACTBOT_TRIAL_CORPUS, FACTBOT_TRIAL_RESET_FLOOR}=process.env;
  const corpusPath=FACTBOT_CORPUS ?? FACTBOT_TRIAL_CORPUS;
  const lookup=corpusPath!==undefined
    ? createKbLookup(loadCorpus(corpusPath),factbotComplete,()=>privateTurn.getStore())
    : null;
  publicGenerate=createPublicAnswer(lookup);
  if (FACTBOT_TRIAL_USER_ID!==undefined) {
    if (!lookup) throw new Error('Missing KB corpus');
    const resetFloor=FACTBOT_TRIAL_RESET_FLOOR!==undefined ? Number(FACTBOT_TRIAL_RESET_FLOOR) : 0;
    if (!Number.isSafeInteger(resetFloor) || resetFloor<0) throw new Error('Invalid trial reset floor');
    trial={userId:FACTBOT_TRIAL_USER_ID,respond:privateResponder(answer,lookup,{resetFloor,turns})};
  }
}
const respond=responder(publicGenerate,rocky?'factbot':'osaidbot',{turns});

let retry=5000;
function reconnect(site) {
  setTimeout(()=>connect(site),retry);
  retry=Math.min(retry*2,300000);
}

async function connect(site) {
  if (site.login) {
    try { await site.login(); }
    catch (err) {
      console.error(site.name,'login failed',/^HTTP \d+$/.test(err.message)?err.message:err.name);
      if (['HTTP 400','HTTP 401','HTTP 403','identity'].includes(err.message)) {
        process.exitCode=78; // Invalid credentials need operator attention.
        return;
      }
      return reconnect(site);
    }
  }
  const socket=new WebSocket(site.url);
  const send=data=>socket.send(JSON.stringify(data));
  let online=false;
  const timer=setTimeout(()=>socket.close(),25000);
  const ready=()=>{
    clearTimeout(timer);
    online=true;
    retry=5000;
    console.log(site.name,'connected');
  };
  socket.onopen=()=>site.open(send);
  socket.onmessage=async e=>{
    try { await site.event(JSON.parse(e.data),send,respond,ready); }
    catch (err) {
      console.error(site.name, /^HTTP \d+$/.test(err.message)?err.message:err.name);
      if (!online || err.message==='HTTP 401') socket.close();
    }
  };
  socket.onerror=()=>socket.close();
  socket.onclose=()=>{
    clearTimeout(timer);
    site.close?.();
    console.warn(site.name,'disconnected');
    reconnect(site);
  };
}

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
if (rocky) {
  // Remove progress reactions before exiting so a restart never strands them.
  for (const sig of ['SIGTERM','SIGINT']) process.once(sig,()=>stopTurns(turns).finally(()=>process.exit(0)));
  const password=readFileSync(process.env.CREDENTIALS_DIRECTORY+'/password','utf8');
  const mmOpts={
    ...(process.env.FACTBOT_MM_ORIGIN!==undefined ? {origin:process.env.FACTBOT_MM_ORIGIN} : {}),
    ...(process.env.FACTBOT_MM_WS_URL!==undefined ? {wsUrl:process.env.FACTBOT_MM_WS_URL} : {}),
  };
  connect(factbot(password,process.env.MM_USER_ID,trial,mmOpts));
} else {
  if (!MM_TOKEN) throw new Error('Missing Mattermost token');
  if (ROCKET_ORIGIN!==undefined) {
    if (ROCKET_ORIGIN!=='https://chat.osaid.io' || MM_ORIGIN!=='https://mm.osaid.io' || !MM_BOT_ID)
      throw new Error('Invalid shared login configuration');
  } else if (!ROCKET_PASSWORD) throw new Error('Missing local Rocket credential');
  connect(mattermost(MM_TOKEN,MM_ORIGIN));
  watchMentions(rocket(ROCKET_PASSWORD,ROCKET_ORIGIN,MM_TOKEN,MM_BOT_ID));
}
