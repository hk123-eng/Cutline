'use strict';
// Runs a copy of the app in a temporary folder, so your own projects and media are never touched.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { spawn, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const http = require('node:http');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
let dir; let server; let port; let base;

const freePort = () => new Promise((resolve) => {
  const s = net.createServer().listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); });
});
// Raw request: fetch() would tidy up "..", Host and Origin.
const raw = (method, reqPath, headers = {}) => new Promise((resolve, reject) => {
  const r = http.request({ host: '127.0.0.1', port, method, path: reqPath, headers }, (res) => { res.resume(); res.on('end', () => resolve(res.statusCode)); });
  r.on('error', reject); r.end();
});
const probe = (file) => JSON.parse(spawnSync('ffprobe', ['-v', 'error', '-print_format', 'json', '-show_format', '-show_streams', file]).stdout);
const postJson = (url, body) => fetch(base + url, { method: 'POST', body: JSON.stringify(body) });

before(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cutline-test-'));
  fs.copyFileSync(path.join(ROOT, 'server.js'), path.join(dir, 'server.js'));
  fs.cpSync(path.join(ROOT, 'public'), path.join(dir, 'public'), { recursive: true });
  port = await freePort(); base = `http://127.0.0.1:${port}`;
  server = spawn(process.execPath, ['server.js', '--port', String(port)], { cwd: dir, stdio: 'ignore' });
  for (let i = 0; i < 50; i++) {
    try { if ((await fetch(base + '/api/config')).ok) return; } catch { /* not up yet */ }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error('Server did not start');
});
after(async () => {
  const closed = new Promise((r) => server.once('close', r)); server.kill(); await closed;
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});

test('serves the editor page', async () => {
  const r = await fetch(base + '/');
  assert.equal(r.status, 200);
  assert.match(await r.text(), /<title>Cutline<\/title>/);
});

test('projects can be saved, listed, opened and deleted', async () => {
  const project = { id: 'p1', name: 'Test', clips: [], tracks: [], media: [], modified: 1 };
  assert.equal((await fetch(base + '/api/projects/p1', { method: 'PUT', body: JSON.stringify(project) })).status, 200);
  assert.deepEqual((await (await fetch(base + '/api/projects')).json()).map((p) => p.name), ['Test']);
  assert.equal((await (await fetch(base + '/api/projects/p1')).json()).name, 'Test');
  await fetch(base + '/api/projects/p1', { method: 'DELETE' });
  assert.equal((await fetch(base + '/api/projects/p1')).status, 404);
});

test('only this computer and this app can use the server', async () => {
  assert.equal(await raw('GET', '/', { Host: 'example.com' }), 403);
  assert.equal(await raw('POST', '/api/media', { Origin: 'https://example.com' }), 403);
  for (const p of ['/../server.js', '/..%2fserver.js', '/data/..%2fserver.js']) assert.equal(await raw('GET', p), 404, p);
  assert.equal((await postJson('/api/open', { path: path.join(dir, 'server.js') })).status, 403);
});

test('imports a video, then exports video and audio', async () => {
  const clip = path.join(dir, 'clip.mp4');
  const made = spawnSync('ffmpeg', ['-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc=s=320x180:r=24:d=1', '-f', 'lavfi', '-i', 'sine=d=1',
    '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', clip]);
  assert.equal(made.status, 0, String(made.stderr));
  const media = await (await fetch(base + '/api/media', { method: 'POST', headers: { 'x-filename': 'clip.mp4' }, body: fs.readFileSync(clip) })).json();
  assert.equal(media.type, 'video'); assert.equal(media.width, 320); assert.equal(media.hasAudio, true);
  assert.equal((await fetch(base + media.thumb)).status, 200);

  const project = { tracks: [{ id: 't1' }], media: [media], clips: [{ type: 'video', trackId: 't1', mediaId: media.id, start: 0, duration: 1, volume: 1, speed: 1 }] };
  const audio = await (await postJson('/api/export-audio', { project, duration: 1, name: 'sound' })).json();
  assert.equal(probe(audio.path).streams[0].codec_name, 'mp3');

  const [width, height, fps] = [64, 36, 10];
  const { id } = await (await postJson('/api/export/start', { project, width, height, fps, duration: 1, quality: 'standard', name: 'film' })).json();
  for (let i = 0; i < fps; i++) assert.equal((await fetch(`${base}/api/export/${id}/frame`, { method: 'POST', body: Buffer.alloc(width * height * 4, i * 20) })).status, 200);
  const film = await (await fetch(`${base}/api/export/${id}/finish`, { method: 'POST' })).json();
  const v = probe(film.path).streams.find((s) => s.codec_type === 'video');
  assert.equal(v.codec_name, 'h264'); assert.equal(v.width, width); assert.equal(Number(v.nb_frames), fps);
});

test('files that are not media are refused', async () => {
  const r = await fetch(base + '/api/media', { method: 'POST', headers: { 'x-filename': 'notes.mp4' }, body: 'not a video' });
  assert.equal(r.status, 400);
});
