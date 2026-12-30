'use strict';
// Cutline — local video editor server. No dependencies: Node.js + FFmpeg only.
// Binds to 127.0.0.1, so nothing is reachable from other machines.

const http = require('http');
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const zlib = require('zlib');
const { spawn } = require('child_process');

const ROOT = __dirname;
const PUBLIC = path.join(ROOT, 'public');
const DATA = path.join(ROOT, 'data');
const DIRS = {
  media: path.join(DATA, 'media'),
  fonts: path.join(DATA, 'fonts'),
  projects: path.join(DATA, 'projects'),
};
for (const d of Object.values(DIRS)) fs.mkdirSync(d, { recursive: true });

// Inside the app folder: Windows ransomware protection blocks writes to Videos/Documents.
const DEFAULT_EXPORT_DIR = path.join(ROOT, 'Exports');
const argv = process.argv.slice(2);
const argValue = (n) => { const i = argv.indexOf(n); return i >= 0 ? argv[i + 1] : null; };
let PORT = Number(argValue('--port')) || Number(process.env.PORT) || 5178;
const HOST = '127.0.0.1';

const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.gif': 'image/gif', '.bmp': 'image/bmp', '.avif': 'image/avif',
  '.mp4': 'video/mp4', '.m4v': 'video/mp4', '.mov': 'video/mp4', '.webm': 'video/webm',
  '.mp3': 'audio/mpeg', '.m4a': 'audio/mp4', '.aac': 'audio/aac', '.wav': 'audio/wav', '.ogg': 'audio/ogg',
  '.opus': 'audio/ogg', '.flac': 'audio/flac', '.ttf': 'font/ttf', '.otf': 'font/otf', '.woff': 'font/woff',
  '.woff2': 'font/woff2',
};

// ---------------------------------------------------------------- helpers
function run(cmd, args, { maxBuffer = 512 * 1024 * 1024, cwd } = {}) {
  return new Promise((resolve, reject) => {
    const p = spawn(cmd, args, { windowsHide: true, cwd });
    const out = []; let size = 0; let errTail = '';
    p.stdout.on('data', (d) => { size += d.length; if (size <= maxBuffer) out.push(d); });
    p.stderr.on('data', (d) => { errTail = (errTail + d.toString()).slice(-4000); });
    p.on('error', reject);
    p.on('close', (code) => resolve({ code, stdout: Buffer.concat(out), stderr: errTail }));
  });
}

function send(res, code, obj) {
  const b = Buffer.from(JSON.stringify(obj));
  res.writeHead(code, { 'Content-Type': MIME['.json'], 'Content-Length': b.length, 'Cache-Control': 'no-store' });
  res.end(b);
}

function readBody(req, limit = 64 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = []; let n = 0;
    req.on('data', (c) => {
      n += c.length;
      if (n > limit) { reject(new Error('Request too large')); req.destroy(); } else chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}
async function readJson(req) { const b = await readBody(req); return b.length ? JSON.parse(b.toString('utf8')) : {}; }

function pipeToFile(req, file) {
  return new Promise((resolve, reject) => {
    const ws = fs.createWriteStream(file);
    req.pipe(ws);
    ws.on('finish', resolve);
    ws.on('error', reject);
    req.on('error', reject);
  });
}

const safeName = (s) => String(s || 'Untitled').replace(/[<>:"/\\|?*\x00-\x1f]/g, '').trim().slice(0, 120) || 'Untitled';
const validId = (id) => /^[A-Za-z0-9_-]{1,64}$/.test(id);

function insideDir(base, rel) {
  const p = path.normalize(path.join(base, rel));
  return p.startsWith(base + path.sep) ? p : null;
}

// /data/media/abc.mp4 -> absolute path inside DATA
function urlToDataPath(url) {
  if (typeof url !== 'string' || !url.startsWith('/data/')) return null;
  return insideDir(DATA, decodeURIComponent(url.slice('/data/'.length)));
}

async function sendFile(req, res, file) {
  let st;
  try { st = await fsp.stat(file); } catch { return send(res, 404, { error: 'Not found' }); }
  if (!st.isFile()) return send(res, 404, { error: 'Not found' });
  const type = MIME[path.extname(file).toLowerCase()] || 'application/octet-stream';
  const range = req.headers.range;
  const common = { 'Content-Type': type, 'Accept-Ranges': 'bytes', 'Cache-Control': 'no-cache' };
  if (range) {
    const m = /bytes=(\d*)-(\d*)/.exec(range);
    let start, end;
    if (!m) { start = 0; end = st.size - 1; }
    else if (m[1] === '') { start = Math.max(0, st.size - Number(m[2])); end = st.size - 1; }
    else { start = Number(m[1]); end = m[2] ? Math.min(Number(m[2]), st.size - 1) : st.size - 1; }
    if (start >= st.size || start > end) {
      res.writeHead(416, { 'Content-Range': `bytes */${st.size}` }); return res.end();
    }
    res.writeHead(206, { ...common, 'Content-Length': end - start + 1, 'Content-Range': `bytes ${start}-${end}/${st.size}` });
    if (req.method === 'HEAD') return res.end();
    fs.createReadStream(file, { start, end }).pipe(res);
  } else {
    res.writeHead(200, { ...common, 'Content-Length': st.size });
    if (req.method === 'HEAD') return res.end();
    fs.createReadStream(file).pipe(res);
  }
}

// ---------------------------------------------------------------- media import
const IMAGE_EXT = ['.jpg', '.jpeg', '.png', '.webp', '.gif', '.bmp', '.avif'];
const BROWSER_VIDEO_EXT = ['.mp4', '.m4v', '.mov', '.webm'];
const BROWSER_VCODEC = ['h264', 'vp8', 'vp9', 'av1'];
const BROWSER_ACODEC = ['aac', 'mp3', 'opus', 'vorbis'];
const BROWSER_AUDIO_EXT = ['.mp3', '.m4a', '.aac', '.wav', '.ogg', '.opus', '.flac', '.webm'];
const BROWSER_AUDIO_CODEC = ['mp3', 'aac', 'opus', 'vorbis', 'flac', 'pcm_s16le', 'pcm_s24le', 'pcm_f32le', 'pcm_u8'];

async function probe(file) {
  const r = await run('ffprobe', ['-v', 'error', '-print_format', 'json', '-show_format', '-show_streams', file]);
  if (r.code !== 0) throw new Error('This file could not be read: ' + r.stderr.split('\n')[0]);
  return JSON.parse(r.stdout.toString());
}

async function ffmpeg(args) {
  const r = await run('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', ...args]);
  if (r.code !== 0) throw new Error('FFmpeg failed: ' + r.stderr.trim().split('\n').slice(-2).join(' '));
  return r;
}

async function processMedia(id, raw, name, ext) {
  const info = await probe(raw);
  const streams = info.streams || [];
  const v = streams.find((s) => s.codec_type === 'video' && !(s.disposition && s.disposition.attached_pic));
  const a = streams.find((s) => s.codec_type === 'audio');
  let type = IMAGE_EXT.includes(ext) ? 'image' : v ? 'video' : a ? 'audio' : null;
  if (!type) throw new Error('No video, audio or image found in this file.');
  let duration = parseFloat(info.format?.duration || v?.duration || a?.duration) || 0;
  let file = raw;

  if (type === 'video') {
    const pixOk = !v.pix_fmt || ['yuv420p', 'yuvj420p'].includes(v.pix_fmt) || v.codec_name !== 'h264';
    const ok = BROWSER_VIDEO_EXT.includes(ext) && BROWSER_VCODEC.includes(v.codec_name) && pixOk &&
      (!a || BROWSER_ACODEC.includes(a.codec_name));
    if (!ok) {
      const out = path.join(DIRS.media, id + '.mp4');
      await ffmpeg(['-i', raw, '-map', '0:v:0', '-map', '0:a:0?', '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '18',
        '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-b:a', '192k', '-movflags', '+faststart', out]);
      if (out !== raw) await fsp.unlink(raw).catch(() => {});
      file = out;
    }
  } else if (type === 'audio') {
    const ok = BROWSER_AUDIO_EXT.includes(ext) && BROWSER_AUDIO_CODEC.includes(a.codec_name);
    if (!ok) {
      const out = path.join(DIRS.media, id + '.m4a');
      await ffmpeg(['-i', raw, '-vn', '-c:a', 'aac', '-b:a', '192k', out]);
      if (out !== raw) await fsp.unlink(raw).catch(() => {});
      file = out;
    }
  }

  let width = v ? v.width : 0, height = v ? v.height : 0;
  const rot = Number(v?.tags?.rotate || (v?.side_data_list || []).find((s) => s.rotation != null)?.rotation || 0);
  if (Math.abs(rot) % 180 === 90) [width, height] = [height, width];

  const meta = {
    id, name, type, url: '/data/media/' + path.basename(file), duration: type === 'image' ? 0 : duration,
    width, height, hasAudio: type === 'audio' || (type === 'video' && !!a),
  };

  // thumbnails
  if (type === 'video') {
    const thumb = path.join(DIRS.media, id + '.thumb.jpg');
    await ffmpeg(['-ss', String(Math.min(1, duration / 3)), '-i', file, '-frames:v', '1', '-vf', 'scale=320:-2', '-q:v', '4', thumb])
      .catch(() => ffmpeg(['-i', file, '-frames:v', '1', '-vf', 'scale=320:-2', '-q:v', '4', thumb]));
    meta.thumb = '/data/media/' + path.basename(thumb);
    // filmstrip: up to 40 frames tiled horizontally
    const n = Math.max(4, Math.min(40, Math.ceil(duration / 2)));
    const tmpDir = path.join(DIRS.media, id + '_frames');
    await fsp.mkdir(tmpDir, { recursive: true });
    try {
      await ffmpeg(['-i', file, '-vf', `fps=${(n / Math.max(duration, 0.1)).toFixed(6)},scale=-2:72`, '-frames:v', String(n), '-q:v', '5', path.join(tmpDir, '%03d.jpg')]);
      const count = (await fsp.readdir(tmpDir)).filter((f) => f.endsWith('.jpg')).length;
      if (count > 0) {
        const strip = path.join(DIRS.media, id + '.strip.jpg');
        await ffmpeg(['-i', path.join(tmpDir, '%03d.jpg'), '-vf', `tile=${count}x1`, '-frames:v', '1', '-q:v', '5', strip]);
        meta.strip = '/data/media/' + path.basename(strip);
        meta.stripCount = count;
      }
    } catch (e) { console.warn('filmstrip failed', e.message); }
    await fsp.rm(tmpDir, { recursive: true, force: true });
  } else if (type === 'image') {
    const thumb = path.join(DIRS.media, id + '.thumb.jpg');
    await ffmpeg(['-i', file, '-frames:v', '1', '-vf', 'scale=320:-2', '-q:v', '4', thumb]).catch(() => {});
    meta.thumb = fs.existsSync(thumb) ? '/data/media/' + path.basename(thumb) : meta.url;
  }

  // audio peaks (50 per second, 0..100)
  if (meta.hasAudio) {
    const r = await run('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-i', file, '-vn', '-ac', '1', '-ar', '2000', '-f', 's16le', 'pipe:1']);
    if (r.code === 0) {
      const buf = r.stdout; const samples = Math.floor(buf.length / 2); const per = 40; const peaks = [];
      for (let i = 0; i < samples; i += per) {
        let max = 0;
        for (let j = i; j < Math.min(i + per, samples); j++) { const s = Math.abs(buf.readInt16LE(j * 2)); if (s > max) max = s; }
        peaks.push(Math.round((max / 32768) * 100));
      }
      const pf = path.join(DIRS.media, id + '.peaks.json');
      await fsp.writeFile(pf, JSON.stringify(peaks));
      meta.peaks = '/data/media/' + path.basename(pf);
    }
  }
  await fsp.writeFile(path.join(DIRS.media, id + '.json'), JSON.stringify(meta, null, 1));
  return meta;
}

async function importMedia(req, res) {
  const name = decodeURIComponent(req.headers['x-filename'] || 'file');
  const ext = path.extname(name).toLowerCase().replace(/[^.a-z0-9]/g, '');
  const id = 'm' + crypto.randomBytes(6).toString('hex');
  const raw = path.join(DIRS.media, id + '.src' + ext);
  await pipeToFile(req, raw);
  try {
    const meta = await processMedia(id, raw, name, ext);
    send(res, 200, meta);
  } catch (e) {
    await fsp.unlink(raw).catch(() => {});
    send(res, 400, { error: e.message });
  }
}

// ---------------------------------------------------------------- fonts
const FONT_EXT = ['.ttf', '.otf', '.woff', '.woff2'];
const FONT_INDEX = path.join(DIRS.fonts, 'index.json');
const loadFontIndex = () => { try { return JSON.parse(fs.readFileSync(FONT_INDEX, 'utf8')); } catch { return []; } };
const saveFontIndex = (list) => fs.writeFileSync(FONT_INDEX, JSON.stringify(list, null, 1));

const WOFF2_TAGS = ['cmap', 'head', 'hhea', 'hmtx', 'maxp', 'name', 'OS/2', 'post', 'cvt ', 'fpgm', 'glyf', 'loca', 'prep',
  'CFF ', 'VORG', 'EBDT', 'EBLC', 'gasp', 'hdmx', 'kern', 'LTSH', 'PCLT', 'VDMX', 'vhea', 'vmtx', 'BASE', 'GDEF', 'GPOS',
  'GSUB', 'EBSC', 'JSTF', 'MATH', 'CBDT', 'CBLC', 'COLR', 'CPAL', 'SVG ', 'sbix', 'acnt', 'avar', 'bdat', 'bloc', 'bsln',
  'cvar', 'fdsc', 'feat', 'fmtx', 'fvar', 'gvar', 'hsty', 'just', 'lcar', 'mort', 'morx', 'opbd', 'prop', 'trak', 'Zapf',
  'Silf', 'Glat', 'Gloc', 'Feat', 'Sill'];
const WANT = ['name', 'OS/2', 'fvar'];

function sfntTables(buf) {
  const n = buf.readUInt16BE(4); const out = {};
  for (let i = 0; i < n; i++) {
    const o = 12 + i * 16; const tag = buf.toString('latin1', o, o + 4);
    if (WANT.includes(tag)) { const off = buf.readUInt32BE(o + 8), len = buf.readUInt32BE(o + 12); out[tag] = buf.subarray(off, off + len); }
  }
  return out;
}
function woff1Tables(buf) {
  const n = buf.readUInt16BE(12); const out = {};
  for (let i = 0; i < n; i++) {
    const o = 44 + i * 20; const tag = buf.toString('latin1', o, o + 4);
    if (!WANT.includes(tag)) continue;
    const off = buf.readUInt32BE(o + 4), comp = buf.readUInt32BE(o + 8), orig = buf.readUInt32BE(o + 12);
    const data = buf.subarray(off, off + comp);
    out[tag] = comp < orig ? zlib.inflateSync(data) : data;
  }
  return out;
}
function base128(buf, o) {
  let acc = 0;
  for (let i = 0; i < 5; i++) { const b = buf[o++]; acc = acc * 128 + (b & 0x7f); if (!(b & 0x80)) return [acc, o]; }
  throw new Error('bad UIntBase128');
}
function woff2Tables(buf) {
  if (buf.toString('latin1', 4, 8) === 'ttcf') throw new Error('font collections not supported');
  const n = buf.readUInt16BE(12); const totalCompressed = buf.readUInt32BE(20);
  let o = 48; const entries = [];
  for (let i = 0; i < n; i++) {
    const flags = buf[o++]; const idx = flags & 0x3f; let tag;
    if (idx === 63) { tag = buf.toString('latin1', o, o + 4); o += 4; } else tag = WOFF2_TAGS[idx];
    let len; [len, o] = base128(buf, o);
    const tv = (flags >> 6) & 3;
    const transformed = (tag === 'glyf' || tag === 'loca') ? tv === 0 : tv !== 0;
    if (transformed) [len, o] = base128(buf, o);
    entries.push({ tag, len });
  }
  const data = zlib.brotliDecompressSync(buf.subarray(o, o + totalCompressed));
  const out = {}; let off = 0;
  for (const e of entries) { if (WANT.includes(e.tag)) out[e.tag] = data.subarray(off, off + e.len); off += e.len; }
  return out;
}
function readNames(nb) {
  const count = nb.readUInt16BE(2), strOff = nb.readUInt16BE(4); const best = {};
  for (let i = 0; i < count; i++) {
    const r = 6 + i * 12;
    const pid = nb.readUInt16BE(r), eid = nb.readUInt16BE(r + 2), lid = nb.readUInt16BE(r + 4);
    const nid = nb.readUInt16BE(r + 6), len = nb.readUInt16BE(r + 8), off = nb.readUInt16BE(r + 10);
    if (![1, 2, 4, 16, 17].includes(nid)) continue;
    const raw = nb.subarray(strOff + off, strOff + off + len);
    let s, score;
    if (pid === 3 || pid === 0) {
      const b = Buffer.from(raw.subarray(0, raw.length - (raw.length % 2))); b.swap16(); s = b.toString('utf16le');
      score = pid === 3 && lid === 0x409 ? 3 : 2;
    } else if (pid === 1 && eid === 0) { s = raw.toString('latin1'); score = 1; } else continue;
    if (!best[nid] || best[nid].score < score) best[nid] = { s, score };
  }
  const out = {}; for (const k in best) out[k] = best[k].s.replace(/\0/g, '').trim(); return out;
}
function parseFontMeta(buf) {
  const sig = buf.toString('latin1', 0, 4);
  const tables = sig === 'wOFF' ? woff1Tables(buf) : sig === 'wOF2' ? woff2Tables(buf) : sfntTables(buf);
  const res = {};
  if (tables.name) { const n = readNames(tables.name); res.family = n[16] || n[1]; res.style = n[17] || n[2]; }
  const os2 = tables['OS/2'];
  if (os2 && os2.length >= 64) { res.weight = os2.readUInt16BE(4); res.italic = !!(os2.readUInt16BE(62) & 1); }
  const fv = tables.fvar;
  if (fv && fv.length >= 16) {
    const axesOff = fv.readUInt16BE(4), axisCount = fv.readUInt16BE(8), axisSize = fv.readUInt16BE(10);
    for (let i = 0; i < axisCount; i++) {
      const o = axesOff + i * axisSize;
      if (fv.toString('latin1', o, o + 4) === 'wght') res.weightRange = [fv.readInt32BE(o + 4) / 65536, fv.readInt32BE(o + 12) / 65536];
    }
  }
  if (/italic|oblique/i.test(res.style || '')) res.italic = true;
  return res;
}
const WEIGHT_WORDS = [['hairline', 100], ['thin', 100], ['extralight', 200], ['ultralight', 200], ['light', 300], ['regular', 400],
  ['book', 400], ['normal', 400], ['medium', 500], ['semibold', 600], ['demibold', 600], ['extrabold', 800], ['ultrabold', 800],
  ['bold', 700], ['black', 900], ['heavy', 900]];
function fontFromFilename(name) {
  const base = path.basename(name, path.extname(name)).replace(/\[.*?\]/g, '');
  const parts = base.split(/[-_ ]+/);
  let family = parts[0].replace(/([a-z])([A-Z])/g, '$1 $2');
  const rest = parts.slice(1).join('').toLowerCase();
  let weight = 400;
  for (const [w, n] of WEIGHT_WORDS) if (rest.includes(w)) { weight = n; break; }
  return { family: family || 'Custom Font', style: parts.slice(1).join(' ') || 'Regular', weight, italic: /italic|oblique/.test(rest) };
}
function unzip(buf) {
  let e = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65557); i--) if (buf.readUInt32LE(i) === 0x06054b50) { e = i; break; }
  if (e < 0) throw new Error('Not a valid .zip file');
  const count = buf.readUInt16LE(e + 10); let p = buf.readUInt32LE(e + 16); const files = [];
  for (let i = 0; i < count; i++) {
    if (buf.readUInt32LE(p) !== 0x02014b50) break;
    const method = buf.readUInt16LE(p + 10), comp = buf.readUInt32LE(p + 20);
    const nameLen = buf.readUInt16LE(p + 28), extraLen = buf.readUInt16LE(p + 30), commLen = buf.readUInt16LE(p + 32);
    const lho = buf.readUInt32LE(p + 42); const name = buf.toString('utf8', p + 46, p + 46 + nameLen);
    p += 46 + nameLen + extraLen + commLen;
    const start = lho + 30 + buf.readUInt16LE(lho + 26) + buf.readUInt16LE(lho + 28);
    const raw = buf.subarray(start, start + comp);
    files.push({ name, method, raw });
  }
  return files.map((f) => ({ name: f.name, data: () => (f.method === 0 ? f.raw : f.method === 8 ? zlib.inflateRawSync(f.raw) : null) }));
}
function addFont(index, name, buf) {
  const ext = path.extname(name).toLowerCase();
  if (!FONT_EXT.includes(ext)) return null;
  let meta = {};
  try { meta = parseFontMeta(buf); } catch (e) { console.warn('font parse failed', name, e.message); }
  const fb = fontFromFilename(name);
  const face = {
    family: (meta.family || fb.family).trim(), style: meta.style || fb.style, weight: meta.weight || fb.weight,
    italic: meta.italic ?? fb.italic, weightRange: meta.weightRange || null, source: path.basename(name),
  };
  const dupe = index.find((f) => f.family === face.family && f.weight === face.weight && f.italic === face.italic &&
    JSON.stringify(f.weightRange) === JSON.stringify(face.weightRange));
  if (dupe) return dupe;
  const id = 'f' + crypto.randomBytes(6).toString('hex');
  fs.writeFileSync(path.join(DIRS.fonts, id + ext), buf);
  Object.assign(face, { id, url: '/data/fonts/' + id + ext });
  index.push(face);
  return face;
}
async function uploadFont(req, res) {
  const name = decodeURIComponent(req.headers['x-filename'] || 'font.ttf');
  const buf = await readBody(req, 200 * 1024 * 1024);
  const index = loadFontIndex(); const added = [];
  if (path.extname(name).toLowerCase() === '.zip') {
    for (const f of unzip(buf)) {
      if (f.name.includes('__MACOSX') || f.name.endsWith('/')) continue;
      if (!FONT_EXT.includes(path.extname(f.name).toLowerCase())) continue;
      const data = f.data(); if (!data) continue;
      const face = addFont(index, f.name, data); if (face) added.push(face);
    }
    if (!added.length) return send(res, 400, { error: 'No .ttf, .otf, .woff or .woff2 files found in this zip.' });
  } else {
    const face = addFont(index, name, buf);
    if (!face) return send(res, 400, { error: 'Unsupported font file. Use .ttf, .otf, .woff, .woff2 or a .zip.' });
    added.push(face);
  }
  saveFontIndex(index);
  send(res, 200, { added });
}
function deleteFontFamily(res, family) {
  const index = loadFontIndex(); const keep = [];
  for (const f of index) {
    if (f.family === family) { const p = urlToDataPath(f.url); if (p) fs.rmSync(p, { force: true }); } else keep.push(f);
  }
  saveFontIndex(keep);
  send(res, 200, { ok: true });
}

// ---------------------------------------------------------------- projects
async function listProjects() {
  const files = (await fsp.readdir(DIRS.projects)).filter((f) => f.endsWith('.json'));
  const out = [];
  for (const f of files) {
    try {
      const p = JSON.parse(await fsp.readFile(path.join(DIRS.projects, f), 'utf8'));
      let duration = 0; for (const c of p.clips || []) duration = Math.max(duration, c.start + c.duration);
      const first = (p.clips || []).filter((c) => c.mediaId).sort((a, b) => a.start - b.start)[0];
      const media = first && (p.media || []).find((m) => m.id === first.mediaId);
      out.push({ id: p.id, name: p.name, modified: p.modified || 0, width: p.width, height: p.height, aspect: p.aspect,
        duration, thumb: media?.thumb || null, clips: (p.clips || []).length });
    } catch { /* skip broken file */ }
  }
  return out.sort((a, b) => b.modified - a.modified);
}

// ---------------------------------------------------------------- export
const exportJobs = new Map();
const knownOutputs = new Set();
const num = (n) => (Math.round(n * 100000) / 100000).toString();

function atempoChain(speed) {
  const f = []; let s = speed;
  while (s > 2) { f.push('atempo=2'); s /= 2; }
  while (s < 0.5) { f.push('atempo=0.5'); s /= 0.5; }
  if (Math.abs(s - 1) > 1e-4) f.push(`atempo=${num(s)}`);
  return f;
}

// Mixes every audible clip with FFmpeg. `base` is the input index of a silent track of the full duration.
function buildAudioGraph(project, base, firstInput) {
  const media = Object.fromEntries((project.media || []).map((m) => [m.id, m]));
  const tracks = Object.fromEntries((project.tracks || []).map((t) => [t.id, t]));
  const items = [];
  for (const c of project.clips || []) {
    const tr = tracks[c.trackId]; const m = media[c.mediaId];
    if (!tr || tr.muted || c.muted || !m || !(c.volume > 0)) continue;
    if (c.type === 'audio' || (c.type === 'video' && m.hasAudio)) {
      const file = urlToDataPath(m.url);
      if (file && fs.existsSync(file)) items.push({ c, file });
    }
  }
  const parts = []; const labels = [];
  items.forEach(({ c }, i) => {
    const speed = c.speed || 1;
    const f = [`atrim=start=${num(c.in || 0)}:duration=${num(c.duration * speed)}`, 'asetpts=PTS-STARTPTS',
      'aformat=sample_fmts=fltp:sample_rates=48000:channel_layouts=stereo', ...atempoChain(speed), `volume=${num(c.volume)}`];
    if (c.fadeIn > 0) f.push(`afade=t=in:st=0:d=${num(c.fadeIn)}`);
    if (c.fadeOut > 0) f.push(`afade=t=out:st=${num(Math.max(0, c.duration - c.fadeOut))}:d=${num(c.fadeOut)}`);
    f.push(`adelay=delays=${Math.round(c.start * 1000)}:all=1`);
    parts.push(`[${firstInput + i}:a]${f.join(',')}[a${i}]`);
    labels.push(`[a${i}]`);
  });
  const master = num(project.masterVolume ?? 1);
  parts.push(`[${base}:a]${labels.join('')}amix=inputs=${labels.length + 1}:duration=first:dropout_transition=0:normalize=0,volume=${master}[aout]`);
  return { inputs: items.map((x) => x.file), filter: parts.join(';') };
}

async function uniquePath(dir, base, ext) {
  await fsp.mkdir(dir, { recursive: true });
  let p = path.join(dir, base + ext); let i = 1;
  while (fs.existsSync(p)) p = path.join(dir, `${base} (${i++})${ext}`);
  return p;
}

const QUALITY = { standard: ['veryfast', '23'], high: ['medium', '19'], best: ['slow', '16'] };

async function exportStart(req, res) {
  const b = await readJson(req);
  const { project, width, height, fps, duration } = b;
  if (!project || !Number.isInteger(width) || !Number.isInteger(height) || !(width > 0) || !(height > 0) || width > 7680 || height > 7680 || !(fps > 0) || !(duration > 0)) return send(res, 400, { error: 'Bad export settings' });
  const outPath = await uniquePath(b.outDir || DEFAULT_EXPORT_DIR, safeName(b.name), '.mp4');
  const graph = buildAudioGraph(project, 1, 2);
  const [preset, crf] = QUALITY[b.quality] || QUALITY.high;
  const args = ['-hide_banner', '-loglevel', 'error', '-y',
    '-f', 'rawvideo', '-pix_fmt', 'rgba', '-s', `${width}x${height}`, '-framerate', String(fps), '-i', 'pipe:0',
    '-f', 'lavfi', '-t', num(duration), '-i', 'anullsrc=r=48000:cl=stereo',
    ...graph.inputs.flatMap((f) => ['-i', f]),
    '-filter_complex', graph.filter, '-map', '0:v', '-map', '[aout]',
    '-c:v', 'libx264', '-preset', preset, '-crf', crf, '-pix_fmt', 'yuv420p', '-r', String(fps),
    '-c:a', 'aac', '-b:a', '192k', '-t', num(duration), '-movflags', '+faststart', outPath];
  const proc = spawn('ffmpeg', args, { windowsHide: true, stdio: ['pipe', 'ignore', 'pipe'] });
  const id = 'x' + crypto.randomBytes(6).toString('hex');
  const job = { id, proc, outPath, stderr: '', exited: false, code: null, frameBytes: width * height * 4 };
  proc.stderr.on('data', (d) => { job.stderr = (job.stderr + d.toString()).slice(-4000); });
  proc.stdin.on('error', () => {});
  job.exitPromise = new Promise((resolve) => proc.on('close', (code) => { job.exited = true; job.code = code; resolve(code); }));
  proc.on('error', (e) => { job.stderr += e.message; });
  exportJobs.set(id, job);
  send(res, 200, { id, outPath });
}

async function exportFrame(req, res, job) {
  const buf = await readBody(req, 256 * 1024 * 1024);
  if (buf.length !== job.frameBytes) return send(res, 400, { error: 'Frame has the wrong size' });
  if (job.exited) return send(res, 500, { error: 'Encoder stopped: ' + job.stderr.trim().split('\n').slice(-2).join(' ') });
  const ok = job.proc.stdin.write(buf);
  if (!ok) await Promise.race([new Promise((r) => job.proc.stdin.once('drain', r)), job.exitPromise]);
  send(res, 200, { ok: true });
}

async function exportFinish(res, job) {
  job.proc.stdin.end();
  const code = await job.exitPromise;
  exportJobs.delete(job.id);
  if (code !== 0) return send(res, 500, { error: 'Encoding failed: ' + job.stderr.trim().split('\n').slice(-3).join(' ') });
  knownOutputs.add(job.outPath);
  const st = await fsp.stat(job.outPath);
  send(res, 200, { path: job.outPath, size: st.size });
}

async function exportCancel(res, job) {
  try { job.proc.kill(); } catch {}
  await job.exitPromise;
  await fsp.unlink(job.outPath).catch(() => {});
  exportJobs.delete(job.id);
  send(res, 200, { ok: true });
}

async function exportAudio(req, res) {
  const b = await readJson(req);
  const { project, duration } = b;
  if (!project || !(duration > 0)) return send(res, 400, { error: 'Nothing to export' });
  const outPath = await uniquePath(b.outDir || DEFAULT_EXPORT_DIR, safeName(b.name), '.mp3');
  const graph = buildAudioGraph(project, 0, 1);
  const r = await run('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-t', num(duration), '-i', 'anullsrc=r=48000:cl=stereo',
    ...graph.inputs.flatMap((f) => ['-i', f]), '-filter_complex', graph.filter, '-map', '[aout]',
    '-c:a', 'libmp3lame', '-b:a', '320k', '-t', num(duration), outPath]);
  if (r.code !== 0) return send(res, 500, { error: 'Audio export failed: ' + r.stderr.trim().split('\n').slice(-2).join(' ') });
  knownOutputs.add(outPath);
  const st = await fsp.stat(outPath);
  send(res, 200, { path: outPath, size: st.size });
}

function openWith(kind, file) {
  if (process.platform === 'win32') {
    if (kind === 'reveal') spawn('explorer.exe', [`/select,"${file}"`], { windowsVerbatimArguments: true, detached: true, stdio: 'ignore' });
    else spawn('cmd.exe', ['/c', 'start', '""', `"${file}"`], { windowsVerbatimArguments: true, detached: true, stdio: 'ignore' });
  } else {
    const cmd = process.platform === 'darwin' ? 'open' : 'xdg-open';
    spawn(cmd, kind === 'reveal' && process.platform === 'darwin' ? ['-R', file] : [kind === 'reveal' ? path.dirname(file) : file], { detached: true, stdio: 'ignore' });
  }
}


// ---------------------------------------------------------------- auto-captions (FFmpeg's built-in whisper.cpp)
const MODELS_DIR = path.join(ROOT, 'models');
const TMP_DIR = path.join(DATA, 'tmp');
fs.mkdirSync(TMP_DIR, { recursive: true });

function findModels() {
  const files = fs.existsSync(MODELS_DIR) ? fs.readdirSync(MODELS_DIR) : [];
  let model = null;
  for (const size of ['large', 'medium', 'small', 'base', 'tiny']) {
    model = files.find((f) => f.startsWith('ggml-' + size) && f.endsWith('.bin'));
    if (model) break;
  }
  const vad = files.find((f) => f.includes('silero') && f.endsWith('.bin')) || null;
  return { model, vad };
}

function parseSrt(text) {
  const toSec = (s) => { const m = /(\d+):(\d+):(\d+)[,.](\d+)/.exec(s); return m ? +m[1] * 3600 + +m[2] * 60 + +m[3] + +m[4] / 1000 : 0; };
  const out = [];
  for (const block of text.replace(/\r/g, '').split(/\n\s*\n/)) {
    const lines = block.trim().split('\n');
    const i = lines.findIndex((l) => l.includes('-->'));
    if (i < 0) continue;
    const [a, b] = lines[i].split('-->');
    const t = lines.slice(i + 1).join(' ').replace(/\s+/g, ' ').trim();
    if (t && !/^\[.*\]$|^\(.*\)$/.test(t)) out.push({ start: toSec(a), end: toSec(b), text: t });
  }
  return out;
}

async function makeCaptions(req, res) {
  const b = await readJson(req);
  const { project, duration } = b;
  const { model, vad } = findModels();
  if (!model) return send(res, 400, { error: 'No speech model found in the Cutline\\models folder.' });
  if (!project || !(duration > 0)) return send(res, 400, { error: 'Nothing to transcribe' });
  const language = /^[a-z]{2,3}$/.test(b.language || '') ? b.language : 'auto';
  const graph = buildAudioGraph(project, 0, 1);
  if (!graph.inputs.length) return send(res, 400, { error: 'There is no audible audio to transcribe. Check that clips are not muted.' });
  const id = crypto.randomBytes(6).toString('hex');
  // Relative paths (run from the Cutline folder) avoid escaping Windows drive colons inside the filter graph.
  const dest = `data/tmp/${id}.srt`;
  const opts = (gpu) => [`model=models/${model}`, `language=${language}`, `translate=${b.translate ? 1 : 0}`, 'queue=20',
    `use_gpu=${gpu ? 1 : 0}`, 'format=srt', `destination=${dest}`, ...(vad ? [`vad_model=models/${vad}`] : [])].join(':');
  const args = (gpu) => ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-t', num(duration), '-i', 'anullsrc=r=48000:cl=stereo',
    ...graph.inputs.flatMap((f) => ['-i', f]),
    '-filter_complex', `${graph.filter};[aout]aresample=16000,aformat=channel_layouts=mono,whisper=${opts(gpu)}[wout]`,
    '-map', '[wout]', '-f', 'null', '-'];
  const t0 = Date.now();
  let r = await run('ffmpeg', args(true), { cwd: ROOT });
  if (r.code !== 0) r = await run('ffmpeg', args(false), { cwd: ROOT });
  const file = path.join(ROOT, dest);
  if (r.code !== 0 || !fs.existsSync(file)) {
    await fsp.unlink(file).catch(() => {});
    return send(res, 500, { error: 'Transcription failed: ' + r.stderr.trim().split('\n').slice(-2).join(' ') });
  }
  const segments = parseSrt(await fsp.readFile(file, 'utf8'));
  await fsp.unlink(file).catch(() => {});
  send(res, 200, { segments, model, seconds: (Date.now() - t0) / 1000 });
}

// ---------------------------------------------------------------- router
async function handle(req, res) {
  const url = new URL(req.url, `http://${HOST}`);
  const p = decodeURIComponent(url.pathname);
  const m = req.method;

  // Only accept requests addressed to this machine, from this app's own pages.
  const host = (req.headers.host || '').split(':')[0];
  if (!['127.0.0.1', 'localhost'].includes(host)) return send(res, 403, { error: 'Forbidden host' });
  if (m !== 'GET' && m !== 'HEAD' && req.headers.origin) {
    const o = new URL(req.headers.origin);
    if (!['127.0.0.1', 'localhost'].includes(o.hostname)) return send(res, 403, { error: 'Forbidden origin' });
  }

  if (p.startsWith('/api/')) {
    if (p === '/api/config' && m === 'GET') return send(res, 200, { exportDir: DEFAULT_EXPORT_DIR });
    if (p === '/api/projects' && m === 'GET') return send(res, 200, await listProjects());
    let mm = /^\/api\/projects\/([^/]+)$/.exec(p);
    if (mm) {
      const id = mm[1]; if (!validId(id)) return send(res, 400, { error: 'Bad id' });
      const file = path.join(DIRS.projects, id + '.json');
      if (m === 'GET') { try { return send(res, 200, JSON.parse(await fsp.readFile(file, 'utf8'))); } catch { return send(res, 404, { error: 'Project not found' }); } }
      if (m === 'PUT') {
        const body = await readJson(req); body.id = id;
        const tmp = file + '.tmp'; await fsp.writeFile(tmp, JSON.stringify(body)); await fsp.rename(tmp, file);
        return send(res, 200, { ok: true });
      }
      if (m === 'DELETE') { await fsp.unlink(file).catch(() => {}); return send(res, 200, { ok: true }); }
    }
    if (p === '/api/media' && m === 'POST') return importMedia(req, res);
    if (p === '/api/fonts' && m === 'GET') return send(res, 200, loadFontIndex());
    if (p === '/api/fonts' && m === 'POST') return uploadFont(req, res);
    mm = /^\/api\/fonts\/(.+)$/.exec(p);
    if (mm && m === 'DELETE') return deleteFontFamily(res, mm[1]);
    if (p === '/api/export/start' && m === 'POST') return exportStart(req, res);
    if (p === '/api/export-audio' && m === 'POST') return exportAudio(req, res);
    if (p === '/api/captions/status' && m === 'GET') return send(res, 200, findModels());
    if (p === '/api/captions' && m === 'POST') return makeCaptions(req, res);
    mm = /^\/api\/export\/([^/]+)\/(frame|finish|cancel)$/.exec(p);
    if (mm && m === 'POST') {
      const job = exportJobs.get(mm[1]); if (!job) return send(res, 404, { error: 'Export not found' });
      if (mm[2] === 'frame') return exportFrame(req, res, job);
      if (mm[2] === 'finish') return exportFinish(res, job);
      return exportCancel(res, job);
    }
    if ((p === '/api/reveal' || p === '/api/open') && m === 'POST') {
      const { path: file } = await readJson(req);
      if (!knownOutputs.has(file)) return send(res, 403, { error: 'Unknown file' });
      openWith(p === '/api/reveal' ? 'reveal' : 'open', file);
      return send(res, 200, { ok: true });
    }
    return send(res, 404, { error: 'Unknown API route' });
  }

  if (m !== 'GET' && m !== 'HEAD') return send(res, 405, { error: 'Method not allowed' });
  if (p.startsWith('/data/')) {
    const file = urlToDataPath(p); if (!file) return send(res, 404, { error: 'Not found' });
    return sendFile(req, res, file);
  }
  const file = insideDir(PUBLIC, p === '/' ? 'index.html' : p);
  if (!file) return send(res, 404, { error: 'Not found' });
  return sendFile(req, res, file);
}

const server = http.createServer((req, res) => {
  handle(req, res).catch((e) => {
    console.error(e);
    if (!res.headersSent) send(res, 500, { error: e.message }); else res.end();
  });
});
server.requestTimeout = 0;

// If Cutline is already running (for example the shortcut was clicked twice), just open it again.
function alreadyRunning(port) {
  return new Promise((resolve) => {
    const req = http.get({ host: HOST, port, path: '/api/config', timeout: 1500 }, (res) => {
      let body = ''; res.on('data', (d) => { body += d; });
      res.on('end', () => { try { resolve(!!JSON.parse(body).exportDir); } catch { resolve(false); } });
    });
    req.on('error', () => resolve(false));
    req.on('timeout', () => { req.destroy(); resolve(false); });
  });
}

function listen(attempt = 0) {
  server.once('error', async (e) => {
    if (e.code !== 'EADDRINUSE') throw e;
    if (await alreadyRunning(PORT)) {
      const url = `http://127.0.0.1:${PORT}/`;
      console.log(`Cutline is already running at ${url}`);
      if (argv.includes('--open')) openUrl(url);
      setTimeout(() => process.exit(0), 500);
      return;
    }
    if (attempt < 20) { PORT++; listen(attempt + 1); } else throw e;
  });
  server.listen(PORT, HOST, () => {
    const url = `http://127.0.0.1:${PORT}/`;
    console.log(`\n  Cutline is running at ${url}\n  Keep this window open while editing. Press Ctrl+C to stop.\n`);
    if (argv.includes('--open')) openUrl(url);
  });
}
function openUrl(url) {
  if (process.platform === 'win32') spawn('cmd.exe', ['/c', 'start', '""', url], { windowsVerbatimArguments: true, detached: true, stdio: 'ignore' });
  else spawn(process.platform === 'darwin' ? 'open' : 'xdg-open', [url], { detached: true, stdio: 'ignore' });
}
listen();
