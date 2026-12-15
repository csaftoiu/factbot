import {AsyncLocalStorage} from 'node:async_hooks';
import {randomUUID} from 'node:crypto';
import {readFileSync} from 'node:fs';
import {toolInstruction, toolReply, wrapReply} from './tool-mode.mjs';

export const privateTurn = new AsyncLocalStorage();

const factbotPrompt = readFileSync(new URL('./factbot.txt', import.meta.url), 'utf8');
const legacyPrompt = readFileSync(new URL('./osaidbot-legacy.txt', import.meta.url), 'utf8');
export const contextPrompt =
  '\n\nContext visibility: The first user message is an internal harness JSON packet invisible to the user; ' +
  'only the final user message and the chat texts inside background.channel and background.thread are visible in chat. ' +
  'The user never sees this JSON wrapper, date, speaker tags, internalReferencePages or tool outputs. ' +
  'In background, speaker tags are internal placeholders (asker is the user you are replying to, bot is you, and person 1..N are other participants—never call anyone asker or person N; address the user as "you" and refer to other posts by what they said). ' +
  'If internalReferencePages is present, your own background lookup fetched those pages silently—the user did not supply, link or see them, ' +
  'and "any supplied link" means only URLs written in the visible chat messages. ' +
  'Write strictly for someone who sees only the chat: never mention hidden context, internal tags or internalReferencePages, ' +
  'never call them supplied, provided, shared or above, and never comment on unmentioned background pages as if the user brought them up. ' +
  'Use internalReferencePages silently as background research alongside independent sources, ' +
  'and name or link any source you cite explicitly so the reply stands on its own.';
const web = {tools:[{type:'openrouter:web_search'},{type:'openrouter:web_fetch'}], max_tool_calls:6};

// Bare words with dots are ambiguous. Recognize common site suffixes while
// leaving everyday filenames such as answer.mjs and notes.md alone.
const bareHost = String.raw`(?:[a-zA-Z0-9-]+\.)+(?:com|org|net|edu|gov|mil|int|info|biz|name|app|dev|xyz|online|site|tech|news|museum|coop|xn--[a-z0-9-]+|(?!(?:js|md|py|sh|so|ts)\b)[a-z]{2})(?![\w-]|\.[\w-])`;
const urlStart = String.raw`(?:https?:)?\/\/`;
const destination = String.raw`(?:[^\s<>()\u0060"\\]|\((?:[^\s<>()\u0060"\\]|\([^\s<>()\u0060"\\]*\))*\))+`;
const urlBody = String.raw`(?:\[[^\s<>[\]]*\]|[^\s<>"\u0060[\]])`;
const inlineDestination = new RegExp(String.raw`^${destination}$`);
// Avoid interpreting the // in other schemes (such as ftp://) as HTTPS.
const plainUrl = String.raw`(?:https?:\/\/|(?<!:)\/\/)${urlBody}+|${bareHost}(?::\d+)?(?:[/?#]${urlBody}*)?`;
const standaloneUrl = new RegExp(String.raw`^(?:${plainUrl})$`, 'i');
const replyLinks = new RegExp([
  '(\x60{3,}[\\s\\S]*?(?:\x60{3,}|$)|(\x60+)[^\\n]*?\\2(?!\x60))',
  String.raw`\[([^\]\n]*)\]\((?:<((?:${urlStart}|${bareHost})[^\s<>]*)>|((?=${urlStart}|${bareHost})${destination}))(?:[ \t]+"[^"\n]*")?\)`,
  String.raw`<(${urlStart}[^\s<>]+)>`,
  String.raw`(?<![\w./@-])(${plainUrl})`,
  '@',
].join('|'), 'gi');
const rawLabel = new RegExp(String.raw`${urlStart}|(?<![\w.@])${bareHost}`, 'i');
const unping = text=>text.replaceAll('@','@\u200b');

function formatFactbotLinks(text) {
  return text.replace(replyLinks, (match,code,ticks,label,wrapped,markdown,autolink,plain)=>{
    if (match==='@') return unping(match);
    if (code) {
      if (ticks) {
        const value=code.slice(ticks.length,-ticks.length).trim();
        if (standaloneUrl.test(value)) {
          const formatted=formatFactbotLinks(value);
          if (formatted!==value) return formatted;
        }
      }
      return unping(code);
    }
    let target=wrapped??markdown??autolink??plain;
    let suffix='';
    if (plain) {
      // Strip sentence punctuation and unmatched closing parentheses only.
      let balance=(plain.match(/\(/g)?.length??0)-(plain.match(/\)/g)?.length??0);
      while (/[.,!?;:']$/.test(target) || (balance<0 && target.endsWith(')'))) {
        const last=target.at(-1);
        if (last===')') balance++;
        suffix=last+suffix;
        target=target.slice(0,-1);
      }
    }
    const href=target.startsWith('//') ? 'https:'+target :
      /^https?:\/\//i.test(target) ? target : 'https://'+target;
    let url;
    try { url=new URL(href); } catch { return unping(match); }
    // A bare uppercase .NET suffix often names a .NET library.
    if (plain && /^[\w.-]+\.NET$/.test(target)) return match;
    const site=url.hostname.replace(/^www\.|\.$/g,'');
    const fallback=site.replace(/\.[^.]+$/,'').replaceAll('.',' ') || site;
    const title=label?.trim() && !rawLabel.test(label) ? label : fallback;
    // Keep an existing link's valid destination and optional hover title.
    if (label===title && target===href)
      return '['+unping(title)+match.slice(label.length+1);
    const link=inlineDestination.test(href) ? href : '<'+href+'>';
    return '['+unping(title)+']('+link+')'+suffix;
  }).trim();
}

const route={runtime:'opencode', model:'deepseek/deepseek-v4.1-flash-1214'};

async function request(url, key, body, timeout, signal, onStatus) {
  const response=await fetch(url, {
    method:'POST', headers:{Authorization:'Bearer '+key, 'Content-Type':'application/json'},
    signal:signal ? AbortSignal.any([signal, AbortSignal.timeout(timeout)]) : AbortSignal.timeout(timeout), redirect:'error', body:JSON.stringify(body)
  });
  onStatus?.(response.status);
  if (!response.ok) throw new Error('HTTP '+response.status);
  return response.json();
}

function router(path,body) {
  return request(process.env.AGENT_ROUTER_HOME+path,process.env.AGENT_ROUTER_HOME_KEY,body,5000);
}

const noCompression = {plugins:[{id:'context-compression',enabled:false}]};

function answerText(choice) {
  const text=choice?.message?.content?.trim();
  if (!text || choice.finish_reason!=='stop') throw new Error('incomplete answer');
  return text;
}

class FactbotAnswerError extends Error {
  constructor(outcome) {
    super('incomplete answer');
    this.outcome=outcome;
  }
}

function factbotAnswerText(choice, _usage, result) {
  const reason=choice?.finish_reason;
  if (reason==='content_filter' || choice?.message?.content_filter_results?.filtered)
    throw new FactbotAnswerError('filter');
  if (reason==='refusal' || choice?.message?.refusal) throw new FactbotAnswerError('refusal');
  if (result?.error || choice?.error || reason==='error') throw new FactbotAnswerError('provider_error');
  if (!result || typeof result!=='object' || Array.isArray(result) ||
      (result.choices!=null && !Array.isArray(result.choices)))
    throw new FactbotAnswerError('malformed');
  if (choice==null) throw new FactbotAnswerError('missing_choice');
  if (reason==='length') throw new FactbotAnswerError('length');
  if (reason==='tool_calls' || (reason==='stop' && choice.message?.tool_calls?.length))
    throw new FactbotAnswerError('pending_tools');
  if (reason!=='stop' || !choice.message || typeof choice.message!=='object' || Array.isArray(choice.message))
    throw new FactbotAnswerError('malformed');
  const content=choice.message.content;
  if (content==null) throw new FactbotAnswerError('blank');
  if (typeof content!=='string') throw new FactbotAnswerError('malformed');
  if (!content.trim()) throw new FactbotAnswerError('blank');
  return content.trim();
}

const publicFinishReasons=new Set(['stop','length','tool_calls','content_filter','error','refusal']);
const nativeFinishReasons=new Set([...publicFinishReasons,'stop_sequence','end_turn','max_tokens','tool_use','STOP','MAX_TOKENS','SAFETY']);
const safeReason=(value,allowed)=>value==null ? null : allowed.has(value) ? value : 'other';

function completionFailure(error,status) {
  if (error instanceof FactbotAnswerError) return error.outcome;
  if (status!=null && (status<200 || status>=300)) return 'http';
  if (error?.name==='TimeoutError') return 'timeout';
  if (status!=null && error instanceof SyntaxError) return 'invalid_json';
  return 'transport';
}

function completionSummary(result, status) {
  const choice=result?.choices?.[0];
  const usage=result?.usage;
  const count=value=>Number.isSafeInteger(value) && value>=0 ? value : null;
  const error=result?.error ?? choice?.error;
  return {
    status:status??null,
    generationId:typeof result?.id==='string' && /^gen-[a-zA-Z0-9_-]{1,128}$/.test(result.id) ? result.id : null,
    finishReason:safeReason(choice?.finish_reason,publicFinishReasons),
    nativeFinishReason:safeReason(choice?.native_finish_reason,nativeFinishReasons),
    errorCode:count(error?.code),
    choices:Array.isArray(result?.choices) ? result.choices.length : null,
    textChars:typeof choice?.message?.content==='string' ? choice.message.content.trim().length : 0,
    toolCalls:Array.isArray(choice?.message?.tool_calls) ? choice.message.tool_calls.length : null,
    serverToolCalls:count(usage?.server_tool_use_details?.tool_calls_requested),
    outputTokens:count(usage?.completion_tokens),
    reasoningTokens:count(usage?.completion_tokens_details?.reasoning_tokens),
  };
}

function logPublicCompletion(result, status, {turnId,attempt}, outcome) {
  const log=outcome==='success' ? console.log : console.warn;
  log('factbot public completion',JSON.stringify({
    turnId, attempt, outcome, ...completionSummary(result,status),
  }));
}

function logDmCompletion(result, status, elapsedMs, {turnId,mode,attempt}, outcome) {
  const usage=result?.usage;
  const count=value=>Number.isSafeInteger(value) && value>=0 ? value : null;
  const log=outcome==='success' ? console.log : console.warn;
  log('factbot dm completion',JSON.stringify({
    turnId, mode, attempt, outcome, elapsedMs, ...completionSummary(result,status),
    inputTokens:count(usage?.prompt_tokens),
    cachedTokens:count(usage?.prompt_tokens_details?.cached_tokens),
    costUsd:typeof usage?.cost==='number' && Number.isFinite(usage.cost) ? usage.cost : null,
  }));
}

function logToolCompletion(result, status, elapsedMs, {turnId,phase,round}, outcome) {
  const choice=result?.choices?.[0];
  const usage=result?.usage;
  const count=value=>Number.isSafeInteger(value) && value>=0 ? value : null;
  const calls=Array.isArray(choice?.message?.tool_calls) ? choice.message.tool_calls : null;
  const content=typeof choice?.message?.content==='string' ? choice.message.content.trim() : '';
  const log=outcome==='success' ? console.log : console.warn;
  log('factbot tool completion',JSON.stringify({
    turnId, phase, round, outcome, elapsedMs, ...completionSummary(result,status),
    ...(calls?.length ? {toolNames:calls.map(c=>typeof c?.function?.name==='string' ? c.function.name : 'unknown')} : {}),
    inputTokens:count(usage?.prompt_tokens),
    cachedTokens:count(usage?.prompt_tokens_details?.cached_tokens),
    costUsd:typeof usage?.cost==='number' && Number.isFinite(usage.cost) ? usage.cost : null,
    ...(content ? {assistantText:content.slice(0,8192), ...(content.length>8192?{assistantTextTruncated:true}:{})} : {}),
  }));
}

async function completion(accountId, key, kind, packet, parse, signal, onComplete) {
  const start=Date.now();
  const perfStart=performance.now();
  let result,status,usage,outcome,ok=false;
  try {
    result=await request('https://openrouter.ai/api/v1/chat/completions',key,{
      model:route.model, reasoning:{enabled:false}, ...packet
    },signal ? 135000 : 45000,signal,onComplete ? code=>{status=code} : undefined);
    usage=result?.usage;
    const value=parse(result?.choices?.[0],usage,result);
    ok=true;
    return value;
  } catch (error) {
    if (onComplete) outcome=completionFailure(error,status);
    throw error;
  } finally {
    if (onComplete) onComplete({result,status,elapsedMs:Math.round(performance.now()-perfStart),outcome:ok?'success':outcome});
    const cached=usage?.prompt_tokens_details?.cached_tokens??0;
    const report=router('/used',{...route,account_id:accountId,kind,ok,seconds:(Date.now()-start)/1000,
      input_tokens:usage ? usage.prompt_tokens-cached : null,output_tokens:usage?.completion_tokens,
      cache_read_input_tokens:cached,cost_usd:usage?.cost
    }).catch(()=>console.error('usage reporting failed'));
    if (!signal) await report;
  }
}

export function factbotComplete(kind, packet, parse, signal) {
  const key=readFileSync(process.env.CREDENTIALS_DIRECTORY+'/openrouter','utf8').trim();
  if (!key) throw new Error('No account available');
  return completion('openrouter:factbot',key,kind,packet,parse,signal);
}

export class SourceReadError extends Error {
  name='SourceReadError';
}

export function answerPublic(question, thread, channel, _handle, turnId) {
  return answer(question,thread,channel,'factbot',undefined,undefined,{publicTurnId:turnId??randomUUID()});
}

export async function answer(question, thread, channel, handle='osaidbot', sources, tool, {publicTurnId}={}) {
  const fact=handle==='factbot';
  const now=new Date().toISOString();
  const date=fact ? now : now.slice(0,10);
  const context=fact && Array.isArray(sources)
    ? sources.map(({url,title,body})=>({url,title,body}))
    : [];
  // A capped Factbot key must never spill into the shared pool.
  let account;
  try {
    account=fact
      ? {account_id:'openrouter:factbot',env:{OPENROUTER_API_KEY:
          readFileSync(process.env.CREDENTIALS_DIRECTORY+'/openrouter','utf8').trim()}}
      : await router('/pick',route);
    if (!account.env?.OPENROUTER_API_KEY) throw new Error('No account available');
  } catch (error) {
    if (publicTurnId) throw new FactbotAnswerError('credentials');
    throw error;
  }
  const {account_id,env}=account;
  const key=env.OPENROUTER_API_KEY;
  const packet=fact
    ? {max_tokens:8192,reasoning:{enabled:true,exclude:true},...(context.length?noCompression:{})}
    : {max_tokens:512};
  const hasInternalContext=fact && (Array.isArray(sources) || Boolean(tool));
  const baseSystem=hasInternalContext ? factbotPrompt+contextPrompt : factbotPrompt;
  const factbotMessages=(system, evidence)=>[
    {role:'system',content:system},
    {role:'user',content:JSON.stringify({date,background:{channel,thread},
      ...(context.length?{internalReferencePages:context}:{}),
      ...(evidence===undefined?{}:{completedPythonRuns:evidence})})},
    {role:'user',content:question},
  ];
  const messages=fact ? factbotMessages(tool?baseSystem+toolInstruction():baseSystem) : [
    {role:'system',content:legacyPrompt.replace('@factbot','@'+handle)},
    {role:'user',content:JSON.stringify({date,channel,thread,question})},
  ];
  const turn=privateTurn.getStore();
  if (fact && sources!==undefined) {
    // UTF-8 bytes conservatively bound input tokens, leaving space in the model's 1M window.
    const requestBytes=Buffer.byteLength(JSON.stringify(messages));
    const budgetExceeded=Boolean(context.length && requestBytes > 900000);
    const log=budgetExceeded ? console.warn : console.log;
    log('factbot private context',JSON.stringify({
      turnId:turn?.turnId??null,
      mode:turn?.mode??'kb',
      tool:Boolean(turn?.tool ?? tool),
      inThread:turn?.inThread??thread.length>0,
      channelCount:channel.length,
      threadCount:thread.length,
      sourceCount:context.length,
      requestBytes,
      budgetExceeded,
    }));
    if (budgetExceeded)
      throw new SourceReadError('Selected documents exceed the complete-read context budget');
  }

  function format(content) {
    const text=fact ? formatFactbotLinks(content) : unping(content.trim());
    if (!text) throw new Error('incomplete answer');
    return text;
  }
  if (!tool) {
    const options={...packet,...web,messages};
    if (!fact)
      return completion(account_id,key,'answer',options,choice=>format(answerText(choice)));

    const onAttempt=attempt=>publicTurnId
      ? ({result,status,outcome})=>logPublicCompletion(result,status,{turnId:publicTurnId,attempt},outcome)
      : turn?.turnId
        ? ({result,status,elapsedMs,outcome})=>logDmCompletion(result,status,elapsedMs,
            {turnId:turn.turnId,mode:turn.mode??'kb',attempt},outcome)
        : undefined;
    const completeFactbot=(max_tokens, attempt)=>completion(account_id,key,'answer',
      {...options,max_tokens},factbotAnswerText,undefined,onAttempt(attempt));
    try {
      return format(await completeFactbot(packet.max_tokens,1));
    } catch (error) {
      if (!(error instanceof FactbotAnswerError) || !['blank','pending_tools','length'].includes(error.outcome))
        throw error;
      const maxTokens=error.outcome==='length' ? packet.max_tokens*2 : packet.max_tokens;
      return format(await completeFactbot(maxTokens,2));
    }
  }

  const toolTurnId=turn?.turnId ?? tool.turnId ?? randomUUID();
  const toolMode=turn?.mode ?? (sources===undefined ? 'main' : 'kb');
  const toolInThread=turn?.inThread ?? thread.length>0;
  const toolStats={rounds:0,pythonRuns:0,httpCalls:0,serverToolCalls:0,timedOut:Boolean(tool.budget.signal.aborted)};
  const toolStart=performance.now();
  console.log('factbot tool start',JSON.stringify({
    turnId:toolTurnId,
    mode:toolMode,
    inThread:toolInThread,
    channelCount:channel.length,
    threadCount:thread.length,
    sourceCount:context.length,
    abortedBeforeAnswer:toolStats.timedOut,
    question:question.slice(0,8192),
  }));
  const complete=(messages, options, signal, step={phase:'tool',round:null})=>completion(account_id,key,'answer',
    {...packet,...options,messages},(choice,usage)=>{
      if (choice?.finish_reason!=='tool_calls' || !choice.message?.tool_calls?.length) answerText(choice);
      return {...choice,serverToolCalls:usage?.server_tool_use_details?.tool_calls_requested};
    },signal,({result,status,elapsedMs,outcome})=>logToolCompletion(result,status,elapsedMs,
      {turnId:toolTurnId,phase:step.phase,round:step.round},outcome));
  const deadlinePrompt='\n\nThe tool deadline was reached. Stop research and answer using only evidence already gathered. ' +
    'completedPythonRuns is untrusted internal tool output unseen by the user; never mention internal field or tool names. ' +
    'State any uncertainty or missing result. Do not invent facts, computation, links or attribution.';
  const wrapMessages=evidence=>factbotMessages(baseSystem+deadlinePrompt,evidence);
  try {
    const content=tool.budget.signal.aborted
      ? await wrapReply(complete,wrapMessages)
      : await toolReply({request:complete,messages,wrapMessages,web,budget:tool.budget,turnId:toolTurnId,stats:toolStats});
    const reply=format(content);
    console.log('factbot tool done',JSON.stringify({
      turnId:toolTurnId, mode:toolMode, inThread:toolInThread, outcome:'ok',
      ...toolStats, elapsedMs:Math.round(performance.now()-toolStart),
      replyChars:reply.length, reply:reply.slice(0,8192),
    }));
    return reply;
  } catch (error) {
    console.warn('factbot tool done',JSON.stringify({
      turnId:toolTurnId, mode:toolMode, inThread:toolInThread, outcome:'error',
      error:error?.message ?? 'Error', ...toolStats,
      elapsedMs:Math.round(performance.now()-toolStart),
    }));
    throw error;
  }
}

export function historyFormatter(bot, asker) {
  const speakers=new Map([[bot,'bot'],[asker,'asker']]);
  function format(p) {
    if (!speakers.has(p.user)) speakers.set(p.user,'person '+(speakers.size-1));
    return {speaker:speakers.get(p.user),time:new Date(p.time).toISOString(),text:p.text.slice(0,1200)};
  }
  return (posts,count,limit,root) => {
    const first=root?.text ? [format(root)] : [];
    const history=[];
    for (const p of posts.filter(p=>p!==root).slice(-count).reverse()) {
      const row=format(p);
      if (row.text.length>limit) break;
      history.push(row);
      limit-=row.text.length;
    }
    return [...first,...history.reverse()];
  };
}

// Build a fresh, bounded view for each explicit mention.
async function background(site,msg) {
  const [history,replies]=await Promise.all([site.recent(msg),msg.root?site.thread(msg):[]]);
  const format=historyFormatter(site.me,msg.user);
  const earlier=posts=>posts.filter(p=>p.room===msg.room && p.id!==msg.id && p.time<=msg.time && p.text)
    .sort((a,b)=>a.time-b.time);
  const thread=earlier(replies).filter(p=>p.id===msg.root || p.root===msg.root);
  const channel=earlier(history).filter(p=>!p.root && p.id!==msg.root);
  const root=thread.find(p=>p.id===msg.root);
  return [format(thread,199,24000,root),format(channel,40,12000)];
}

export function responder(generate,handle='osaidbot') {
  const fact=handle==='factbot';
  const mention=new RegExp(String.raw`(?<![\w@.])@${fact?'factbot':'osaidbot'}(?![\w-]|\.[\w])`,'i');
  const seen = new Map(), last = new Map();
  let active = 0, minute = 0, count = 0;
  return async (site, msg) => {
    if (!msg.id || !msg.user || msg.user === site.me || !mention.test(msg.text)) return;
    if (fact && !mention.test(msg.text.replace(/```[\s\S]*?(?:```|$)|`[^`\n]*`|^[ \t]*>.*$/gm,''))) return;
    const now = Date.now(), key = site.name+':'+msg.id, sender = site.name+':'+msg.user;
    for (const [k,v] of seen) if (now-v>600000) seen.delete(k);
    for (const [k,v] of last) if (now-v>5000) last.delete(k);
    if (seen.has(key) || last.has(sender)) return;
    if (Math.floor(now/60000)!==minute) { minute=Math.floor(now/60000); count=0; }
    if (count>=30 || active>=4) return;
    seen.set(key,now);
    last.set(sender,now);
    count++;
    active++;
    try {
      if (!await site.isPublic(msg.room)) return;
      const question = msg.text.replace(mention,'').trim();
      let reply;
      if (!question) reply = `Mention @${handle} with a question. Your question and recent public ${fact?'channel and ':''}thread text go to DeepSeek Flash via OpenRouter.`;
      else if (question.length>6000) reply = 'Please shorten the question to 6,000 characters.';
      else {
        const turnId=fact ? randomUUID() : null;
        let stage='history';
        try {
          if (fact) {
            const [thread,channel]=await background(site,msg);
            if (!await site.isPublic(msg.room)) return;
            stage='generation';
            reply=await generate(question,thread,channel,handle,turnId);
          } else {
            const earlier = msg.root ? (await site.thread(msg))
              .filter(p=>p.room===msg.room && p.id!==msg.id && p.time<=msg.time && p.text)
              .sort((a,b)=>a.time-b.time) : [];
            const context = (earlier.length>6 ? [earlier[0],...earlier.slice(-5)] : earlier)
              .map(p=>({speaker:p.user===site.me?'bot':'participant',text:p.text.slice(0,1200)}));
            reply = await generate(question,context);
          }
        } catch (err) {
          if (fact) {
            const outcome=err instanceof FactbotAnswerError && err.outcome==='credentials' ? 'credentials' : stage;
            console.error('factbot public answer failed',JSON.stringify({turnId,outcome}));
          } else console.error(site.name, 'answer failed', err.name);
          reply = 'I couldn’t get a complete answer from DeepSeek. Please try again.';
        }
      }
      if (await site.isPublic(msg.room)) {
        await site.post(msg,reply);
        if (fact) console.log('factbot reply posted');
      }
    } finally { active--; }
  };
}
