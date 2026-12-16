// Dry-run replay of a public Factbot mention with the service's environment.
// It reads Mattermost but cannot write to it: posting and reactions are stubbed,
// and a fetch guard refuses every Mattermost request other than GET, the login
// and the users/ids lookup.
//
//   node scripts/replay.mjs <permalink> [--runs N] [--out DIR]
//
// Prints one JSON line for the target, one per run and a final verdict; exits 0
// only if every run passed and all runs saw the same model context.
import {createHash} from 'node:crypto';
import {mkdirSync, readFileSync, writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {createPublicAnswer, factbotComplete, incompleteReply, privateTurn, responder} from '../answer.mjs';
import {factbot} from '../chat.mjs';
import {createKbLookup, loadCorpus} from '../kb.mjs';

const usage = 'Usage: node scripts/replay.mjs <permalink> [--runs N] [--out DIR]';
const allowedPosts = new Set(['/api/v4/users/login', '/api/v4/users/ids']);
const completions = 'https://openrouter.ai/api/v1/chat/completions';
const sha256 = text => createHash('sha256').update(text).digest('hex');

export function parseArgs(argv) {
  const [permalink, ...rest] = argv;
  if (!permalink || permalink.startsWith('--')) throw new Error(usage);
  let runs = 1, out;
  for (let i = 0; i < rest.length; i += 2) {
    const [flag, value] = [rest[i], rest[i + 1]];
    if (flag === '--runs' && /^[1-9]\d*$/.test(value ?? '')) runs = Number(value);
    else if (flag === '--out' && value) out = value;
    else throw new Error(usage);
  }
  return {permalink, runs, out};
}

// Wraps fetch so nothing can change Mattermost; `tap` sees each allowed request and its response.
export function guardFetch(origin, realFetch, tap) {
  return async (input, init = {}) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    const method = (init.method ?? (input instanceof Request ? input.method : 'GET')).toUpperCase();
    if (url.origin === origin && method !== 'GET' && !(method === 'POST' && allowedPosts.has(url.pathname)))
      throw new Error(`replay blocked ${method} ${url.pathname}`);
    const response = await realFetch(input, init);
    await tap?.(url, method, init, response);
    return response;
  };
}

// Only a no-argument `new Date()` sees the pinned time; Date.now() and timers stay real.
export function pinDate(ms) {
  const RealDate = globalThis.Date;
  globalThis.Date = class extends RealDate {
    constructor(...args) {
      if (args.length) super(...args);
      else super(ms);
    }
  };
  return () => { globalThis.Date = RealDate; };
}

// Copies Factbot's JSON log rows into `rows` and sends all console output to stderr.
function teeConsole(rows) {
  const saved = {log: console.log, warn: console.warn, error: console.error};
  for (const level of Object.keys(saved)) console[level] = (...args) => {
    if (typeof args[0] === 'string' && args[0].startsWith('factbot ') && typeof args[1] === 'string') {
      try { rows.push({label: args[0], ...JSON.parse(args[1])}); } catch {}
    }
    saved.error(...args);
  };
  return () => Object.assign(console, saved);
}

export async function replay(argv, {print = line => process.stdout.write(line + '\n')} = {}) {
  const {permalink, runs, out} = parseArgs(argv);
  const {MM_USER_ID, CREDENTIALS_DIRECTORY, AGENT_ROUTER_HOME, AGENT_ROUTER_HOME_KEY, FACTBOT_MM_ORIGIN,
    FACTBOT_CORPUS, FACTBOT_TRIAL_CORPUS} = process.env;
  if (!AGENT_ROUTER_HOME || !AGENT_ROUTER_HOME_KEY || !CREDENTIALS_DIRECTORY)
    throw new Error('Missing service environment');
  const origin = FACTBOT_MM_ORIGIN ?? 'https://chat.rockylinux.org';
  const [, linkOrigin, targetId] = permalink.match(/^(.+)\/osai\/pl\/([a-z0-9]{26})$/) ?? [];
  if (linkOrigin !== origin) throw new Error('Permalink must be ' + origin + '/osai/pl/<post id>');

  let target, question;
  let state = {hashes: new Set(), edited: new Set()};
  const tap = async (url, method, init, response) => {
    if (url.href === completions) {
      const body = JSON.parse(init.body);
      if (body.response_format) return; // KB gate and source selection
      const {date, background} = JSON.parse(body.messages[1].content);
      state.hashes.add(sha256(JSON.stringify({date, background})));
      return;
    }
    if (url.origin !== origin || method !== 'GET' || !response.ok) return;
    const path = url.pathname.slice('/api/v4/'.length);
    if (path === 'posts/' + targetId) target = await response.clone().json();
    else if (question && (path === `channels/${question.room}/posts` || (question.root && path === `posts/${question.root}/thread`))) {
      const {posts} = await response.clone().json();
      for (const p of Object.values(posts ?? {})) {
        if (p.id !== question.id && p.create_at <= question.time && p.edit_at > question.time) state.edited.add(p.id);
      }
    }
  };

  const realFetch = globalThis.fetch;
  globalThis.fetch = guardFetch(origin, realFetch, tap);
  try {
    const password = readFileSync(CREDENTIALS_DIRECTORY + '/password', 'utf8');
    const site = factbot(password, MM_USER_ID, undefined, FACTBOT_MM_ORIGIN !== undefined ? {origin} : {});
    await site.login();
    site.me = MM_USER_ID; // No websocket: login verifies the account but only sets headers.
    const [post] = await site.linkedPosts([permalink]);
    if (post?.id !== targetId) throw new Error('Target is not a readable public OSAI post');
    if (target?.id !== targetId || typeof target.root_id !== 'string' || typeof target.user_id !== 'string' ||
        !Number.isSafeInteger(target.create_at) || target.edit_at !== 0 || target.delete_at !== 0)
      throw new Error('Target post is edited, deleted or incomplete');
    print(JSON.stringify({target: {id: target.id, root: target.root_id || null, user: target.user_id,
      createdAt: new Date(target.create_at).toISOString()}}));
    const {url: _url, channelName: _channel, threadRoot: _root, ...msg} = post;
    question = msg;

    const corpusPath = FACTBOT_CORPUS ?? FACTBOT_TRIAL_CORPUS;
    const lookup = corpusPath !== undefined
      ? createKbLookup(loadCorpus(corpusPath), factbotComplete, () => privateTurn.getStore())
      : null;
    const generate = createPublicAnswer(lookup);
    if (out) mkdirSync(out, {recursive: true});

    const results = [];
    for (let run = 1; run <= runs; run++) {
      state = {hashes: new Set(), edited: new Set()};
      const rows = [], replies = [], reactions = [];
      site.post = async (_, text) => { replies.push(text); };
      site.react = async (_, emoji, add) => { reactions.push((add ? '+' : '-') + emoji); };
      const started = performance.now();
      let error = null;
      const restoreConsole = teeConsole(rows);
      const restoreDate = pinDate(target.create_at);
      try {
        await responder(generate, 'factbot', {turns: {active: 0, live: new Set()}})(site, structuredClone(msg));
      } catch (err) {
        error = /^HTTP \d+$/.test(err?.message) ? err.message : (err?.name ?? 'Error');
      } finally {
        restoreDate();
        restoreConsole();
      }
      const attempts = rows.filter(r => r.label === 'factbot public completion');
      const kb = rows.find(r => r.label === 'factbot public kb')?.selectionOutcome ?? null;
      const contextSha256 = state.hashes.size === 1 ? [...state.hashes][0] : null;
      const ok = !error && replies.length === 1 && replies[0] !== incompleteReply &&
        !rows.some(r => r.label === 'factbot public answer failed') &&
        (kb === 'ok' || kb === 'gated_out') && attempts.at(-1)?.outcome === 'success' &&
        contextSha256 !== null && state.edited.size === 0;
      const summary = {
        run, ok, elapsedMs: Math.round(performance.now() - started), attempts: attempts.length, kb,
        channelCount: rows.findLast(r => r.label === 'factbot public context')?.channelCount ?? null,
        contextSha256, editedAfter: state.edited.size, reactions, replyChars: replies[0]?.length ?? 0,
        ...(error ? {error} : {}),
      };
      results.push(summary);
      print(JSON.stringify(summary));
      if (out) writeFileSync(join(out, `run-${run}.txt`), replies.join('\n\n'));
    }
    const sameContext = new Set(results.map(r => r.contextSha256)).size === 1;
    const pass = sameContext && results.every(r => r.ok);
    print(JSON.stringify({pass, runs, sameContext}));
    return pass;
  } finally {
    globalThis.fetch = realFetch;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  replay(process.argv.slice(2)).then(pass => process.exit(pass ? 0 : 1), err => {
    console.error('replay failed:', err.message);
    process.exit(2);
  });
}
