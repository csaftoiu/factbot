import {randomUUID} from 'node:crypto';
import {historyFormatter, privateTurn} from './answer.mjs';
import {progressReaction, turnBudget} from './tool-mode.mjs';

const mention = /^@factbot(?:[,:](?=\s|$)|(?=\s|$))\s*/i;
const mode = /^(main|osaid|tool)(?=\s|$)/i;

export function parseQuestion(text) {
  const trimmed = text.trim();
  const input = trimmed.replace(mention, '');
  const [prefix] = input.match(mode) ?? [];
  let question = prefix ? input.slice(prefix.length).trim() : input;
  if (prefix && input === trimmed) question = question.replace(mention, '');
  return {main: prefix?.toLowerCase() === 'main', question, ...(prefix?.toLowerCase() === 'tool' ? {tool:true} : {})};
}


export function privateResponder(generate, lookup, {toolMs, eyesMs = 5000} = {}) {
  const seen = new Map();
  let active = 0;
  let minute = 0;
  let count = 0;
  let notified = false;
  return async (site, msg) => {
    const now = Date.now();
    for (const [id, time] of seen) if (now-time > 600000) seen.delete(id);
    if (seen.has(msg.id)) return;
    if (Math.floor(now/60000) !== minute) {
      minute = Math.floor(now/60000);
      count = 0;
      notified = false;
    }
    const limited = active >= 2 || count >= 6;
    if (limited && notified) return;
    seen.set(msg.id, now);
    if (limited) {
      notified = true;
      if (await site.isTrialDM(msg)) await site.post(msg, 'The private trial is busy. Please try again shortly.');
      return;
    }
    active++;
    const {main, question, tool} = parseQuestion(msg.text);
    const budget = tool ? turnBudget(toolMs) : undefined;
    let clearEyes;
    try {
      if (!await site.isTrialDM(msg,budget?.signal)) return;
      if (count >= 6) return;
      count++;
      if (tool) clearEyes = progressReaction(site, msg, eyesMs-(Date.now()-now));
      let reply;
      if (!question) reply = 'Send a question. Use “main” to use the standard Factbot answer.';
      else if (question.length > 6000) reply = 'Please shorten the question to 6,000 characters.';
      else {
        const turn = {turnId: randomUUID(), mode: main ? 'main' : tool ? 'tool' : 'osaid', inThread: Boolean(msg.root)};
        let aborted = false;
        await privateTurn.run(turn, async () => {
          let thread = [];
          if (msg.root) {
            try {
              budget?.check();
              const history = await site.trialThread(msg,budget?.signal);
              if (!history || !await site.isTrialDM(msg,budget?.signal)) { aborted = true; return; }
              thread = historyFormatter(site.me,msg.user)(history.replies,199,24000,history.root);
            } catch (err) {
              if (!budget?.signal.aborted) throw err;
            }
          }
          let sources = [];
          if (main) {
            console.log('factbot private turn', JSON.stringify(turn));
          } else {
            try {
              budget?.check();
              const selected = tool ? await lookup(question,budget.signal) : await lookup(question);
              budget?.check();
              sources = selected;
            } catch {
              console.warn('factbot private lookup', JSON.stringify({
                ...turn, outcome: budget?.signal.aborted ? 'aborted' : 'error'
              }));
              if (!budget?.signal.aborted) reply = 'I couldn’t look up OSAI Defense sources. Try again, or prefix your question with “main”.';
            }
          }
          if (!reply) {
            try {
              reply = main
                ? await generate(question, thread, [], 'factbot')
                : tool
                  ? await generate(question, thread, [], 'factbot', sources, {budget})
                  : await generate(question, thread, [], 'factbot', sources);
            } catch (error) {
              reply = error.name === 'SourceReadError'
                ? 'I couldn’t read the complete source documents. Try again, or prefix your question with “main”.'
                : 'I couldn’t get a complete answer from DeepSeek. Please try again.';
            }
          }
        });
        if (aborted) return;
      }
      if (await site.isTrialDM(msg)) await site.post(msg, reply);
    } finally {
      budget?.close();
      active--;
      await clearEyes?.();
    }
  };
}
