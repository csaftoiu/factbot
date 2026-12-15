import {historyFormatter} from './answer.mjs';

const mention = /^@factbot(?:[,:](?=\s|$)|(?=\s|$))\s*/i;
const mode = /^(main|osaid)(?=\s|$)/i;

export function parseQuestion(text) {
  const trimmed = text.trim();
  const input = trimmed.replace(mention, '');
  const [prefix] = input.match(mode) ?? [];
  let question = prefix ? input.slice(prefix.length).trim() : input;
  if (prefix && input === trimmed) question = question.replace(mention, '');
  return {main: prefix?.toLowerCase() === 'main', question};
}


export function privateResponder(generate, lookup) {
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
    try {
      if (!await site.isTrialDM(msg)) return;
      if (count >= 6) return;
      count++;
      const {main, question} = parseQuestion(msg.text);
      let reply;
      if (!question) reply = 'Send a question. Use “main” to use the standard Factbot answer.';
      else if (question.length > 6000) reply = 'Please shorten the question to 6,000 characters.';
      else {
        let thread = [];
        if (msg.root) {
          const history = await site.trialThread(msg);
          if (!history || !await site.isTrialDM(msg)) return;
          thread = historyFormatter(site.me,msg.user)(history.replies,199,24000,history.root);
        }
        let sources = [];
        if (!main) {
          try {
            sources = await lookup(question);
          } catch {
            reply = 'I couldn’t look up OSAI Defense sources. Try again, or prefix your question with “main”.';
          }
        }
        if (!reply) {
          try {
            reply = main
              ? await generate(question, thread, [], 'factbot')
              : await generate(question, thread, [], 'factbot', sources);
          } catch (error) {
            reply = error.name === 'SourceReadError'
              ? 'I couldn’t read the complete source documents. Try again, or prefix your question with “main”.'
              : 'I couldn’t get a complete answer from DeepSeek. Please try again.';
          }
        }
      }
      if (await site.isTrialDM(msg)) await site.post(msg, reply);
    } finally { active--; }
  };
}
