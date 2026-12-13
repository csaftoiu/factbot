// Rocket.Chat owns PKCE and state. No browser cookie jar or automatic redirects.
const chat='https://chat.osaid.io', mm='https://mm.osaid.io';
const callback=chat+'/_oauth/osai';
export const agent='OSAIDefense-osaidbot/1.0';

function check(value,step) {
  if (!value) throw new Error('Rejected '+step);
}

function cookie(response,name) {
  const values=response.headers.getSetCookie().filter(line=>line.startsWith(name+'='));
  check(values.length===1,'cookie count');
  const [pair,...attrs]=values[0].split(';').map(s=>s.trim());
  const flags=attrs.map(s=>s.toLowerCase());
  check(flags.includes('secure') && flags.includes('httponly') && flags.includes('path=/') &&
    !flags.some(s=>s.startsWith('domain=')) && pair.length>name.length+1,'cookie scope');
  return pair;
}

async function get(url,headers={},method='GET',body) {
  const res=await fetch(url,{headers:{'User-Agent':agent,...headers},method,body,
    redirect:'manual',signal:AbortSignal.timeout(15000)});
  if (res.status!==(body || url===mm+'/api/v4/users/me' ? 200 : 302)) throw new Error('HTTP '+res.status);
  return res;
}

function location(res,base,path,keys) {
  const value=res.headers.get('location');
  check(value,'redirect');
  const url=new URL(value,base);
  check(url.origin+url.pathname===path && !url.username && !url.password && !url.hash,'redirect target');
  for(const key of url.searchParams.keys()) {
    check(keys.includes(key) && url.searchParams.getAll(key).length===1,'redirect parameters');
  }
  return url;
}

export async function oauth(token,botId) {
  check(token && /^[a-z0-9]{26}$/.test(botId),'bot configuration');
  const bearer={Authorization:'Bearer '+token};
  const user=await (await get(mm+'/api/v4/users/me',bearer)).json();
  check(user.id===botId && user.is_bot===true && user.delete_at===0 && user.roles==='system_user' &&
    user.username==='osaidbot' && user.nickname==='OSAID Bot' && user.first_name==='OSAID Bot','provider identity');

  const start=await get(chat+'/oauth/osai');
  const session=cookie(start,'oauth');
  const keys=['response_type','client_id','redirect_uri','state','code_challenge','code_challenge_method','scope','prompt'];
  const first=location(start,chat,chat+'/auth/osai/authorize',keys);
  const state=first.searchParams.get('state'), challenge=first.searchParams.get('code_challenge');
  for(const [key,value] of Object.entries({response_type:'code',redirect_uri:callback,code_challenge_method:'S256'})) {
    check(first.searchParams.get(key)===value,'authorization');
  }
  check(state && challenge && /^[\w-]{43}$/.test(challenge),'state or challenge');
  const trip=await get(first.href,{Cookie:session});
  const pending=cookie(trip,'__Host-osai_pending');
  check(decodeURIComponent(pending.slice(pending.indexOf('=')+1))===state,'pending state');
  const auth=location(trip,chat,mm+'/oauth/authorize',keys);
  for(const key of ['state','redirect_uri','response_type','code_challenge','code_challenge_method']) {
    check(auth.searchParams.get(key)===first.searchParams.get(key),'provider parameters');
  }
  check(auth.searchParams.get('prompt')==='none','prompt');
  const grant=await get(auth.href,bearer);
  const back=location(grant,mm,callback,['code','state']);
  check(back.searchParams.get('state')===state && back.searchParams.get('code'),'callback');
  const landing=await get(back.href,{Cookie:session});
  const code=location(landing,chat,chat+'/home',['loginCode']).searchParams.get('loginCode');
  check(code?.length===64,'login code');
  const redeemed=await get(chat+'/api/v1/loginCode.redeem',
    {Cookie:pending,'Content-Type':'application/json'},'POST',JSON.stringify({code}));
  const {userId,loginToken}=await redeemed.json();
  check(userId && loginToken,'session');
  return {'X-User-Id':userId,'X-Auth-Token':loginToken,Cookie:cookie(redeemed,'__Host-osai_gate')};
}
