import {AsyncLocalStorage} from 'node:async_hooks';
import {randomUUID} from 'node:crypto';
import {readFileSync} from 'node:fs';
import {MAX_IMAGE_ROUNDS, prepareTurnImages, selectHistoryPosts, viewImageTool} from './images.mjs';
import {progressReaction, toolInstruction, toolReply, wrapReply} from './tool-mode.mjs';

export const privateTurn = new AsyncLocalStorage();
// The AbortSignal of the current Factbot turn's generation deadline.
export const turnDeadline = new AsyncLocalStorage();
export const incompleteReply = 'I couldn’t get a complete answer from DeepSeek. Please try again.';

const factbotPrompt = readFileSync(new URL('./factbot.txt', import.meta.url), 'utf8');
const legacyPrompt = readFileSync(new URL('./osaidbot-legacy.txt', import.meta.url), 'utf8');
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
const blockedMentions = new Set(['all','channel','here','everyone','group','factbot','osaidbot']);
const speakerHandle = /^@([a-z0-9][a-z0-9._-]{0,63})$/i;

function contextMentions(bg) {
  const allowed=new Set();
  const add=speaker=>{
    const name=typeof speaker==='string' ? speaker.match(speakerHandle)?.[1]?.toLowerCase() : null;
    if (name && !blockedMentions.has(name)) allowed.add(name);
  };
  add(bg?.asker);
  for (const list of [bg?.channel,bg?.thread,bg?.linkedPosts]) {
    if (!Array.isArray(list)) continue;
    for (const item of list) {
      add(item?.speaker);
      add(item?.threadRoot?.speaker);
    }
  }
  return allowed;
}

function formatFactbotLinks(text, allowedMentions) {
  return text.replace(replyLinks, (match,code,ticks,label,wrapped,markdown,autolink,plain,offset,full)=>{
    if (match==='@') {
      if (allowedMentions?.size && (offset===0 || !/[\w.@]/.test(full[offset-1]))) {
        const handle=full.slice(offset+1).match(/^([a-z0-9][a-z0-9._-]*)/i)?.[1]?.toLowerCase();
        if (handle) {
          const clean=handle.replace(/\.+$/,'');
          if ((allowedMentions.has(handle) && !blockedMentions.has(handle)) ||
              (clean && allowedMentions.has(clean) && !blockedMentions.has(clean)))
            return '@';
        }
      }
      return unping(match);
    }
    if (code) {
      if (ticks) {
        const value=code.slice(ticks.length,-ticks.length).trim();
        if (standaloneUrl.test(value)) {
          const formatted=formatFactbotLinks(value,allowedMentions);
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

function logPublicCompletion(result, status, elapsedMs, {turnId,attempt}, outcome) {
  const log=outcome==='success' ? console.log : console.warn;
  log('factbot public completion',JSON.stringify({
    turnId, attempt, outcome, elapsedMs, ...completionSummary(result,status),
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

async function completion(accountId, key, kind, packet, parse, signal, onComplete, timeout=45000) {
  // No request (and so no log or usage row) starts once the turn deadline has passed.
  const turn=turnDeadline.getStore();
  turn?.throwIfAborted();
  const start=Date.now();
  const perfStart=performance.now();
  let result,status,usage,outcome,ok=false;
  try {
    result=await request('https://openrouter.ai/api/v1/chat/completions',key,{
      model:route.model, reasoning:{enabled:false}, ...packet
    },timeout,signal && turn ? AbortSignal.any([signal,turn]) : signal ?? turn,onComplete ? code=>{status=code} : undefined);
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

function readFactbotKey() {
  const key=readFileSync(process.env.CREDENTIALS_DIRECTORY+'/openrouter','utf8').trim();
  if (!key) throw new Error('No account available');
  return key;
}

export function factbotComplete(kind, packet, parse, signal) {
  return completion('openrouter:factbot',readFactbotKey(),kind,packet,parse,signal);
}

export class SourceReadError extends Error {
  name='SourceReadError';
}

export function answerPublic(question, thread, channel, _handle, turnId, linkedPosts, asker, images) {
  return answer(question,thread,channel,'factbot',undefined,undefined,{
    publicTurnId:turnId??randomUUID(),linkedPosts,asker,...(images?{images}:{}),
  });
}

export function createPublicAnswer(lookup) {
  if (!lookup) return answerPublic;
  return async (question, thread, channel, _handle, turnId=randomUUID(), linkedPosts=[], asker, images) => {
    try { readFactbotKey(); }
    catch { throw new FactbotAnswerError('credentials'); }
    const inThread=thread.length>0;
    const kbQuestion=images?.buildQuestionText ? images.buildQuestionText(question) : question;
    let sources=[];
    try {
      sources=await lookup(kbQuestion,{
        thread,channel,linkedPosts,asker,
        ...(images?.kbImageParts?.length ? {imageParts:images.kbImageParts} : {}),
        turn:{turnId,scope:'public',inThread},
      });
    } catch {
      console.warn('factbot public kb',JSON.stringify({
        turnId,inThread,selectionOutcome:'error',selectedIds:[],selected:[],
      }));
    }
    const opts={publicTurnId:turnId,linkedPosts,asker,...(images?{images}:{})};
    try {
      return await answer(question,thread,channel,'factbot',sources,undefined,opts);
    } catch (error) {
      if (error instanceof SourceReadError)
        return answer(question,thread,channel,'factbot',[],undefined,opts);
      throw error;
    }
  };
}

export async function answer(question, thread, channel, handle='osaidbot', sources, tool, {publicTurnId, linkedPosts=[], asker, images}={}) {
  const fact=handle==='factbot';
  const now=new Date().toISOString();
  const date=fact ? now : now.slice(0,10);
  const context=fact && Array.isArray(sources)
    ? sources.map(({url,title,body})=>({url,title,body}))
    : [];
  const linked=fact && Array.isArray(linkedPosts) ? linkedPosts : [];
  // A capped Factbot key must never spill into the shared pool.
  let account;
  try {
    account=fact
      ? {account_id:'openrouter:factbot',env:{OPENROUTER_API_KEY:readFactbotKey()}}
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
  const inThread=thread.length>0;
  const bg={...(asker?{asker}:{}),...(inThread?{thread,channel}:{channel,thread}),...(linked.length?{linkedPosts:linked}:{})};
  const allowedMentions=fact ? contextMentions(bg) : undefined;
  const userContent=fact && images?.buildUserContent ? images.buildUserContent(question) : question;
  const textQuestion=fact && images?.buildQuestionText ? images.buildQuestionText(question) : question;
  const factbotMessages=(system, evidence, finalUser=userContent)=>[
    {role:'system',content:system},
    {role:'user',content:JSON.stringify({date,replyScope:inThread?'thread':'channel',background:bg,
      ...(context.length?{internalReferencePages:context}:{}),
      ...(evidence===undefined?{}:{completedPythonRuns:evidence})})},
    {role:'user',content:finalUser},
  ];
  const systemPrompt=tool?factbotPrompt+toolInstruction():factbotPrompt;
  const messages=fact ? factbotMessages(systemPrompt) : [
    {role:'system',content:legacyPrompt.replace('@factbot','@'+handle)},
    {role:'user',content:JSON.stringify({date,channel,thread,question})},
  ];
  const turn=privateTurn.getStore();
  if (fact && sources!==undefined) {
    // UTF-8 bytes of text messages conservatively bound text input tokens (excluding base64 image payloads).
    const requestBytes=Buffer.byteLength(JSON.stringify(factbotMessages(systemPrompt,undefined,textQuestion)));
    const budgetExceeded=Boolean(context.length && requestBytes > 900000);
    const log=budgetExceeded ? console.warn : console.log;
    const label=publicTurnId ? 'factbot public context' : 'factbot private context';
    const imageMeta={
      ...(images?.uploadedImageCount ? {uploadedImages:images.uploadedImageCount,uploadedImageBytes:images.uploadedImageBytes} : {}),
      ...(images?.contextImageCount ? {contextImages:images.contextImageCount} : {}),
    };
    log(label,JSON.stringify(publicTurnId ? {
      turnId:publicTurnId,
      inThread:thread.length>0,
      channelCount:channel.length,
      threadCount:thread.length,
      ...(linked.length?{linkedCount:linked.length}:{}),
      sourceCount:context.length,
      requestBytes,
      budgetExceeded,
      ...imageMeta,
    } : {
      turnId:turn?.turnId??null,
      mode:turn?.mode??'kb',
      tool:Boolean(turn?.tool ?? tool),
      inThread:turn?.inThread??thread.length>0,
      channelCount:channel.length,
      threadCount:thread.length,
      ...(linked.length?{linkedCount:linked.length}:{}),
      sourceCount:context.length,
      requestBytes,
      budgetExceeded,
      ...imageMeta,
    }));
    if (budgetExceeded)
      throw new SourceReadError('Selected documents exceed the complete-read context budget');
  }

  function format(content) {
    const text=fact ? formatFactbotLinks(content,allowedMentions) : unping(content.trim());
    if (!text) throw new Error('incomplete answer');
    return text;
  }
  if (!tool) {
    const options={...packet,...web,messages};
    if (!fact)
      return completion(account_id,key,'answer',options,choice=>format(answerText(choice)));

    const onAttempt=attempt=>publicTurnId
      ? ({result,status,elapsedMs,outcome})=>logPublicCompletion(result,status,elapsedMs,{turnId:publicTurnId,attempt},outcome)
      : turn?.turnId
        ? ({result,status,elapsedMs,outcome})=>logDmCompletion(result,status,elapsedMs,
            {turnId:turn.turnId,mode:turn.mode??'kb',attempt},outcome)
        : undefined;

    if (!images?.resolver?.hasUnloaded()) {
      const completeFactbot=(max_tokens, attempt)=>completion(account_id,key,'answer',
        {...options,max_tokens},factbotAnswerText,undefined,onAttempt(attempt),300000);
      try {
        return format(await completeFactbot(packet.max_tokens,1));
      } catch (error) {
        if (!(error instanceof FactbotAnswerError) || !['blank','pending_tools','length'].includes(error.outcome))
          throw error;
        const maxTokens=error.outcome==='length' ? packet.max_tokens*2 : packet.max_tokens;
        return format(await completeFactbot(maxTokens,2));
      }
    }

    const loopMessages=[...messages];
    let webLeft=web.max_tool_calls;
    let attempt=0;
    let retried=false;
    const parseStep=allowView=>(choice,usage,result)=>{
      if (allowView && (choice?.finish_reason==='tool_calls' || choice?.finish_reason==='stop') &&
          Array.isArray(choice.message?.tool_calls) &&
          choice.message.tool_calls.some(c=>c?.function?.name==='view_image')) {
        return {
          kind:'view_image',
          choice,
          usedWeb:usage?.server_tool_use_details?.tool_calls_requested ?? 0,
        };
      }
      return {kind:'final',text:factbotAnswerText(choice,usage,result)};
    };
    for (let round=0; round<=MAX_IMAGE_ROUNDS; round++) {
      const canView=round<MAX_IMAGE_ROUNDS && images.resolver.hasUnloaded();
      const tools=[...(webLeft>0 ? web.tools : []), ...(canView ? [viewImageTool] : [])];
      const stepOptions={
        ...packet,
        ...(tools.length ? {tools} : {}),
        ...(webLeft>0 ? {max_tool_calls:webLeft} : {}),
        messages:loopMessages,
      };
      let step;
      try {
        step=await completion(account_id,key,'answer',stepOptions,parseStep(canView),undefined,onAttempt(++attempt),300000);
      } catch (error) {
        if (retried || !(error instanceof FactbotAnswerError) || !['blank','pending_tools','length'].includes(error.outcome))
          throw error;
        retried=true;
        const maxTokens=error.outcome==='length' ? packet.max_tokens*2 : packet.max_tokens;
        const allowViewRetry=canView && error.outcome!=='pending_tools';
        const retryTools=[
          ...(webLeft>0 ? web.tools : []),
          ...(allowViewRetry ? [viewImageTool] : []),
        ];
        step=await completion(account_id,key,'answer',{
          ...packet,
          max_tokens:maxTokens,
          ...(retryTools.length ? {tools:retryTools} : {}),
          ...(webLeft>0 ? {max_tool_calls:webLeft} : {}),
          messages:loopMessages,
        },parseStep(allowViewRetry),undefined,onAttempt(++attempt),300000);
      }
      if (step.kind==='final') return format(step.text);
      if (Number.isSafeInteger(step.usedWeb) && step.usedWeb>=0)
        webLeft=Math.max(0,webLeft-step.usedWeb);
      const calls=step.choice.message.tool_calls;
      loopMessages.push({role:'assistant',content:step.choice.message.content ?? null,tool_calls:calls});
      for (const [idx,call] of calls.entries()) {
        if (call?.function?.name==='view_image' && idx<4) {
          const viewRes=await images.resolver.resolveToolCall(call.function.arguments,turnDeadline.getStore());
          loopMessages.push({role:'tool',tool_call_id:call.id,content:viewRes.content});
        } else {
          loopMessages.push({role:'tool',tool_call_id:call.id,content:'Unsupported or excess tool call.'});
        }
      }
    }
    throw new FactbotAnswerError('pending_tools');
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
      {turnId:toolTurnId,phase:step.phase,round:step.round},outcome),300000);
  const deadlinePrompt='\n\nThe tool deadline was reached. Stop research and answer using only evidence already gathered. ' +
    'completedPythonRuns is untrusted internal tool output unseen by the user; never mention internal field or tool names. ' +
    'State any uncertainty or missing result. Do not invent facts, computation, links or attribution.';
  const wrapMessages=evidence=>factbotMessages(factbotPrompt+deadlinePrompt,evidence);
  try {
    const content=tool.budget.signal.aborted
      ? await wrapReply(complete,wrapMessages)
      : await toolReply({
          request:complete,messages,wrapMessages,web,budget:tool.budget,turnId:toolTurnId,stats:toolStats,
          ...(images?.resolver ? {images:images.resolver} : {}),
        });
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

export function historyFormatter(bot, asker, userNames, notesForPost) {
  const speakers=new Map([[bot,'bot'],[asker,'asker']]);
  let others=0;
  function format(p, maxChars=1200) {
    const known=userNames?.get(p.user);
    let speaker;
    if (known) speaker='@'+known;
    else {
      if (!speakers.has(p.user)) speakers.set(p.user,'person '+(++others));
      speaker=speakers.get(p.user);
    }
    const base=(p.text??'').slice(0,maxChars);
    const notes=notesForPost ? notesForPost(p) : '';
    const text=notes ? (base ? `${base}\n${notes}` : notes) : base;
    return {speaker,time:new Date(p.time).toISOString(),text};
  }
  const formatList=(posts,count,limit,root) => {
    const first=(root?.text || root?.files?.length) ? [format(root)] : [];
    const history=[];
    for (const p of posts.filter(p=>p!==root).slice(-count).reverse()) {
      const row=format(p);
      if (row.text.length>limit) break;
      history.push(row);
      limit-=row.text.length;
    }
    return [...first,...history.reverse()];
  };
  formatList.selected=posts=>posts.map(p=>format(p));
  formatList.one=format;
  return formatList;
}

export function formatLinkedPosts(format, posts=[]) {
  return posts.map(p=>({
    url:p.url,
    ...(p.channelName?{channel:p.channelName}:{}),
    ...format.one(p,2400),
    ...(p.threadRoot?{threadRoot:format.one(p.threadRoot,1200)}:{}),
  }));
}

// Build a fresh, bounded view for each explicit mention.
async function background(site,msg,question) {
  const signal=turnDeadline.getStore();
  const [history,replies]=await Promise.all([site.recent(msg),msg.root?site.thread(msg):[]]);
  const earlier=posts=>posts.filter(p=>p.room===msg.room && p.id!==msg.id && p.time<=msg.time && (p.text || p.files?.length))
    .sort((a,b)=>a.time-b.time);
  const threadPosts=earlier(replies).filter(p=>p.id===msg.root || p.root===msg.root);
  const channelPosts=earlier(history).filter(p=>!p.root && p.id!==msg.root);
  const root=threadPosts.find(p=>p.id===msg.root);
  const linkedRaw=site.linkedPosts
    ? await site.linkedPosts([question,...threadPosts.slice().reverse().map(p=>p.text)],msg,{signal})
    : [];
  const selectedChannel=selectHistoryPosts(channelPosts,40,12000);
  const selectedThread=selectHistoryPosts(threadPosts,199,24000,root);
  const [userNames,turnImages]=await Promise.all([
    site.usernames
      ? site.usernames([site.me,msg.user,...selectedChannel.map(p=>p.user),...selectedThread.map(p=>p.user),
          ...linkedRaw.flatMap(p=>[p.user,p.threadRoot?.user])],{signal})
      : undefined,
    prepareTurnImages(site,{
      channelPosts:selectedChannel,
      threadPosts:selectedThread,
      linkedPosts:linkedRaw,
      msg,
      signal,
    }),
  ]);
  const format=historyFormatter(site.me,msg.user,userNames,turnImages.notesForPost);
  const channel=format.selected(selectedChannel);
  const thread=format.selected(selectedThread);
  const linkedPosts=formatLinkedPosts(format,linkedRaw);
  const askerName=userNames?.get(msg.user);
  const asker=askerName ? '@'+askerName : undefined;
  return [thread,channel,linkedPosts,asker,turnImages];
}

function failureReason(err) {
  if (err instanceof FactbotAnswerError) return err.outcome;
  if (err?.name==='TimeoutError') return 'timeout';
  return /^HTTP \d+$/.test(err?.message) ? err.message : (err?.name ?? 'Error');
}

export function responder(generate,handle='osaidbot',{eyesMs=5000,clockMs=30000,turnMs=300000,turns={active:0,live:new Set()}}={}) {
  const fact=handle==='factbot';
  const mention=new RegExp(String.raw`(?<![\w@.])@${fact?'factbot':'osaidbot'}(?![\w-]|\.[\w])`,'i');
  const seen = new Map(), last = new Map();
  let minute = 0, count = 0;
  return async (site, msg) => {
    if (!msg.id || !msg.user || msg.user === site.me || !mention.test(msg.text)) return;
    if (fact && !mention.test(msg.text.replace(/```[\s\S]*?(?:```|$)|`[^`\n]*`|^[ \t]*>.*$/gm,''))) return;
    if (turns.stopping) return;
    const now = Date.now(), key = site.name+':'+msg.id, sender = site.name+':'+msg.user;
    for (const [k,v] of seen) if (now-v>600000) seen.delete(k);
    for (const [k,v] of last) if (now-v>5000) last.delete(k);
    // Factbot handles every mention on its own; legacy OSAID Bot keeps its per-sender pause.
    if (seen.has(key) || (!fact && last.has(sender))) return;
    if (Math.floor(now/60000)!==minute) { minute=Math.floor(now/60000); count=0; }
    if (count>=30 || turns.active>=4) {
      if (fact) console.warn('factbot public skipped',JSON.stringify({reason:count>=30 ? 'rate' : 'busy'}));
      return;
    }
    seen.set(key,now);
    if (!fact) last.set(sender,now);
    count++;
    turns.active++;
    const started=performance.now();
    const elapsed=()=>Math.round(performance.now()-started);
    const turnId=fact ? randomUUID() : null;
    const progress=fact ? progressReaction(site,msg,{verify:()=>site.isPublic(msg.room),eyesMs,clockMs,turnId,
      startedAt:started,label:'factbot public reaction',turns}) : null;
    try {
      await turnDeadline.run(fact ? AbortSignal.timeout(turnMs) : undefined,async()=>{
        if (!await site.isPublic(msg.room)) return;
        const question = msg.text.replace(mention,'').trim();
        const hasFiles = fact && Boolean(msg.files?.length);
        const helpReply = `Mention @${handle} with a question. Your question and recent public ${fact?'channel and ':''}thread text go to DeepSeek Flash via OpenRouter.`;
        let reply;
        if (!question && !hasFiles) reply = helpReply;
        else if (question.length>6000) reply = 'Please shorten the question to 6,000 characters.';
        else {
          let stage='history';
          try {
            if (fact) {
              const [thread,channel,linkedPosts,asker,turnImages]=await background(site,msg,question);
              if (!await site.isPublic(msg.room)) return;
              if (!question && !turnImages.hasUploads) reply = helpReply;
              else {
                stage='generation';
                reply=turnImages.hasAny
                  ? await generate(question,thread,channel,handle,turnId,linkedPosts,asker,turnImages.options)
                  : (linkedPosts.length || asker)
                    ? await generate(question,thread,channel,handle,turnId,linkedPosts,asker)
                    : await generate(question,thread,channel,handle,turnId);
              }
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
              console.error('factbot public answer failed',JSON.stringify({turnId,outcome,reason:failureReason(err),elapsedMs:elapsed()}));
            } else console.error(site.name, 'answer failed', err.name);
            reply = incompleteReply;
          }
        }
        if (await site.isPublic(msg.room)) {
          await site.post(msg,reply);
          if (fact) console.log('factbot reply posted',JSON.stringify({turnId,elapsedMs:elapsed()}));
        }
      });
    } finally {
      turns.active--;
      await progress?.();
    }
  };
}
