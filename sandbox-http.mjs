import http from 'node:http';
import https from 'node:https';
import {Resolver} from 'node:dns/promises';
import {BlockList, isIP} from 'node:net';
import {networkInterfaces} from 'node:os';
import {getCACertificates} from 'node:tls';

const SPECIAL = new BlockList();
for (const [prefix, bits] of [
  ['0.0.0.0',8], ['10.0.0.0',8], ['100.64.0.0',10], ['127.0.0.0',8], ['169.254.0.0',16],
  ['172.16.0.0',12], ['192.0.0.0',24], ['192.0.2.0',24], ['192.31.196.0',24],
  ['192.52.193.0',24], ['192.88.99.0',24], ['192.168.0.0',16], ['192.175.48.0',24],
  ['198.18.0.0',15], ['198.51.100.0',24], ['203.0.113.0',24], ['224.0.0.0',3], ['168.63.129.16',32]
]) SPECIAL.addSubnet(prefix,bits);

export class SandboxHttpError extends Error {}

const REQUEST_BYTES = 16_384;
const RESPONSE_BYTES = 1_048_576;
const CONTENT_TYPES = new Set(['application/json','application/x-www-form-urlencoded']);
const httpAgent = new http.Agent({keepAlive:false});
const httpsAgent = new https.Agent({keepAlive:false, ca:getCACertificates('bundled')});

export function blockedSandboxIPs(setting = process.env.FACTBOT_SANDBOX_BLOCKED_IPS) {
  const values = setting?.split(',').map(value=>value.trim());
  return values?.some(value=>isIP(value)===4) && values.every(value=>isIP(value)) ? values : undefined;
}

function publicIPv4(address, excluded) {
  return isIP(address)===4 && !SPECIAL.check(address) && !excluded.includes(address);
}

function parseTarget(value) {
  if (typeof value !== 'string' || value.length > 4096 ||
      !/^https?:\/\/[^/?#]*[^/?#]/i.test(value) || /[\x00-\x20\x7f\\]/.test(value) ||
      /^https?:\/\/[^/?#]*@/i.test(value)) throw new SandboxHttpError('Invalid public HTTP URL');
  const url = URL.parse(value);
  if (!url) throw new SandboxHttpError('Invalid public HTTP URL');
  const host = url.hostname.replace(/\.$/,'');
  if (url.port || url.username || url.password || url.hash ||
      (!isIP(host) && (!/^[\w-]+(?:\.[\w-]+)+$/.test(host) ||
        /(?:^|\.)(?:localhost|local|internal|onion|test|invalid|example|home\.arpa|ts\.net)$/i.test(host))))
    throw new SandboxHttpError('Invalid public HTTP destination');
  return {url, host};
}

async function resolveIPv4(host, signal) {
  const resolver = new Resolver();
  const cancel = ()=>resolver.cancel();
  signal.throwIfAborted();
  signal.addEventListener('abort',cancel,{once:true});
  try { return await resolver.resolve4(host); }
  finally { signal.removeEventListener('abort',cancel); }
}

export async function sandboxHttp(message, upstreamSignal, blocked, resolve = resolveIPv4) {
  const signal = AbortSignal.any([upstreamSignal, AbortSignal.timeout(10_000)]);
  if (!blocked) throw new SandboxHttpError('Sandbox HTTP is disabled');
  const {method, contentType, body} = message;
  if (method !== 'GET' && method !== 'POST') throw new SandboxHttpError('Unsupported request method');
  let upload;
  if (method === 'POST') {
    if (!CONTENT_TYPES.has(contentType) || typeof body !== 'string' ||
        body.length > 4*Math.ceil(REQUEST_BYTES/3) || !/^[A-Za-z0-9+/]*={0,2}$/.test(body))
      throw new SandboxHttpError('Invalid POST body or content type');
    upload = Buffer.from(body,'base64');
    if (upload.length > REQUEST_BYTES || upload.toString('base64') !== body)
      throw new SandboxHttpError('Invalid POST body');
  }
  const {url, host} = parseTarget(message.url);
  const excluded = [...blocked, ...Object.values(networkInterfaces()).flat().map(x=>x.address)];
  const addresses = isIP(host) || host.startsWith('[') ? [host] : await resolve(host,signal);
  signal.throwIfAborted();
  if (!addresses.length || !addresses.every(address=>publicIPv4(address,excluded)))
    throw new SandboxHttpError('Destination is outside the public IPv4 policy');
  const address = addresses[0];
  const secure = url.protocol === 'https:';
  return new Promise((resolve,reject)=>{
    const req = (secure ? https : http).request(url,{
      method, signal, agent:secure ? httpsAgent : httpAgent, family:4, autoSelectFamily:false,
      lookup(_hostname,_options,done) { done(null,address,4); },
      rejectUnauthorized:true, maxHeaderSize:8192,
      headers:{'Accept-Encoding':'identity',...(upload ? {
        'Content-Type':contentType,'Content-Length':upload.length
      } : {})}
    },res=>{
      const rejectResponse = error=>{ res.destroy(); reject(error); };
      res.on('error',reject);
      if (res.statusCode>=300 && res.statusCode<400) return rejectResponse(new SandboxHttpError('Redirects are disabled'));
      if (Number(res.headers['content-length']) > RESPONSE_BYTES)
        return rejectResponse(new SandboxHttpError('Response exceeds 1 MiB'));
      const chunks = [];
      let size = 0;
      res.on('data',chunk=>{
        size += chunk.length;
        if (size > RESPONSE_BYTES) return rejectResponse(new SandboxHttpError('Response exceeds 1 MiB'));
        chunks.push(chunk);
      });
      res.on('end',()=>resolve({status:res.statusCode,body:Buffer.concat(chunks).toString('base64'),
        contentType:res.headers['content-type'] ?? ''}));
    });
    req.on('error',reject);
    req.on('upgrade',(_response,socket)=>{ socket.destroy(); reject(new SandboxHttpError('Upgrades are disabled')); });
    req.end(upload);
  });
}
