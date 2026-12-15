import {test} from 'node:test';
import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import {Readable} from 'node:stream';
import https from 'node:https';
import {sandboxHttp, blockedSandboxIPs} from './sandbox-http.mjs';

const blocked = ['95.217.200.110'];
const get = url=>({url,method:'GET'});
const publicHost = 'https://public.example.com/data';
const signal = ()=>new AbortController().signal;

test('rejects credentials, nonstandard ports, special addresses and any unsafe DNS answer', async ()=>{
  assert.equal(blockedSandboxIPs(''),undefined);
  assert.deepEqual(blockedSandboxIPs('95.217.200.110, 2a01:4f9:4a:4351::2'),
    ['95.217.200.110','2a01:4f9:4a:4351::2']);
  const unexpected = ()=>assert.fail('Denied URL reached DNS');
  for (const url of [
    'https://@public.example.com/', 'https://user:pw@public.example.com/', 'file:///etc/passwd',
    'http://public.example.com:81/', 'https://public.example.com:80/', 'http://localhost/',
    'http://[::ffff:95.217.200.110]/', 'http://[2001:4860:4860::8888]/', 'http://127.1/',
    'http://0x7f000001/', 'http://2130706433/', 'http://192.168.10.1/', 'http://169.254.169.254/',
    'http://100.100.100.100/', 'http://95.217.200.110/', 'http://168.63.129.16/',
    'http://localhost./', 'https://internal.example.ts.net/'
  ]) await assert.rejects(sandboxHttp(get(url),signal(),blocked,unexpected), undefined, url);
  await assert.rejects(sandboxHttp(get(publicHost),signal(),blocked,async()=>['1.1.1.1','10.0.0.1']),
    /public IPv4/);
  await assert.rejects(sandboxHttp(get(publicHost),signal(),blocked,async()=>['95.217.200.110']), /public IPv4/);
});

test('pins DNS while retaining the TLS host, bounds bytes and never follows a redirect', async t=>{
  let status = 200, chunks = [Buffer.from('ok')], requests = 0, headers;
  t.mock.method(https,'request',(url,options,receive)=>{
    requests++;
    assert.equal(url.hostname,'public.example.com');
    assert.equal(options.rejectUnauthorized,true);
    options.lookup(url.hostname,{},(err,address,family)=>{
      assert.ifError(err);
      assert.equal(address,'1.1.1.1');
      assert.equal(family,4);
    });
    headers=options.headers;
    const req=new EventEmitter();
    req.end=upload=>{
      if (options.method==='POST') assert.deepEqual(upload,Buffer.from('a=b'));
      const res = Readable.from(chunks);
      res.statusCode=status;
      res.headers={'content-type':'text/plain',...(status===302?{location:'https://another.example.com/'}:{})};
      receive(res);
    };
    return req;
  });
  const resolver=async()=>['1.1.1.1'];
  const post={method:'POST',url:publicHost,contentType:'application/x-www-form-urlencoded',
    body:Buffer.from('a=b').toString('base64'),headers:{Authorization:'secret'}};
  assert.deepEqual(await sandboxHttp(post,signal(),blocked,resolver),
    {status:200,body:'b2s=',contentType:'text/plain'});
  assert.deepEqual(headers,{'Accept-Encoding':'identity','Content-Type':'application/x-www-form-urlencoded',
    'Content-Length':3});
  await assert.rejects(sandboxHttp({...post,body:Buffer.alloc(16385).toString('base64')},
    signal(),blocked,resolver),/POST body/);
  status=302;
  await assert.rejects(sandboxHttp(get(publicHost),signal(),blocked,resolver),/Redirects/);
  status=200;
  chunks=[Buffer.alloc(1048576),Buffer.alloc(1)];
  await assert.rejects(sandboxHttp(get(publicHost),signal(),blocked,resolver),/1 MiB/);
  assert.equal(requests,3);
  const controller = new AbortController();
  const aborted = sandboxHttp(get(publicHost),controller.signal,blocked,async(_host,signal)=>
    new Promise((resolve,reject)=>signal.addEventListener('abort',()=>reject(signal.reason),{once:true})));
  controller.abort();
  await assert.rejects(aborted,{name:'AbortError'});
});
