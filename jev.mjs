import {readFileSync} from 'node:fs';
import {setTimeout as delay} from 'node:timers/promises';

// Port of vault-system scripts/vault-lookup-jev.py at a730b830.
const MODEL = 'jev-latest';
const BATCH_SIZE = 20;
const RESEND_AFTER = 1800;
const MIN_RELEVANCE = 3;
const TOP = 3;
const TOP_OUTSIDE_TRACKER = 6;
const TRACKER = 'https://osaidefense.org/policy-tracker/';
const QUESTION = 'Based on the filename and description, how relevant are the contents of this file likely to be as context for properly answering and executing the prompt?';
const LEVELS = ['not relevant whatsoever', 'probably not relevant', 'may or may not be relevant',
  'very likely relevant', 'essential and indispensable'];

export function loadCorpus(path) {
  const {version, documents: sources} = JSON.parse(readFileSync(path, 'utf8'));
  if (version !== 2 || !Array.isArray(sources) || !sources.length || sources.length > 200)
    throw new Error('Invalid corpus size');
  const urls = new Set();
  for (const {url, title, description, body} of sources) {
    const canonical = new URL(url);
    if (!['https://osaidefense.org', 'https://forum.osaidefense.org'].includes(canonical.origin) ||
        canonical.username || canonical.password || canonical.search || canonical.hash || canonical.href !== url ||
        urls.has(url) || typeof body !== 'string' || !body.trim() ||
        ![[title, 240], [description, 600]].every(([value, max]) =>
          typeof value === 'string' && value.trim() && value.length <= max))
      throw new Error('Invalid corpus entry');
    urls.add(url);
  }
  return sources;
}

class PermanentLookupError extends Error {}

async function scoreBatch(question, batch, key, signal) {
  const questions = Object.fromEntries(batch.map(({title, description}, i) => [i, {
    type: 'score',
    instructions: {question: QUESTION, 'the prompt': 'the state', filename: title, description},
    criteria: LEVELS
  }]));
  const res = await fetch('https://api.typesafe.ai/v1/systemone', {
    method: 'POST', redirect: 'error', signal,
    headers: {Authorization: 'Bearer '+key, 'Content-Type': 'application/json'},
    body: JSON.stringify({state: question, model: MODEL, questions})
  });
  if (!res.ok) {
    if (res.status === 429 || res.status >= 500) throw new Error('Jev temporarily unavailable');
    throw new PermanentLookupError('Jev request rejected');
  }
  const {answers, usage} = await res.json();
  const levels = batch.map((_, i) => {
    const score = answers?.[i]?.score;
    if (!Number.isFinite(score) || score < 0 || score > 4)
      throw new PermanentLookupError('Invalid Jev score');
    return score + 1;
  });
  return {levels, usage};
}

async function hedgedBatch(question, batch, key, deadline, recordUsage) {
  const done = new AbortController();
  const signal = AbortSignal.any([deadline, done.signal]);
  const ask = async () => {
    const {levels, usage} = await scoreBatch(question, batch, key, signal);
    recordUsage?.(usage);
    return levels;
  };
  try {
    const attempts = [
      ask().catch(error => {
        if (error instanceof PermanentLookupError) done.abort(error);
        throw error;
      }),
      delay(RESEND_AFTER, undefined, {signal}).then(ask)
    ];
    return await Promise.any(attempts);
  } finally {
    done.abort();
  }
}

export async function rankSources(question, sources, key, recordUsage, signal) {
  if (!key) throw new Error('Missing Jev credential');
  const done = new AbortController();
  const deadline = AbortSignal.any([AbortSignal.timeout(10000), done.signal, ...(signal ? [signal] : [])]);
  try {
    const batches = [];
    for (let i=0; i<sources.length; i+=BATCH_SIZE)
      batches.push(hedgedBatch(question, sources.slice(i, i+BATCH_SIZE), key, deadline, recordUsage));
    const levels = (await Promise.all(batches)).flat();
    return sources.map((source, i) => ({source, level: levels[i]})).sort((a,b) => b.level-a.level);
  } finally {
    done.abort();
  }
}

export function shortlistCandidates(ranked) {
  // Let the reader judge the whole shortlist once Jev finds a plausible match.
  if (!(ranked[0]?.level >= MIN_RELEVANCE)) return [];
  const articles = new Set(ranked.filter(({source}) => !source.url.startsWith(TRACKER))
    .slice(0, TOP_OUTSIDE_TRACKER));
  return ranked.filter((candidate, i) => i < TOP || articles.has(candidate));
}

export function relevantSources(ranked) {
  return shortlistCandidates(ranked).map(({source}) => source);
}

export function summarizeRanking(ranked, shortlist = shortlistCandidates(ranked)) {
  const round = level => Number.isFinite(level) ? Math.round(level * 100) / 100 : null;
  const entry = ({source, level}, i) => ({
    ...(i === undefined ? {} : {id: i + 1}),
    level: round(level),
    url: source.url,
    title: source.title,
  });
  return {
    rankedCount: ranked.length,
    minRelevance: MIN_RELEVANCE,
    topLevel: ranked.length ? round(ranked[0].level) : null,
    shortlistCount: shortlist.length,
    shortlist: shortlist.map((candidate, i) => entry(candidate, i)),
    ...(shortlist.length ? {} : {topBelowCutoff: ranked.slice(0, 5).map(candidate => entry(candidate))}),
  };
}

export function createPrivateLookup(sources, key, getTurn, recordUsage) {
  return async (question, signal) => {
    const ranked = await rankSources(question, sources, key, recordUsage, signal);
    const shortlist = shortlistCandidates(ranked);
    const turn = getTurn?.();
    console.log('factbot private shortlist', JSON.stringify({
      turnId: turn?.turnId ?? null,
      mode: turn?.mode ?? null,
      inThread: turn?.inThread ?? null,
      ...summarizeRanking(ranked, shortlist),
    }));
    return shortlist.map(({source}) => source);
  };
}
