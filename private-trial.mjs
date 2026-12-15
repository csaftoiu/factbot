import {randomUUID} from 'node:crypto';
import {historyFormatter, privateTurn} from './answer.mjs';
import {progressReaction, turnBudget} from './tool-mode.mjs';

const mention = /^@factbot(?:[,:](?=\s|$)|(?=\s|$))\s*/i;
const resetCommand = /^["'“”]?reset(?:\s+(main|kb))?[.!?]*["'“”]?$/i;
const toolPrefix = /^tool(?=\s|$)/i;

const botControlMessages = new Set([
  'Reset to main.',
  'Reset to kb.',
  'Use "reset main" or "reset kb".',
  'Send a question, or use "reset main" or "reset kb".',
  'The private trial is busy. Please try again shortly.',
]);

export function parseQuestion(text) {
  const trimmed = text.trim();
  const input = trimmed.replace(mention, '').trim();
  const reset = input.match(resetCommand);
  if (reset) {
    const branch = reset[1]?.toLowerCase();
    return branch ? {reset: branch, question: ''} : {invalidReset: true, question: ''};
  }
  const isTool = toolPrefix.test(input);
  let question = isTool ? input.slice(4).trim() : input;
  if (isTool && input === trimmed) question = question.replace(mention, '').trim();
  return {question, ...(isTool ? {tool: true} : {})};
}

function isControlPost(post, botId, userId) {
  if (!post?.text) return true;
  if (post.user === botId) return botControlMessages.has(post.text.trim());
  if (post.user === userId) {
    const parsed = parseQuestion(post.text);
    return Boolean(parsed.reset || parsed.invalidReset || !parsed.question);
  }
  return false;
}

export function privateResponder(generate, lookup, {toolMs, eyesMs = 5000, defaultMode = 'kb', resetFloor = 0} = {}) {
  const seen = new Map();
  let active = 0;
  let minute = 0;
  let count = 0;
  let notified = false;
  let resetState = {mode: defaultMode, time: resetFloor, id: null};

  const newerReset = (a, b) => b.time > a.time || (b.time === a.time && b.id && (!a.id || b.id > a.id)) ? b : a;

  return async (site, msg) => {
    const now = Date.now();
    for (const [id, time] of seen) if (now-time > 600000) seen.delete(id);
    if (seen.has(msg.id)) return;
    if (Math.floor(now/60000) !== minute) {
      minute = Math.floor(now/60000);
      count = 0;
      notified = false;
    }
    const limited = active >= 4 || count >= 30;
    if (limited && notified) return;
    seen.set(msg.id, now);
    if (limited) {
      notified = true;
      if (await site.isTrialDM(msg)) await site.post(msg, 'The private trial is busy. Please try again shortly.');
      return;
    }
    active++;
    const perfStart = performance.now();
    const {reset, invalidReset, question, tool} = parseQuestion(msg.text);
    const budget = tool ? turnBudget(toolMs) : undefined;
    const turnId = randomUUID();
    let clearEyes;
    let turnMeta;
    let turnOutcome = 'ok';
    let delivered = false;
    try {
      if (!await site.isTrialDM(msg,budget?.signal)) return;
      if (count >= 30) return;
      count++;
      if (reset) {
        const msgTime = Number.isSafeInteger(msg.time) ? msg.time : resetFloor;
        resetState = newerReset(resetState, {mode: reset, time: Math.max(resetFloor, msgTime), id: msg.id ?? null});
        console.log('factbot private reset', JSON.stringify({mode: reset, inThread: Boolean(msg.root)}));
        await site.post(msg, `Reset to ${reset}.`);
        return;
      }
      if (invalidReset) {
        await site.post(msg, 'Use "reset main" or "reset kb".');
        return;
      }
      if (tool) clearEyes = progressReaction(site, msg, eyesMs-(Date.now()-now), {turnId, startedAt: perfStart});
      let reply;
      if (!question) reply = 'Send a question, or use "reset main" or "reset kb".';
      else if (question.length > 6000) reply = 'Please shorten the question to 6,000 characters.';
      else {
        const turn = {turnId, mode: resetState.mode, ...(tool ? {tool: true} : {}), inThread: Boolean(msg.root)};
        turnMeta = turn;
        let aborted = false;
        await privateTurn.run(turn, async () => {
          let thread = [];
          let channel = [];
          let activeReset = resetState;
          const format = historyFormatter(site.me, msg.user);

          if (site.trialHistory) {
            try {
              budget?.check();
              const history = await site.trialHistory(msg, {
                floorTime: resetFloor,
                isReset: text => Boolean(parseQuestion(text).reset),
                signal: budget?.signal,
              });
              if (!history || !await site.isTrialDM(msg, budget?.signal)) { aborted = true; turnOutcome = 'aborted'; return; }
              for (const p of [...history.recent, ...history.thread]) {
                if (p.user === msg.user && p.time >= resetFloor && (!Number.isSafeInteger(msg.time) || p.time <= msg.time)) {
                  const cmd = parseQuestion(p.text).reset;
                  if (cmd) activeReset = newerReset(activeReset, {mode: cmd, time: p.time, id: p.id});
                }
              }
              resetState = newerReset(resetState, activeReset);
              const afterReset = p => p.time > activeReset.time && p.id !== activeReset.id &&
                !isControlPost(p, site.me, msg.user);
              const channelPosts = history.recent.filter(p => !p.root && p.id !== msg.root && afterReset(p));
              channel = format(channelPosts, 40, 12000);
              if (msg.root) {
                const threadPosts = history.thread.filter(p => (p.id === msg.root || p.root === msg.root) && afterReset(p));
                const root = threadPosts.find(p => p.id === msg.root);
                thread = format(threadPosts, 199, 24000, root);
              }
            } catch (err) {
              if (!budget?.signal.aborted) throw err;
            }
          } else if (msg.root && site.trialThread) {
            try {
              budget?.check();
              const history = await site.trialThread(msg, budget?.signal);
              if (!history || !await site.isTrialDM(msg, budget?.signal)) { aborted = true; turnOutcome = 'aborted'; return; }
              const posts = [history.root, ...history.replies].filter(p =>
                (!Number.isSafeInteger(p?.time) || p.time > activeReset.time) &&
                p?.id !== activeReset.id && !isControlPost(p, site.me, msg.user));
              const root = posts.find(p => p === history.root);
              thread = format(posts, 199, 24000, root);
            } catch (err) {
              if (!budget?.signal.aborted) throw err;
            }
          }

          turn.mode = activeReset.mode;
          const useMain = activeReset.mode === 'main';
          let sources = [];
          if (useMain) {
            console.log('factbot private turn', JSON.stringify(turn));
          } else {
            try {
              budget?.check();
              const selected = await lookup(question, {thread, channel, signal: budget?.signal});
              budget?.check();
              sources = selected;
            } catch {
              console.warn('factbot private lookup', JSON.stringify({
                ...turn, outcome: budget?.signal.aborted ? 'aborted' : 'error'
              }));
              if (!budget?.signal.aborted) {
                turnOutcome = 'lookup_error';
                reply = 'I couldn’t look up OSAI Defense sources. Try again, or send “reset main”.';
              }
            }
          }
          if (!reply) {
            try {
              reply = useMain
                ? (tool
                    ? await generate(question, thread, channel, 'factbot', undefined, {budget})
                    : await generate(question, thread, channel, 'factbot'))
                : (tool
                    ? await generate(question, thread, channel, 'factbot', sources, {budget})
                    : await generate(question, thread, channel, 'factbot', sources));
            } catch (error) {
              turnOutcome = error.name === 'SourceReadError' ? 'source_budget_exceeded' : 'answer_error';
              reply = error.name === 'SourceReadError'
                ? 'I couldn’t read the complete source documents. Try again, or send “reset main”.'
                : 'I couldn’t get a complete answer from DeepSeek. Please try again.';
            }
          }
        });
        if (aborted) return;
      }
      if (await site.isTrialDM(msg)) {
        await site.post(msg, reply);
        delivered = true;
      }
    } finally {
      budget?.close();
      active--;
      await clearEyes?.();
      if (tool && turnMeta) {
        const log = turnOutcome === 'ok' ? console.log : console.warn;
        log('factbot tool turn', JSON.stringify({
          turnId,
          mode: turnMeta.mode,
          inThread: turnMeta.inThread,
          outcome: turnOutcome,
          delivered,
          eyesAdded: Boolean(clearEyes?.state?.added),
          elapsedMs: Math.round(performance.now() - perfStart),
        }));
      }
    }
  };
}
