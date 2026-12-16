import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {deflateSync} from 'node:zlib';
import {answer, createPublicAnswer, responder} from './answer.mjs';
import {factbot} from './chat.mjs';
import {dimsOf, inspectImage, kindOf, MAX_IMAGE_BYTES} from './images.mjs';
import {createKbLookup} from './kb.mjs';
import {privateResponder} from './private-trial.mjs';
import {turnBudget} from './tool-mode.mjs';

function crc32(buf) {
  let c = 0xffffffff;
  for (const byte of buf) {
    c ^= byte;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const tag = Buffer.from(type, 'ascii');
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([tag, data])), 0);
  return Buffer.concat([len, tag, data, crc]);
}

function makePng(width = 8, height = 6, rgb = [220, 40, 40]) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  const row = Buffer.alloc(1 + width * 3);
  for (let x = 0; x < width; x++) {
    row[1 + x * 3] = rgb[0];
    row[2 + x * 3] = rgb[1];
    row[3 + x * 3] = rgb[2];
  }
  const raw = Buffer.concat(Array.from({length: height}, () => row));
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', deflateSync(raw)),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

function makeJpegHeader(width, height, orientation = 1) {
  const tiff = Buffer.alloc(26);
  tiff.write('MM', 0, 'ascii');
  tiff.writeUInt16BE(0x002a, 2);
  tiff.writeUInt32BE(8, 4);
  tiff.writeUInt16BE(1, 8);
  tiff.writeUInt16BE(0x0112, 10);
  tiff.writeUInt16BE(3, 12);
  tiff.writeUInt32BE(1, 14);
  tiff.writeUInt16BE(orientation, 18);
  tiff.writeUInt32BE(0, 22);
  const exifPayload = Buffer.concat([Buffer.from('Exif\0\0', 'ascii'), tiff]);
  const app1 = Buffer.alloc(4 + exifPayload.length);
  app1[0] = 0xff;
  app1[1] = 0xe1;
  app1.writeUInt16BE(2 + exifPayload.length, 2);
  exifPayload.copy(app1, 4);

  const sof = Buffer.alloc(11);
  sof[0] = 0xff;
  sof[1] = 0xc0;
  sof.writeUInt16BE(9, 2);
  sof[4] = 8;
  sof.writeUInt16BE(height, 5);
  sof.writeUInt16BE(width, 7);
  sof[9] = 1;
  return Buffer.concat([Buffer.from([0xff, 0xd8]), app1, sof, Buffer.from([0xff, 0xd9])]);
}

function withCredentials(fn) {
  const dir = mkdtempSync(join(tmpdir(), 'factbot-img-creds-'));
  writeFileSync(join(dir, 'openrouter'), 'sk-or-factbot-test\n');
  const prevDir = process.env.CREDENTIALS_DIRECTORY;
  const prevRouter = process.env.AGENT_ROUTER_HOME;
  const prevKey = process.env.AGENT_ROUTER_HOME_KEY;
  process.env.CREDENTIALS_DIRECTORY = dir;
  process.env.AGENT_ROUTER_HOME = 'http://127.0.0.1:19999';
  process.env.AGENT_ROUTER_HOME_KEY = 'router-test-key';
  return Promise.resolve()
    .then(fn)
    .finally(() => {
      if (prevDir === undefined) delete process.env.CREDENTIALS_DIRECTORY;
      else process.env.CREDENTIALS_DIRECTORY = prevDir;
      if (prevRouter === undefined) delete process.env.AGENT_ROUTER_HOME;
      else process.env.AGENT_ROUTER_HOME = prevRouter;
      if (prevKey === undefined) delete process.env.AGENT_ROUTER_HOME_KEY;
      else process.env.AGENT_ROUTER_HOME_KEY = prevKey;
      rmSync(dir, {recursive: true, force: true});
    });
}

function jsonRes(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {'content-type': 'application/json'},
  });
}

const BOT_ID = 'b0000000000000000000000001';
const USER_ID = 'u0000000000000000000000001';
const OTHER_ID = 'u0000000000000000000000002';
const TEAM_ID = 't0000000000000000000000001';
const WEB_ID = 'c0000000000000000000000001';
const GEN_ID = 'c0000000000000000000000002';
const OFF_ID = 'c0000000000000000000000003';
const DM_ID = 'd0000000000000000000000001';

test('inspectImage verifies magic bytes, PNG/GIF/WebP/JPEG+EXIF dimensions, and byte/pixel limits', () => {
  const png = makePng(12, 9);
  assert.equal(kindOf(png), 'image/png');
  assert.deepEqual(dimsOf(png), [12, 9]);
  assert.equal(inspectImage(png).ok, true);

  const gif = Buffer.from('47494638396120001000000000', 'hex');
  assert.equal(kindOf(gif), 'image/gif');
  assert.deepEqual(dimsOf(gif), [32, 16]);

  // WebP VP8L (width=5, height=7) and VP8X (width=300, height=200)
  const vp8l = Buffer.alloc(25);
  vp8l.write('RIFF', 0, 'ascii');
  vp8l.write('WEBP', 8, 'ascii');
  vp8l.write('VP8L', 12, 'ascii');
  vp8l[20] = 0x2f;
  vp8l.writeUInt32LE((4) | (6 << 14), 21);
  assert.deepEqual(dimsOf(vp8l), [5, 7]);

  const vp8x = Buffer.alloc(30);
  vp8x.write('RIFF', 0, 'ascii');
  vp8x.write('WEBP', 8, 'ascii');
  vp8x.write('VP8X', 12, 'ascii');
  vp8x[24] = 299 & 0xff; vp8x[25] = (299 >> 8) & 0xff;
  vp8x[27] = 199 & 0xff; vp8x[28] = (199 >> 8) & 0xff;
  assert.deepEqual(dimsOf(vp8x), [300, 200]);

  assert.deepEqual(dimsOf(makeJpegHeader(640, 480, 1)), [640, 480]);
  assert.deepEqual(dimsOf(makeJpegHeader(640, 480, 6)), [480, 640]);

  // Spoofed extension/MIME with PDF bytes is rejected by magic bytes.
  const pdf = Buffer.from('%PDF-1.7\nfake');
  assert.equal(inspectImage(pdf).reason, 'unsupported_format');

  // >8000 px decompression bomb header is rejected without decoding pixels.
  const bombIhdr = Buffer.alloc(13);
  bombIhdr.writeUInt32BE(8001, 0);
  bombIhdr.writeUInt32BE(10, 4);
  const bombPng = Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk('IHDR', bombIhdr),
  ]);
  assert.equal(inspectImage(bombPng).reason, 'dimensions_exceeded');
});

test('public @factbot attaches all uploaded images (including image-only posts and file_ids hydration), sends images to KB lookup, and excludes base64 bytes from text source budget', async () => {
  await withCredentials(async () => {
    const redPng = makePng(10, 8, [255, 0, 0]);
    // Pad second PNG with an ancillary chunk >900 KB base64 to prove KB text budget ignores image bytes.
    const bigAncillary = pngChunk('tEXt', Buffer.alloc(750_000, 0x41));
    const paddedBluePng = Buffer.concat([makePng(14, 10, [0, 0, 255]).subarray(0, -12), bigAncillary, pngChunk('IEND', Buffer.alloc(0))]);

    const FILE_1 = 'f0000000000000000000000001';
    const FILE_2 = 'f0000000000000000000000002';
    const FILE_PDF = 'f0000000000000000000000003';
    const MSG_ID = 'p0000000000000000000000010';
    const IMG_ONLY_ID = 'p0000000000000000000000011';

    const orCalls = [];
    const posted = [];
    const origFetch = globalThis.fetch;
    globalThis.fetch = async (url, init = {}) => {
      const href = String(url);
      if (href.startsWith('http://127.0.0.1:19999/')) return jsonRes({ok: true});
      if (href === 'https://openrouter.ai/api/v1/chat/completions') {
        const body = JSON.parse(init.body);
        orCalls.push(body);
        if (body.response_format?.json_schema?.name === 'kb_relevance') {
          return jsonRes({choices: [{finish_reason: 'stop', message: {content: '{"relevant":true}'}}]});
        }
        if (body.response_format?.json_schema?.name === 'selected_sources') {
          return jsonRes({choices: [{finish_reason: 'stop', message: {content: '{"ids":[1]}'}}]});
        }
        return jsonRes({
          id: 'gen-upload1',
          choices: [{finish_reason: 'stop', message: {content: 'Left card is red, right card is blue; report.pdf is not an image.'}}],
          usage: {prompt_tokens: 120, completion_tokens: 15, cost: 0.0002},
        });
      }
      if (href.endsWith('/api/v4/users/login')) {
        return new Response(JSON.stringify({id: BOT_ID, username: 'factbot', roles: 'system_user'}), {
          status: 200,
          headers: {'content-type': 'application/json', token: 'mm-tok'},
        });
      }
      if (href.endsWith('/api/v4/teams/name/osai')) return jsonRes({id: TEAM_ID, name: 'osai', delete_at: 0});
      if (href.includes('/api/v4/channels/' + WEB_ID) && !href.includes('/posts')) {
        return jsonRes({id: WEB_ID, team_id: TEAM_ID, type: 'O', name: 'web', delete_at: 0});
      }
      if (href.includes('/api/v4/channels/' + WEB_ID + '/posts')) return jsonRes({posts: {}});
      if (href.endsWith('/api/v4/users/ids')) {
        return jsonRes([
          {id: BOT_ID, username: 'factbot'},
          {id: USER_ID, username: 'claudiu-s'},
        ]);
      }
      if (href.endsWith(`/api/v4/files/${FILE_2}/info`)) {
        return jsonRes({id: FILE_2, post_id: MSG_ID, name: 'blue.png', mime_type: 'image/png', size: paddedBluePng.length, width: 14, height: 10, delete_at: 0});
      }
      if (href.endsWith(`/api/v4/files/${FILE_1}`)) {
        return new Response(redPng, {status: 200, headers: {'content-length': String(redPng.length)}});
      }
      if (href.endsWith(`/api/v4/files/${FILE_2}`)) {
        return new Response(paddedBluePng, {status: 200, headers: {'content-length': String(paddedBluePng.length)}});
      }
      if (href.endsWith('/api/v4/posts') && init.method === 'POST') {
        const body = JSON.parse(init.body);
        posted.push(body);
        return jsonRes({id: 'r0000000000000000000000001', ...body});
      }
      throw new Error('Unexpected fetch: ' + href);
    };

    try {
      const site = factbot('pw', BOT_ID, WEB_ID, GEN_ID, OFF_ID, undefined, {origin: 'http://127.0.0.1:28872'});
      await site.login();
      site.me = BOT_ID;

      const sources = [{id: 1, url: 'https://osaidefense.org/', title: 'OSAID', summary: 'Policy', body: 'Open weights policy text.'}];
      const lookup = createKbLookup(sources, (kind, packet, parse) =>
        fetch('https://openrouter.ai/api/v1/chat/completions', {
          method: 'POST',
          headers: {'content-type': 'application/json'},
          body: JSON.stringify(packet),
        }).then(r => r.json()).then(r => parse(r.choices[0], r.usage, r))
      );
      const handle = responder(createPublicAnswer(lookup), 'factbot');

      // 1. Multi-file upload: FILE_1 has inline metadata, FILE_2 has only file_ids (hydrated via fileInfo), FILE_PDF is non-image.
      await site.event({
        event: 'posted',
        data: {
          channel_type: 'O',
          post: JSON.stringify({
            id: MSG_ID,
            channel_id: WEB_ID,
            root_id: '',
            user_id: USER_ID,
            create_at: 1700000005000,
            message: '@factbot compare these',
            file_ids: [FILE_1, FILE_2, FILE_PDF],
            metadata: {
              files: [
                {id: FILE_1, post_id: MSG_ID, name: 'red.png', mime_type: 'image/png', size: redPng.length, width: 10, height: 8},
                {id: FILE_PDF, post_id: MSG_ID, name: 'report.pdf', mime_type: 'application/pdf', size: 4096},
              ],
            },
          }),
        },
      }, () => {}, handle, () => {});

      assert.equal(posted.length, 1);
      assert.match(posted[0].message, /Left card is red/);
      assert.equal(orCalls.length, 3); // kb-gate, kb-selection, answer

      // Both KB calls received multimodal user content with 2 image_url blocks.
      const gateUser = orCalls[0].messages.at(-1).content;
      assert.ok(Array.isArray(gateUser));
      assert.equal(gateUser.filter(p => p.type === 'image_url').length, 2);
      const selectUser = orCalls[1].messages.at(-1).content;
      assert.ok(Array.isArray(selectUser));
      assert.equal(selectUser.filter(p => p.type === 'image_url').length, 2);

      // Answer call received internalReferencePages (did NOT fail 900 KB budget despite >1 MB base64 image) + interleaved image blocks + PDF notice.
      const answerBody = orCalls[2];
      const packetJson = JSON.parse(answerBody.messages[1].content);
      assert.equal(packetJson.internalReferencePages.length, 1);
      const finalParts = answerBody.messages[2].content;
      assert.ok(Array.isArray(finalParts));
      assert.equal(finalParts.filter(p => p.type === 'image_url').length, 2);
      const combinedText = finalParts.filter(p => p.type === 'text').map(p => p.text).join('\n');
      assert.match(combinedText, /\[image: img_1\] red\.png/);
      assert.match(combinedText, /\[image: img_2\] blue\.png/);
      assert.match(combinedText, /\[file: report\.pdf .*unsupported non-image attachment/);

      // 2. Image-only @factbot post (no question words beyond "@factbot") answers the image instead of returning the generic help text.
      orCalls.length = 0;
      await site.event({
        event: 'posted',
        data: {
          channel_type: 'O',
          post: JSON.stringify({
            id: IMG_ONLY_ID,
            channel_id: WEB_ID,
            root_id: '',
            user_id: OTHER_ID,
            create_at: 1700000006000,
            message: '@factbot',
            file_ids: [FILE_1],
            metadata: {
              files: [{id: FILE_1, post_id: IMG_ONLY_ID, name: 'red.png', mime_type: 'image/png', size: redPng.length}],
            },
          }),
        },
      }, () => {}, handle, () => {});

      assert.equal(posted.length, 2);
      assert.doesNotMatch(posted[1].message, /Mention @factbot with a question/);
      assert.equal(orCalls.length, 3);
    } finally {
      globalThis.fetch = origFetch;
    }
  });
});

test('Factbot references earlier images across channel, image-only thread root, and linked permalinks via view_image (including after transient blank retry)', async () => {
  await withCredentials(async () => {
    const chanPng = makePng(6, 6, [10, 200, 10]);
    const rootPng = makePng(8, 8, [200, 10, 200]);
    const linkPng = makePng(12, 6, [10, 10, 200]);
    const bigStream = Buffer.alloc(MAX_IMAGE_BYTES + 1024, 0x55);

    const F_CHAN = 'f1000000000000000000000001';
    const F_ROOT = 'f1000000000000000000000002';
    const F_LINK = 'f1000000000000000000000003';
    const F_HUGE = 'f1000000000000000000000004';

    const P_CHAN = 'p1000000000000000000000001';
    const P_ROOT = 'p1000000000000000000000002';
    const P_LINK = 'p1000000000000000000000003';
    const P_ASK = 'p1000000000000000000000004';

    const orCalls = [];
    const posted = [];
    let step = 0;
    const origFetch = globalThis.fetch;
    globalThis.fetch = async (url, init = {}) => {
      const href = String(url);
      if (href.startsWith('http://127.0.0.1:19999/')) return jsonRes({ok: true});
      if (href === 'https://openrouter.ai/api/v1/chat/completions') {
        const body = JSON.parse(init.body);
        orCalls.push(body);
        step++;
        if (step === 1) {
          // Simulate transient blank stop on round 0 attempt 1 -> must retry WITH view_image still available!
          return jsonRes({id: 'gen-r0-blank', choices: [{finish_reason: 'stop', message: {content: ''}}]});
        }
        if (step === 2) {
          // Retry calls view_image for img_1 (channel) and img_2 (image-only thread root).
          return jsonRes({
            id: 'gen-r0-call1',
            choices: [{
              finish_reason: 'tool_calls',
              message: {
                content: null,
                tool_calls: [{
                  id: 'call_view_1',
                  type: 'function',
                  function: {name: 'view_image', arguments: JSON.stringify({ids: ['img_1', 'img_2']})},
                }],
              },
            }],
          });
        }
        if (step === 3) {
          // Round 1 calls view_image for img_3 (linked post) and img_4 (oversized streaming file).
          return jsonRes({
            id: 'gen-r1-call2',
            choices: [{
              finish_reason: 'tool_calls',
              message: {
                content: null,
                tool_calls: [{
                  id: 'call_view_2',
                  type: 'function',
                  function: {name: 'view_image', arguments: JSON.stringify({ids: ['img_3', 'img_4']})},
                }],
              },
            }],
          });
        }
        // Round 2: all 4 context images are now loaded or marked unviewable, so view_image tool must no longer be offered.
        return jsonRes({
          id: 'gen-r2-final',
          choices: [{finish_reason: 'stop', message: {content: 'Channel image is green, thread root is magenta, linked post is blue, and huge.png exceeded 5 MB.'}}],
        });
      }
      if (href.endsWith('/api/v4/users/login')) {
        return new Response(JSON.stringify({id: BOT_ID, username: 'factbot', roles: 'system_user'}), {
          status: 200,
          headers: {'content-type': 'application/json', token: 'mm-tok'},
        });
      }
      if (href.endsWith('/api/v4/teams/name/osai')) return jsonRes({id: TEAM_ID, name: 'osai', delete_at: 0});
      if (href.endsWith('/api/v4/channels/' + GEN_ID)) {
        return jsonRes({id: GEN_ID, team_id: TEAM_ID, type: 'O', name: 'town-square', display_name: 'General', delete_at: 0});
      }
      if (href.endsWith('/api/v4/channels/' + OFF_ID)) {
        return jsonRes({id: OFF_ID, team_id: TEAM_ID, type: 'O', name: 'off-topic', display_name: 'Off-Topic', delete_at: 0});
      }
      if (href.includes(`/api/v4/channels/${GEN_ID}/posts`)) {
        return jsonRes({
          posts: {
            [P_CHAN]: {
              id: P_CHAN, channel_id: GEN_ID, root_id: '', user_id: OTHER_ID, create_at: 1700000001000,
              message: 'Earlier chart',
              file_ids: [F_CHAN],
              metadata: {files: [{id: F_CHAN, post_id: P_CHAN, name: 'chan.png', mime_type: 'image/png', size: chanPng.length, width: 6, height: 6}]},
            },
          },
        });
      }
      if (href.endsWith(`/api/v4/posts/${P_ROOT}/thread`)) {
        return jsonRes({
          posts: {
            [P_ROOT]: {
              // Image-only thread root (empty message string)!
              id: P_ROOT, channel_id: GEN_ID, root_id: '', user_id: OTHER_ID, create_at: 1700000002000,
              message: '',
              file_ids: [F_ROOT],
              metadata: {files: [{id: F_ROOT, post_id: P_ROOT, name: 'root.png', mime_type: 'image/png', size: rootPng.length, width: 8, height: 8}]},
            },
          },
        });
      }
      if (href.endsWith(`/api/v4/posts/${P_LINK}`)) {
        return jsonRes({
          // Image-only linked permalink post in Off-Topic, plus an oversized stream file without declared size!
          id: P_LINK, channel_id: OFF_ID, root_id: '', user_id: OTHER_ID, create_at: 1700000003000,
          message: '',
          file_ids: [F_LINK, F_HUGE],
          metadata: {
            files: [
              {id: F_LINK, post_id: P_LINK, name: 'linked.png', mime_type: 'image/png', size: linkPng.length, width: 12, height: 6},
              {id: F_HUGE, post_id: P_LINK, name: 'huge.png', mime_type: 'image/png'},
            ],
          },
        });
      }
      if (href.endsWith('/api/v4/users/ids')) {
        return jsonRes([
          {id: BOT_ID, username: 'factbot'},
          {id: USER_ID, username: 'claudiu-s'},
          {id: OTHER_ID, username: 'esr'},
        ]);
      }
      if (href.endsWith(`/api/v4/files/${F_CHAN}`)) return new Response(chanPng, {status: 200});
      if (href.endsWith(`/api/v4/files/${F_ROOT}`)) return new Response(rootPng, {status: 200});
      if (href.endsWith(`/api/v4/files/${F_LINK}`)) return new Response(linkPng, {status: 200});
      if (href.endsWith(`/api/v4/files/${F_HUGE}`)) {
        // Omit content-length so streaming byte counter enforces the 5 MiB cap.
        return new Response(bigStream, {status: 200});
      }
      if (href.endsWith('/api/v4/posts') && init.method === 'POST') {
        const body = JSON.parse(init.body);
        posted.push(body);
        return jsonRes({id: 'r1000000000000000000000001', ...body});
      }
      throw new Error('Unexpected fetch: ' + href);
    };

    try {
      const site = factbot('pw', BOT_ID, WEB_ID, GEN_ID, OFF_ID, undefined, {origin: 'http://127.0.0.1:28872'});
      await site.login();
      site.me = BOT_ID;

      const handle = responder(createPublicAnswer(undefined), 'factbot');
      await site.event({
        event: 'posted',
        data: {
          channel_type: 'O',
          post: JSON.stringify({
            id: P_ASK,
            channel_id: GEN_ID,
            root_id: P_ROOT,
            user_id: USER_ID,
            create_at: 1700000004000,
            message: `@factbot compare this thread image, @esr's channel chart, and http://127.0.0.1:28872/osai/pl/${P_LINK}`,
          }),
        },
      }, () => {}, handle, () => {});

      assert.equal(posted.length, 1);
      assert.match(posted[0].message, /Channel image is green/);
      assert.equal(orCalls.length, 4);

      const bgPacket = JSON.parse(orCalls[0].messages[1].content);
      assert.match(bgPacket.background.channel[0].text, /\[image: img_1\] chan\.png/);
      assert.equal(bgPacket.background.thread[0].text, `[image: img_2] root.png (image/png, 8x8, ${rootPng.length} B)`);
      assert.match(bgPacket.background.linkedPosts[0].text, /\[image: img_3\] linked\.png/);
      assert.match(bgPacket.background.linkedPosts[0].text, /\[image: img_4\] huge\.png/);

      // Round 1 tool message carries 2 image_url blocks (img_1 and img_2).
      const round1ToolMsg = orCalls[2].messages.find(m => m.role === 'tool' && m.tool_call_id === 'call_view_1');
      assert.ok(Array.isArray(round1ToolMsg.content));
      assert.equal(round1ToolMsg.content.filter(p => p.type === 'image_url').length, 2);

      // Round 2 tool message carries img_3 image_url + img_4 streaming size-limit notice, and view_image is removed once none remain unloaded.
      const round2Body = orCalls[3];
      const round2ToolMsg = round2Body.messages.find(m => m.role === 'tool' && m.tool_call_id === 'call_view_2');
      assert.ok(Array.isArray(round2ToolMsg.content));
      assert.equal(round2ToolMsg.content.filter(p => p.type === 'image_url').length, 1);
      assert.match(round2ToolMsg.content.filter(p => p.type === 'text').map(p => p.text).join('\n'), /exceeds 5 MB limit/);
      assert.equal((round2Body.tools ?? []).some(t => t.function?.name === 'view_image'), false);
    } finally {
      globalThis.fetch = origFetch;
    }
  });
});

test('private trial DM supports image-only posts, hides pre-reset images across reset, and combines view_image with run_python in tool mode', async () => {
  await withCredentials(async () => {
    const preResetPng = makePng(4, 4, [90, 90, 90]);
    const postResetPng = makePng(6, 4, [250, 180, 0]);
    const F_PRE = 'f2000000000000000000000001';
    const F_POST = 'f2000000000000000000000002';
    const P_PRE = 'p2000000000000000000000001';
    const P_RST = 'p2000000000000000000000002';
    const P_IMG = 'p2000000000000000000000003';
    const P_ASK = 'p2000000000000000000000004';

    const orCalls = [];
    const posted = [];
    let dmPosts = {};
    let toolStep = 0;

    const origFetch = globalThis.fetch;
    globalThis.fetch = async (url, init = {}) => {
      const href = String(url);
      if (href.startsWith('http://127.0.0.1:19999/')) return jsonRes({ok: true});
      if (href === 'https://openrouter.ai/api/v1/chat/completions') {
        const body = JSON.parse(init.body);
        orCalls.push(body);
        toolStep++;
        if (toolStep === 1) {
          // Model inspects img_1 (the post-reset image; pre-reset image must not exist!) and tries unknown img_2.
          return jsonRes({
            id: 'gen-dm-t1',
            choices: [{
              finish_reason: 'tool_calls',
              message: {
                content: null,
                tool_calls: [{
                  id: 'dm_view_1',
                  type: 'function',
                  function: {name: 'view_image', arguments: JSON.stringify({ids: ['img_1', 'img_2']})},
                }],
              },
            }],
          });
        }
        return jsonRes({
          id: 'gen-dm-t2',
          choices: [{finish_reason: 'stop', message: {content: 'Post-reset image is amber 6x4; no second image exists.'}}],
        });
      }
      if (href.endsWith('/api/v4/users/login')) {
        return new Response(JSON.stringify({id: BOT_ID, username: 'factbot', roles: 'system_user'}), {
          status: 200,
          headers: {'content-type': 'application/json', token: 'mm-tok'},
        });
      }
      if (href.endsWith('/api/v4/channels/' + DM_ID)) {
        return jsonRes({
          id: DM_ID, type: 'D', name: [BOT_ID, USER_ID].sort().join('__'), team_id: '', delete_at: 0,
        });
      }
      if (href.includes(`/api/v4/channels/${DM_ID}/members`)) {
        return jsonRes([{channel_id: DM_ID, user_id: BOT_ID}, {channel_id: DM_ID, user_id: USER_ID}]);
      }
      if (href.includes(`/api/v4/channels/${DM_ID}/posts`)) {
        return jsonRes({posts: dmPosts});
      }
      if (href.endsWith('/api/v4/users/ids')) {
        return jsonRes([{id: BOT_ID, username: 'factbot'}, {id: USER_ID, username: 'claudiu-s'}]);
      }
      if (href.endsWith(`/api/v4/files/${F_PRE}`)) return new Response(preResetPng, {status: 200});
      if (href.endsWith(`/api/v4/files/${F_POST}`)) return new Response(postResetPng, {status: 200});
      if (href.includes('/reactions')) return jsonRes({ok: true});
      if (href.endsWith('/api/v4/posts') && init.method === 'POST') {
        const body = JSON.parse(init.body);
        posted.push(body);
        return jsonRes({id: 'r2000000000000000000000001', ...body});
      }
      throw new Error('Unexpected fetch: ' + href);
    };

    try {
      const dmRespond = privateResponder(
        (question, thread, channel, handle, sources, tool, opts) =>
          answer(question, thread, channel, handle, sources, tool ? {budget: tool.budget ?? turnBudget(30000)} : undefined, opts),
        async () => [],
        {toolMs: 30000, defaultMode: 'main'}
      );
      const site = factbot('pw', BOT_ID, WEB_ID, GEN_ID, OFF_ID, {userId: USER_ID, respond: dmRespond}, {origin: 'http://127.0.0.1:28872'});
      await site.login();
      site.me = BOT_ID;

      dmPosts = {
        [P_PRE]: {
          id: P_PRE, channel_id: DM_ID, root_id: '', user_id: USER_ID, create_at: 1700000010000,
          message: 'old pre-reset chart',
          file_ids: [F_PRE],
          metadata: {files: [{id: F_PRE, post_id: P_PRE, name: 'old.png', mime_type: 'image/png', size: preResetPng.length}]},
        },
        [P_RST]: {
          id: P_RST, channel_id: DM_ID, root_id: '', user_id: USER_ID, create_at: 1700000020000,
          message: 'reset main',
        },
        [P_IMG]: {
          // Image-only DM post AFTER reset must be kept as non-control history!
          id: P_IMG, channel_id: DM_ID, root_id: '', user_id: USER_ID, create_at: 1700000030000,
          message: '',
          file_ids: [F_POST],
          metadata: {files: [{id: F_POST, post_id: P_IMG, name: 'amber.png', mime_type: 'image/png', size: postResetPng.length, width: 6, height: 4}]},
        },
      };

      await site.event({
        event: 'posted',
        data: {
          channel_type: 'D',
          post: JSON.stringify({
            id: P_ASK,
            channel_id: DM_ID,
            root_id: '',
            user_id: USER_ID,
            create_at: 1700000040000,
            message: 'tool check my earlier image',
          }),
        },
      }, () => {}, () => {}, () => {});

      assert.equal(posted.length, 1);
      assert.match(posted[0].message, /Post-reset image is amber 6x4/);
      assert.equal(orCalls.length, 2);

      // Both run_python and view_image were offered together in DM tool mode!
      const toolNames = (orCalls[0].tools ?? []).map(t => t.function?.name).filter(Boolean);
      assert.ok(toolNames.includes('run_python'));
      assert.ok(toolNames.includes('view_image'));

      // Pre-reset old.png was completely excluded; img_1 is amber.png and img_2 is unknown.
      const packet = JSON.parse(orCalls[0].messages[1].content);
      assert.equal(packet.background.channel.length, 1);
      assert.match(packet.background.channel[0].text, /\[image: img_1\] amber\.png/);
      const toolMsg = orCalls[1].messages.find(m => m.role === 'tool' && m.tool_call_id === 'dm_view_1');
      assert.ok(Array.isArray(toolMsg.content));
      assert.equal(toolMsg.content.filter(p => p.type === 'image_url').length, 1);
      assert.match(toolMsg.content.filter(p => p.type === 'text').map(p => p.text).join('\n'), /Unknown image handle "img_2"/);
    } finally {
      globalThis.fetch = origFetch;
    }
  });
});
