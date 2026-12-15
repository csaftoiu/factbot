import assert from 'node:assert/strict';
import {runPython, turnBudget} from '../tool-mode.mjs';

// Opt-in integration check against public echo endpoints using synthetic data only.
const path = process.argv[2] ?? '/run/factbot-python.sock';
const budget = turnBudget(60_000);
try {
  const first = await runPython(`
import json
import socket
try:
    socket.socket()
except OSError:
    pass
else:
    raise AssertionError('raw socket opened')
r = http_get('https://example.com/')
assert r['status'] == 200, ('GET', r['status'])
r = http_post('https://httpbin.org/post', '{"sample":"factbot"}')
assert r['status'] == 200, ('JSON POST', r['status'])
assert json.loads(r['body'])['json'] == {'sample':'factbot'}, 'JSON echo differs'
r = http_post('https://httpbin.org/post', 'sample=factbot', 'application/x-www-form-urlencoded')
assert r['status'] == 200, ('form POST', r['status'])
assert json.loads(r['body'])['form']['sample'] == 'factbot', 'form echo differs'
r = http_get('https://httpbin.org/bytes/70000')
assert r['status'] == 200 and len(r['body']) == 70000, ('bytes response', r['status'], len(r['body']))
print('public GET, JSON and form POST, and 70000-byte response')
`, budget, path);
  assert.deepEqual(first, {status:'ok',output:'public GET, JSON and form POST, and 70000-byte response\n'});
  const second=await runPython(`
for url, expected in [
    ('https://95.217.200.110/', 'public IPv4 policy'),
    ('https://httpbin.org/redirect/1', 'Redirects are disabled'),
    ('https://example.com/', 'Six sandbox HTTP requests'),
]:
    try:
        http_get(url)
    except OSError as exc:
        assert expected in str(exc), str(exc)
    else:
        raise AssertionError('request unexpectedly succeeded')
print('host and redirect blocked, six-call budget preserved across runs')
`, budget, path);
  assert.deepEqual(second, {status:'ok',output:'host and redirect blocked, six-call budget preserved across runs\n'});
  console.log(first.output.trim());
  console.log(second.output.trim());
} finally {
  budget.close();
}

const cancelled = turnBudget(1500);
try {
  const start = performance.now();
  await assert.rejects(runPython("http_get('https://httpbin.org/delay/5')", cancelled, path), {name:'TimeoutError'});
  console.log(`In-flight HTTP canceled at turn cutoff in ${Math.round(performance.now()-start)} ms`);
} finally {
  cancelled.close();
}
