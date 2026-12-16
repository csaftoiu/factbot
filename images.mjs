export const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
export const MAX_IMAGE_SIDE = 8000;
export const MAX_TURN_IMAGE_BYTES = 20 * 1024 * 1024;
export const MAX_UPLOAD_IMAGES = 10;
export const MAX_CONTEXT_VIEWS = 6;
export const MAX_IMAGE_ROUNDS = 3;

const CANDIDATE_IMAGE_MIMES = new Set([
  'image/png',
  'image/jpeg',
  'image/jpg',
  'image/gif',
  'image/webp',
]);
const CANDIDATE_IMAGE_EXT = /\.(?:png|jpe?g|gif|webp)$/i;
const GENERIC_MIMES = new Set(['', 'application/octet-stream', 'binary/octet-stream']);

export const viewImageTool = {
  type: 'function',
  function: {
    name: 'view_image',
    description: 'Inspect one or more earlier images from background (channel, thread or linkedPosts) by their img_N handle.',
    parameters: {
      type: 'object',
      properties: {
        ids: {
          type: 'array',
          items: {type: 'string'},
          minItems: 1,
          maxItems: 4,
          description: 'Image handles from [image: img_N] lines in background, such as ["img_1"].',
        },
      },
      required: ['ids'],
      additionalProperties: false,
    },
  },
};

export function safeName(name, fallback = 'attachment') {
  if (typeof name !== 'string') return fallback;
  const cleaned = name
    .replace(/[^A-Za-z0-9._-]+/g, '_')
    .replace(/_+/g, '_')
    .replace(/^[._-]+|[._-]+$/g, '');
  if (!cleaned) return fallback;
  if (cleaned.length <= 80) return cleaned;
  const dot = cleaned.lastIndexOf('.');
  if (dot > 0 && cleaned.length - dot <= 10) {
    const ext = cleaned.slice(dot);
    return cleaned.slice(0, 80 - ext.length) + ext;
  }
  return cleaned.slice(0, 80);
}

export function formatBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes < 0) return 'unknown size';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1).replace(/\.0$/, '')} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1).replace(/\.0$/, '')} MB`;
}

export function kindOf(buf) {
  if (!Buffer.isBuffer(buf)) return null;
  if (buf.length >= 8 &&
      buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47 &&
      buf[4] === 0x0d && buf[5] === 0x0a && buf[6] === 0x1a && buf[7] === 0x0a) {
    return 'image/png';
  }
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return 'image/jpeg';
  }
  if (buf.length >= 6) {
    const sig = buf.subarray(0, 6).toString('ascii');
    if (sig === 'GIF87a' || sig === 'GIF89a') return 'image/gif';
  }
  if (buf.length >= 12 &&
      buf.subarray(0, 4).toString('ascii') === 'RIFF' &&
      buf.subarray(8, 12).toString('ascii') === 'WEBP') {
    return 'image/webp';
  }
  return null;
}

function exifSwapAxes(exif) {
  if (exif.length < 14 || exif.subarray(0, 6).toString('ascii') !== 'Exif\0\0') return false;
  const tiff = exif.subarray(6);
  const endian = tiff.subarray(0, 2).toString('ascii');
  if (endian !== 'II' && endian !== 'MM') return false;
  const u16 = off => endian === 'II' ? tiff.readUInt16LE(off) : tiff.readUInt16BE(off);
  const u32 = off => endian === 'II' ? tiff.readUInt32LE(off) : tiff.readUInt32BE(off);
  if (u16(2) !== 0x002a) return false;
  const ifd = u32(4);
  if (ifd + 2 > tiff.length) return false;
  const entries = u16(ifd);
  for (let idx = 0; idx < entries; idx++) {
    const off = ifd + 2 + idx * 12;
    if (off + 12 > tiff.length) break;
    if (u16(off) === 0x0112) {
      const orientation = u16(off + 8);
      return orientation >= 5 && orientation <= 8;
    }
  }
  return false;
}

const JPEG_SOF_MARKERS = new Set([
  0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7,
  0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf,
]);

export function dimsOf(buf, mime = kindOf(buf)) {
  if (!Buffer.isBuffer(buf) || !mime) return null;
  let w = 0;
  let h = 0;
  if (mime === 'image/png') {
    if (buf.length < 24 || buf.subarray(12, 16).toString('ascii') !== 'IHDR') return null;
    w = buf.readUInt32BE(16);
    h = buf.readUInt32BE(20);
  } else if (mime === 'image/gif') {
    if (buf.length < 10) return null;
    w = buf.readUInt16LE(6);
    h = buf.readUInt16LE(8);
  } else if (mime === 'image/webp') {
    if (buf.length < 20) return null;
    const chunk = buf.subarray(12, 16).toString('ascii');
    if (chunk === 'VP8 ') {
      if (buf.length < 30 || buf[23] !== 0x9d || buf[24] !== 0x01 || buf[25] !== 0x2a) return null;
      w = buf.readUInt16LE(26) & 0x3fff;
      h = buf.readUInt16LE(28) & 0x3fff;
    } else if (chunk === 'VP8L') {
      if (buf.length < 25 || buf[20] !== 0x2f) return null;
      const bits = buf.readUInt32LE(21);
      w = (bits & 0x3fff) + 1;
      h = ((bits >>> 14) & 0x3fff) + 1;
    } else if (chunk === 'VP8X') {
      if (buf.length < 30) return null;
      w = (buf[24] | (buf[25] << 8) | (buf[26] << 16)) + 1;
      h = (buf[27] | (buf[28] << 8) | (buf[29] << 16)) + 1;
    } else {
      return null;
    }
  } else if (mime === 'image/jpeg') {
    let i = 2;
    let swap = false;
    let seenExif = false;
    while (i < buf.length) {
      if (buf[i] !== 0xff) { i++; continue; }
      while (i < buf.length && buf[i] === 0xff) i++;
      if (i >= buf.length) break;
      const marker = buf[i];
      i++;
      if (marker === 0xd9 || marker === 0xda) break;
      if (marker === 0x00 || marker === 0x01 || marker === 0xd8 || (marker >= 0xd0 && marker <= 0xd7)) continue;
      if (i + 2 > buf.length) break;
      const segLen = buf.readUInt16BE(i);
      if (segLen < 2 || i + segLen > buf.length) break;
      if (marker === 0xe1 && !seenExif) {
        const seg = buf.subarray(i + 2, i + segLen);
        if (seg.length >= 6 && seg.subarray(0, 6).toString('ascii') === 'Exif\0\0') {
          seenExif = true;
          swap = exifSwapAxes(seg);
        }
      } else if (JPEG_SOF_MARKERS.has(marker) && !w && !h) {
        if (segLen < 7) return null;
        h = buf.readUInt16BE(i + 3);
        w = buf.readUInt16BE(i + 5);
      }
      if (w && h && seenExif) break;
      i += segLen;
    }
    if (swap) [w, h] = [h, w];
  }
  return Number.isInteger(w) && Number.isInteger(h) && w >= 1 && h >= 1 ? [w, h] : null;
}

export function inspectImage(buf, {maxBytes = MAX_IMAGE_BYTES, maxSide = MAX_IMAGE_SIDE} = {}) {
  if (!Buffer.isBuffer(buf) || buf.length === 0) {
    return {ok: false, reason: 'empty_file', message: 'empty file'};
  }
  if (buf.length > maxBytes) {
    return {
      ok: false,
      reason: 'too_large',
      message: `exceeds ${formatBytes(maxBytes)} limit (${formatBytes(buf.length)})`,
    };
  }
  const mime = kindOf(buf);
  if (!mime) {
    return {
      ok: false,
      reason: 'unsupported_format',
      message: 'unsupported format; only PNG, JPEG, GIF and WebP images are supported',
    };
  }
  const dims = dimsOf(buf, mime);
  if (!dims) {
    return {ok: false, reason: 'corrupt_image', message: 'unreadable or corrupt image header'};
  }
  const [width, height] = dims;
  if (width > maxSide || height > maxSide) {
    return {
      ok: false,
      reason: 'dimensions_exceeded',
      mime,
      width,
      height,
      message: `dimensions ${width}x${height} exceed ${maxSide}px limit`,
    };
  }
  return {
    ok: true,
    mime,
    width,
    height,
    bytes: buf.length,
    dataUrl: `data:${mime};base64,${buf.toString('base64')}`,
  };
}

function normalizedMime(raw) {
  return typeof raw === 'string' ? raw.split(';', 1)[0].trim().toLowerCase() : '';
}

export function isCandidateImageMeta(file) {
  const mime = normalizedMime(file?.mimeType);
  if (CANDIDATE_IMAGE_MIMES.has(mime)) return true;
  if (mime && !GENERIC_MIMES.has(mime)) return false;
  return typeof file?.name === 'string' && CANDIDATE_IMAGE_EXT.test(file.name);
}

function isExplicitNonImageMeta(file) {
  const mime = normalizedMime(file?.mimeType);
  if (!mime || GENERIC_MIMES.has(mime)) return false;
  return !CANDIDATE_IMAGE_MIMES.has(mime);
}

function formatDescriptorMeta(file) {
  const parts = [];
  const mime = normalizedMime(file?.mimeType);
  if (mime) parts.push(mime === 'image/jpg' ? 'image/jpeg' : mime);
  if (Number.isSafeInteger(file?.width) && file.width > 0 &&
      Number.isSafeInteger(file?.height) && file.height > 0) {
    parts.push(`${file.width}x${file.height}`);
  }
  if (Number.isSafeInteger(file?.size) && file.size >= 0) {
    parts.push(formatBytes(file.size));
  }
  return parts.join(', ') || 'attachment';
}

export function selectHistoryPosts(posts, count, limit, root) {
  const hasRoot = Boolean(root && (root.text || root.files?.length));
  const first = hasRoot ? [root] : [];
  const picked = [];
  for (const p of posts.filter(p => p !== root).slice(-count).reverse()) {
    const textLen = Math.min((p.text ?? '').length, 1200) + (p.files?.length ? p.files.length * 64 : 0);
    if (textLen > limit) break;
    picked.push(p);
    limit -= textLen;
  }
  return [...first, ...picked.reverse()];
}

async function hydratePostFiles(site, posts, signal) {
  if (!site?.fileInfo) return;
  const tasks = [];
  for (const post of posts) {
    if (!post?.files?.length) continue;
    tasks.push((async () => {
      const resolved = await Promise.all(post.files.map(async f => {
        if (f.name !== undefined || f.mimeType !== undefined || f.size !== undefined) return f;
        try {
          return await site.fileInfo(f.id, post.id, {signal});
        } catch (err) {
          if (signal?.aborted) throw err;
          return null;
        }
      }));
      post.files = resolved.filter(Boolean);
    })());
  }
  if (tasks.length) await Promise.all(tasks);
}

export async function prepareTurnImages(site, {
  channelPosts = [],
  threadPosts = [],
  linkedPosts = [],
  msg = null,
  signal,
} = {}) {
  const linkedAll = linkedPosts.flatMap(p => p?.threadRoot ? [p.threadRoot, p] : [p]).filter(Boolean);
  const contextPosts = [...channelPosts, ...threadPosts, ...linkedAll];
  const allPosts = msg ? [...contextPosts, msg] : contextPosts;
  if (!allPosts.some(p => p?.files?.length)) {
    return {
      hasAny: false,
      hasUploads: false,
      notesForPost: undefined,
      uploadLines: [],
      kbImageParts: [],
      buildQuestionText: q => q,
      options: undefined,
    };
  }

  await hydratePostFiles(site, allPosts, signal);
  if (!allPosts.some(p => p?.files?.length)) {
    return {
      hasAny: false,
      hasUploads: false,
      notesForPost: undefined,
      uploadLines: [],
      kbImageParts: [],
      buildQuestionText: q => q,
      options: undefined,
    };
  }

  let nextIdx = 1;
  let turnBytesLoaded = 0;
  let viewsUsed = 0;
  const byKey = new Map();
  const byHandle = new Map();
  const postNotes = new Map();

  const registerImage = (postId, file, scope) => {
    const key = `${postId}:${file.id}`;
    if (byKey.has(key)) return byKey.get(key);
    const handle = `img_${nextIdx++}`;
    const entry = {
      handle,
      key,
      postId,
      fileId: file.id,
      name: safeName(file.name, handle),
      mimeType: normalizedMime(file.mimeType) || undefined,
      size: file.size,
      width: file.width,
      height: file.height,
      scope,
      loaded: false,
      unviewable: null,
      cached: null,
    };
    byKey.set(key, entry);
    byHandle.set(handle, entry);
    return entry;
  };

  // 1. Register context post attachments in reading order.
  for (const post of contextPosts) {
    if (!post?.files?.length || postNotes.has(post)) continue;
    const lines = [];
    for (const file of post.files.slice(0, MAX_UPLOAD_IMAGES)) {
      if (isCandidateImageMeta(file)) {
        const entry = registerImage(post.id, file, 'context');
        const meta = formatDescriptorMeta(file);
        if (Number.isSafeInteger(file.size) && file.size > MAX_IMAGE_BYTES) {
          entry.unviewable = `exceeds ${formatBytes(MAX_IMAGE_BYTES)} limit (${formatBytes(file.size)})`;
          lines.push(`[image: ${entry.handle}] ${entry.name} (${meta}; ${entry.unviewable})`);
        } else if ((Number.isSafeInteger(file.width) && file.width > MAX_IMAGE_SIDE) ||
                   (Number.isSafeInteger(file.height) && file.height > MAX_IMAGE_SIDE)) {
          entry.unviewable = `dimensions ${file.width}x${file.height} exceed ${MAX_IMAGE_SIDE}px limit`;
          lines.push(`[image: ${entry.handle}] ${entry.name} (${meta}; ${entry.unviewable})`);
        } else {
          lines.push(`[image: ${entry.handle}] ${entry.name} (${meta})`);
        }
      } else {
        const name = safeName(file.name, 'attachment');
        lines.push(`[file: ${name} (${formatDescriptorMeta(file)}): non-image attachment]`);
      }
    }
    if (post.files.length > MAX_UPLOAD_IMAGES) {
      lines.push(`[file: ${post.files.length - MAX_UPLOAD_IMAGES} additional attachment(s) omitted]`);
    }
    if (lines.length) postNotes.set(post, lines.join('\n'));
  }

  // 2. Fetch and inspect all attachments uploaded on the current message in parallel.
  const uploadItems = [];
  const rawMsgFiles = msg?.files ?? [];
  const msgSlice = rawMsgFiles.slice(0, MAX_UPLOAD_IMAGES);
  const fetchedUploads = await Promise.all(msgSlice.map(async file => {
    if (isExplicitNonImageMeta(file)) {
      return {kind: 'non_image', file};
    }
    if (Number.isSafeInteger(file.size) && file.size > MAX_IMAGE_BYTES) {
      return {
        kind: 'error',
        file,
        message: `exceeds ${formatBytes(MAX_IMAGE_BYTES)} limit (${formatBytes(file.size)})`,
      };
    }
    if (!site?.fetchFile) {
      return {kind: 'error', file, message: 'file download unavailable'};
    }
    try {
      const res = await site.fetchFile(file.id, {maxBytes: MAX_IMAGE_BYTES, signal});
      if (res?.tooLarge) {
        return {
          kind: 'error',
          file,
          message: `exceeds ${formatBytes(MAX_IMAGE_BYTES)} limit (${formatBytes(res.bytes)})`,
        };
      }
      const info = inspectImage(res?.buffer, {maxBytes: MAX_IMAGE_BYTES, maxSide: MAX_IMAGE_SIDE});
      if (!info.ok) {
        if (info.reason === 'unsupported_format' && !isCandidateImageMeta(file)) {
          return {kind: 'non_image', file};
        }
        return {kind: 'error', file, message: info.message};
      }
      return {kind: 'image', file, info};
    } catch (err) {
      if (signal?.aborted) throw err;
      return {kind: 'error', file, message: 'could not download attachment'};
    }
  }));

  const uploadLines = [];
  const kbImageParts = [];
  let uploadedImageCount = 0;
  let uploadedImageBytes = 0;

  for (const item of fetchedUploads) {
    if (item.kind === 'non_image') {
      const name = safeName(item.file.name, 'attachment');
      const line = `[file: ${name} (${formatDescriptorMeta(item.file)}): unsupported non-image attachment; only PNG, JPEG, GIF and WebP images are supported]`;
      uploadLines.push(line);
      uploadItems.push({line, part: null});
      continue;
    }
    const entry = registerImage(msg.id, item.file, 'upload');
    if (item.kind === 'error') {
      entry.unviewable = item.message;
      const line = `[image: ${entry.handle}] ${entry.name} (not loaded: ${item.message})`;
      uploadLines.push(line);
      uploadItems.push({line, part: null});
      continue;
    }
    const {info} = item;
    if (turnBytesLoaded + info.bytes > MAX_TURN_IMAGE_BYTES) {
      entry.unviewable = `turn ${formatBytes(MAX_TURN_IMAGE_BYTES)} image budget reached`;
      const line = `[image: ${entry.handle}] ${entry.name} (not loaded: ${entry.unviewable})`;
      uploadLines.push(line);
      uploadItems.push({line, part: null});
      continue;
    }
    entry.loaded = true;
    turnBytesLoaded += info.bytes;
    uploadedImageCount++;
    uploadedImageBytes += info.bytes;
    const line = `[image: ${entry.handle}] ${entry.name} (${info.mime}, ${info.width}x${info.height}, ${formatBytes(info.bytes)})`;
    const part = {type: 'image_url', image_url: {url: info.dataUrl}};
    uploadLines.push(line);
    kbImageParts.push(part);
    uploadItems.push({line, part});
  }
  if (rawMsgFiles.length > MAX_UPLOAD_IMAGES) {
    const line = `[image: ${rawMsgFiles.length - MAX_UPLOAD_IMAGES} additional attachment(s) omitted; max ${MAX_UPLOAD_IMAGES} per message]`;
    uploadLines.push(line);
    uploadItems.push({line, part: null});
  }

  const buildQuestionText = question => {
    if (!uploadLines.length) return question;
    return question ? `${question}\n${uploadLines.join('\n')}` : uploadLines.join('\n');
  };

  const buildUserContent = question => {
    if (!uploadItems.length) return question;
    if (!kbImageParts.length) return buildQuestionText(question);
    const parts = [];
    if (question) parts.push({type: 'text', text: question});
    for (const item of uploadItems) {
      parts.push({type: 'text', text: item.line});
      if (item.part) parts.push(item.part);
    }
    return parts;
  };

  const contextEntries = [...byHandle.values()].filter(e => e.scope === 'context');

  const resolver = {
    hasUnloaded() {
      return Boolean(
        site?.fetchFile &&
        viewsUsed < MAX_CONTEXT_VIEWS &&
        turnBytesLoaded < MAX_TURN_IMAGE_BYTES &&
        contextEntries.some(e => !e.loaded && !e.unviewable)
      );
    },
    async resolveToolCall(rawArgs, callSignal) {
      const activeSignal = callSignal ?? signal;
      let parsed;
      try {
        parsed = typeof rawArgs === 'string' ? JSON.parse(rawArgs) : rawArgs;
      } catch {
        return {
          content: 'Invalid view_image JSON arguments. Pass {"ids": ["img_1"]}.',
          requestedCount: 0,
          loadedCount: 0,
          addedBytes: 0,
        };
      }
      const rawIds = Array.isArray(parsed?.ids)
        ? parsed.ids
        : typeof parsed?.id === 'string'
          ? [parsed.id]
          : null;
      if (!rawIds || !rawIds.length) {
        return {
          content: 'Pass at least one img_N handle in {"ids": ["img_1"]}.',
          requestedCount: 0,
          loadedCount: 0,
          addedBytes: 0,
        };
      }
      const ids = [...new Set(rawIds.filter(v => typeof v === 'string').map(v => v.trim().toLowerCase()).filter(Boolean))].slice(0, 4);
      if (!ids.length) {
        return {
          content: 'No valid img_N string handles supplied.',
          requestedCount: 0,
          loadedCount: 0,
          addedBytes: 0,
        };
      }

      const parts = [];
      let hasImagePart = false;
      let loadedCount = 0;
      let addedBytes = 0;

      for (const id of ids) {
        activeSignal?.throwIfAborted?.();
        const entry = byHandle.get(id);
        if (!entry) {
          parts.push({type: 'text', text: `Unknown image handle "${safeName(id, 'unknown')}". Only img_N handles listed in background can be viewed.`});
          continue;
        }
        if (entry.scope === 'upload') {
          parts.push({type: 'text', text: `[image: ${entry.handle}] ${entry.name} is already attached to the latest user message.`});
          continue;
        }
        if (entry.unviewable) {
          parts.push({type: 'text', text: `[image: ${entry.handle}] ${entry.name} (not loaded: ${entry.unviewable})`});
          continue;
        }
        if (entry.cached) {
          const {info} = entry.cached;
          parts.push({
            type: 'text',
            text: `[image: ${entry.handle}] ${entry.name} (${info.mime}, ${info.width}x${info.height}, ${formatBytes(info.bytes)})`,
          });
          parts.push({type: 'image_url', image_url: {url: info.dataUrl}});
          hasImagePart = true;
          loadedCount++;
          continue;
        }
        if (viewsUsed >= MAX_CONTEXT_VIEWS) {
          parts.push({type: 'text', text: `[image: ${entry.handle}] ${entry.name} (not loaded: limit of ${MAX_CONTEXT_VIEWS} context images per turn reached)`});
          continue;
        }
        if (!site?.fetchFile) {
          entry.unviewable = 'file download unavailable';
          parts.push({type: 'text', text: `[image: ${entry.handle}] ${entry.name} (not loaded: ${entry.unviewable})`});
          continue;
        }
        try {
          const res = await site.fetchFile(entry.fileId, {maxBytes: MAX_IMAGE_BYTES, signal: activeSignal});
          if (res?.tooLarge) {
            entry.unviewable = `exceeds ${formatBytes(MAX_IMAGE_BYTES)} limit (${formatBytes(res.bytes)})`;
            parts.push({type: 'text', text: `[image: ${entry.handle}] ${entry.name} (not loaded: ${entry.unviewable})`});
            continue;
          }
          const info = inspectImage(res?.buffer, {maxBytes: MAX_IMAGE_BYTES, maxSide: MAX_IMAGE_SIDE});
          if (!info.ok) {
            entry.unviewable = info.message;
            parts.push({type: 'text', text: `[image: ${entry.handle}] ${entry.name} (not loaded: ${entry.unviewable})`});
            continue;
          }
          if (turnBytesLoaded + info.bytes > MAX_TURN_IMAGE_BYTES) {
            entry.unviewable = `turn ${formatBytes(MAX_TURN_IMAGE_BYTES)} image budget reached`;
            parts.push({type: 'text', text: `[image: ${entry.handle}] ${entry.name} (not loaded: ${entry.unviewable})`});
            continue;
          }
          viewsUsed++;
          turnBytesLoaded += info.bytes;
          addedBytes += info.bytes;
          entry.loaded = true;
          entry.cached = {info};
          parts.push({
            type: 'text',
            text: `[image: ${entry.handle}] ${entry.name} (${info.mime}, ${info.width}x${info.height}, ${formatBytes(info.bytes)})`,
          });
          parts.push({type: 'image_url', image_url: {url: info.dataUrl}});
          hasImagePart = true;
          loadedCount++;
        } catch (err) {
          if (activeSignal?.aborted) throw err;
          entry.unviewable = 'could not download attachment';
          parts.push({type: 'text', text: `[image: ${entry.handle}] ${entry.name} (not loaded: ${entry.unviewable})`});
        }
      }

      return {
        content: hasImagePart ? parts : parts.map(p => p.text).join('\n'),
        requestedCount: ids.length,
        loadedCount,
        addedBytes,
      };
    },
  };

  const hasAny = Boolean(postNotes.size || uploadLines.length);
  return {
    hasAny,
    hasUploads: uploadLines.length > 0,
    notesForPost: postNotes.size ? p => postNotes.get(p) ?? '' : undefined,
    uploadLines,
    kbImageParts,
    buildQuestionText,
    options: hasAny ? {
      buildUserContent,
      buildQuestionText,
      kbImageParts,
      uploadedImageCount,
      uploadedImageBytes,
      contextImageCount: contextEntries.length,
      resolver,
    } : undefined,
  };
}
