// Live preview: keeps one <video>/<audio> element per clip in sync with the playhead,
// routes audio through Web Audio for volume/fades, and draws frames with the Renderer.
import { $, clamp } from './util.js';
import { store, on, emit, getMedia, getTrack, projectDuration, select, commit, live, getClip } from './state.js';
import { Renderer, videoClipsNeeded, srcTimeOf } from './engine.js';

const renderer = new Renderer();
const sources = new Map(); // clipId -> { el, gain, url, kind }
const images = new Map(); // url -> HTMLImageElement
let actx = null, masterGain = null;
let canvas, ctx, wrap, pool;
let dirty = true;
let playBase = 0, clockBase = 0;
let interaction = null;
let guides = null;

export const requestRender = () => { dirty = true; };

export function getImage(url) {
  let img = images.get(url);
  if (!img) {
    img = new Image(); img.decoding = 'async';
    img.onload = requestRender; img.src = url;
    images.set(url, img);
  }
  return img;
}

function initAudio() {
  if (actx) return;
  try {
    actx = new AudioContext();
    masterGain = actx.createGain(); masterGain.connect(actx.destination);
    for (const s of sources.values()) connect(s);
  } catch (e) { console.warn('Web Audio unavailable', e); }
}
function connect(s) {
  if (!actx || s.gain) return;
  try {
    const node = actx.createMediaElementSource(s.el);
    s.gain = actx.createGain(); s.gain.gain.value = 0;
    node.connect(s.gain); s.gain.connect(masterGain);
  } catch (e) { console.warn(e); }
}

function ensureSource(c) {
  const m = getMedia(c.mediaId); if (!m) return null;
  let s = sources.get(c.id);
  if (s && s.url !== m.url) { destroy(c.id); s = null; }
  if (!s) {
    const el = document.createElement(c.type === 'audio' ? 'audio' : 'video');
    el.preload = 'auto'; el.playsInline = true; el.src = m.url;
    el.addEventListener('seeked', requestRender);
    el.addEventListener('loadeddata', requestRender);
    pool.append(el);
    s = { el, gain: null, url: m.url, kind: c.type };
    sources.set(c.id, s);
    connect(s);
  }
  return s;
}
function destroy(id) {
  const s = sources.get(id); if (!s) return;
  s.el.pause(); s.el.removeAttribute('src'); s.el.load(); s.el.remove();
  try { s.gain && s.gain.disconnect(); } catch { /* ignore */ }
  sources.delete(id);
}

export function clipGain(c, t, p = store.project) {
  const tr = getTrack(c.trackId);
  if (!tr || tr.muted || c.muted) return 0;
  const m = getMedia(c.mediaId); if (!m || !m.hasAudio) return 0;
  if (t < c.start || t >= c.start + c.duration) return 0;
  let v = c.volume;
  const lt = t - c.start;
  if (c.fadeIn > 0 && lt < c.fadeIn) v *= lt / c.fadeIn;
  if (c.fadeOut > 0 && c.duration - lt < c.fadeOut) v *= (c.duration - lt) / c.fadeOut;
  return v * (p.masterVolume ?? 1);
}

function setGain(s, v) {
  if (s.gain) { s.gain.gain.value = v; s.el.muted = false; s.el.volume = 1; }
  else { s.el.volume = clamp(v, 0, 1); s.el.muted = v <= 0; }
}

// Returns the visual element for a clip if a frame is ready.
function getVisual(c) {
  if (c.type === 'image') {
    const m = getMedia(c.mediaId); if (!m) return null;
    const img = getImage(m.url);
    return img.complete && img.naturalWidth ? img : null;
  }
  if (c.type === 'video') {
    const s = sources.get(c.id);
    return s && s.el.readyState >= 2 ? s.el : null;
  }
  return null;
}

function sync() {
  const p = store.project; const t = store.time; const playing = store.playing;
  const needed = new Map();
  for (const c of videoClipsNeeded(p, t)) needed.set(c.id, c);
  for (const c of p.clips) {
    if ((c.type === 'audio' || c.type === 'video') && t >= c.start && t < c.start + c.duration) needed.set(c.id, c);
  }
  for (const c of needed.values()) {
    const s = ensureSource(c); if (!s) continue;
    const el = s.el; const m = getMedia(c.mediaId);
    const target = srcTimeOf(c, t, m);
    setGain(s, playing ? clipGain(c, t, p) : 0);
    if (playing) {
      if (Math.abs(el.playbackRate - c.speed) > 1e-3) el.playbackRate = c.speed;
      const beyond = m && target >= m.duration - 0.01;
      if (el.paused && !beyond) {
        if (Math.abs(el.currentTime - target) > 0.05) el.currentTime = target;
        el.play().catch(() => {});
      } else if (Math.abs(el.currentTime - target) > 0.3 && !el.seeking) el.currentTime = target;
    } else {
      if (!el.paused) el.pause();
      if (Math.abs(el.currentTime - target) > 0.015 && !el.seeking) el.currentTime = target;
    }
  }
  for (const [id, s] of sources) {
    if (needed.has(id)) continue;
    if (!s.el.paused) s.el.pause();
    setGain(s, 0);
    const c = getClip(id);
    if (!c) { destroy(id); continue; }
    // Pre-roll clips that are about to start so playback doesn't stutter.
    if (playing && c.start > t && c.start - t < 1.5 && !s.el.seeking && Math.abs(s.el.currentTime - c.in) > 0.05) s.el.currentTime = c.in;
  }
  if (playing) {
    for (const c of p.clips) {
      if ((c.type === 'video' || c.type === 'audio') && c.start > t && c.start - t < 1.5 && !sources.has(c.id)) {
        const s = ensureSource(c); if (s) s.el.currentTime = c.in;
      }
    }
  }
}

export function play() {
  if (!store.project) return;
  initAudio();
  actx && actx.resume();
  const d = projectDuration();
  if (d <= 0) return;
  if (store.time >= d - 0.01) store.time = 0;
  store.playing = true;
  playBase = store.time; clockBase = performance.now();
  emit('playstate');
}
export function pause() {
  if (!store.playing) return;
  store.playing = false;
  for (const s of sources.values()) { s.el.pause(); setGain(s, 0); }
  requestRender();
  emit('playstate');
}
export const togglePlay = () => (store.playing ? pause() : play());

export function seek(t) {
  t = Math.max(0, t);
  store.time = t;
  if (store.playing) { playBase = t; clockBase = performance.now(); }
  requestRender();
  emit('time');
}
export function step(frames) {
  const fps = store.project?.fps || 30;
  pause();
  seek(Math.round(store.time * fps + frames) / fps);
}

function tick(now) {
  requestAnimationFrame(tick);
  const p = store.project; if (!p || !canvas) return;
  if (store.playing) {
    const d = projectDuration();
    store.time = playBase + (now - clockBase) / 1000;
    if (store.time >= d) { store.time = d; pause(); }
    emit('time');
  }
  sync();
  if (store.playing || dirty) { dirty = false; draw(); }
}

function draw() {
  const p = store.project;
  const k = canvas.width / p.width;
  ctx.setTransform(k, 0, 0, k, 0, 0);
  renderer.render(ctx, p, store.time, getVisual);
  drawOverlay(k);
}

// ---------------------------------------------------------------- selection overlay & direct manipulation
function drawOverlay(k) {
  const id = store.selected; const b = id && renderer.boxes.get(id);
  const p = store.project;
  ctx.save();
  ctx.setTransform(k, 0, 0, k, 0, 0);
  if (guides) {
    ctx.strokeStyle = 'rgba(255,80,160,0.9)'; ctx.lineWidth = 1.5 / k;
    if (guides.v) { ctx.beginPath(); ctx.moveTo(p.width / 2, 0); ctx.lineTo(p.width / 2, p.height); ctx.stroke(); }
    if (guides.h) { ctx.beginPath(); ctx.moveTo(0, p.height / 2); ctx.lineTo(p.width, p.height / 2); ctx.stroke(); }
  }
  if (b && !store.playing) {
    ctx.translate(b.cx, b.cy); ctx.rotate(b.rot);
    ctx.strokeStyle = '#ffffff'; ctx.lineWidth = 2 / k;
    ctx.shadowColor = 'rgba(0,0,0,0.6)'; ctx.shadowBlur = 4 / k;
    ctx.strokeRect(-b.w / 2, -b.h / 2, b.w, b.h);
    ctx.shadowBlur = 0;
    const r = 6 / k;
    ctx.fillStyle = '#ffffff'; ctx.strokeStyle = '#2dd4bf';
    for (const [x, y] of corners(b)) { ctx.beginPath(); ctx.arc(x, y, r, 0, Math.PI * 2); ctx.fill(); ctx.stroke(); }
    const ry = -b.h / 2 - 28 / k;
    ctx.strokeStyle = '#ffffff'; ctx.beginPath(); ctx.moveTo(0, -b.h / 2); ctx.lineTo(0, ry); ctx.stroke();
    ctx.fillStyle = '#2dd4bf'; ctx.beginPath(); ctx.arc(0, ry, r, 0, Math.PI * 2); ctx.fill();
  }
  ctx.restore();
}
const corners = (b) => [[-b.w / 2, -b.h / 2], [b.w / 2, -b.h / 2], [b.w / 2, b.h / 2], [-b.w / 2, b.h / 2]];

function toLocal(b, x, y) {
  const dx = x - b.cx, dy = y - b.cy; const c = Math.cos(-b.rot), s = Math.sin(-b.rot);
  return [dx * c - dy * s, dx * s + dy * c];
}
function eventPoint(e) {
  const r = canvas.getBoundingClientRect(); const p = store.project;
  return [((e.clientX - r.left) / r.width) * p.width, ((e.clientY - r.top) / r.height) * p.height];
}

function onPointerDown(e) {
  if (e.button !== 0 || !store.project) return;
  const [x, y] = eventPoint(e);
  const k = canvas.width / store.project.width;
  const tol = 12 / k / (canvas.getBoundingClientRect().width / canvas.width);
  const selId = store.selected; const sb = selId && renderer.boxes.get(selId);
  let mode = null, id = null;
  if (sb) {
    const [lx, ly] = toLocal(sb, x, y);
    if (Math.hypot(lx, ly - (-sb.h / 2 - 28 / k)) < tol * 1.4) mode = 'rotate';
    else if (corners(sb).some(([cx, cy]) => Math.hypot(lx - cx, ly - cy) < tol * 1.4)) mode = 'scale';
    if (mode) id = selId;
  }
  if (!mode) {
    const ops = renderer.ops || [];
    for (let i = ops.length - 1; i >= 0; i--) {
      const c = ops[i].clip; const b = renderer.boxes.get(c.id); if (!b) continue;
      const [lx, ly] = toLocal(b, x, y);
      if (Math.abs(lx) <= b.w / 2 && Math.abs(ly) <= b.h / 2) { id = c.id; mode = 'move'; break; }
    }
  }
  if (!id) { select(null); requestRender(); return; }
  if (store.playing) pause();
  select(id);
  const c = getClip(id); const b = renderer.boxes.get(id);
  interaction = { mode, id, x0: x, y0: y, cx0: c.x, cy0: c.y, s0: c.scale, r0: c.rotation, b, moved: false,
    d0: Math.hypot(x - b.cx, y - b.cy), a0: Math.atan2(y - b.cy, x - b.cx) };
  canvas.setPointerCapture(e.pointerId);
  requestRender();
}
function onPointerMove(e) {
  if (!interaction) return;
  const [x, y] = eventPoint(e); const it = interaction; const c = getClip(it.id); if (!c) return;
  const p = store.project;
  it.moved = true;
  if (it.mode === 'move') {
    let nx = it.cx0 + (x - it.x0), ny = it.cy0 + (y - it.y0);
    const snapT = 12 * (p.width / canvas.getBoundingClientRect().width);
    guides = { v: Math.abs(nx) < snapT, h: Math.abs(ny) < snapT };
    if (guides.v) nx = 0; if (guides.h) ny = 0;
    c.x = Math.round(nx); c.y = Math.round(ny);
  } else if (it.mode === 'scale') {
    const d = Math.hypot(x - it.b.cx, y - it.b.cy);
    c.scale = clamp(it.s0 * (d / Math.max(1, it.d0)), 0.05, 20);
  } else if (it.mode === 'rotate') {
    let a = it.r0 + ((Math.atan2(y - it.b.cy, x - it.b.cx) - it.a0) * 180) / Math.PI;
    a = ((a + 540) % 360) - 180;
    for (const s of [-180, -90, 0, 90, 180]) if (Math.abs(a - s) < 4) a = s;
    c.rotation = Math.round(a * 10) / 10;
  }
  requestRender();
  live('preview');
}
function onPointerUp() {
  if (!interaction) return;
  const moved = interaction.moved; interaction = null; guides = null;
  if (moved) commit('preview');
  requestRender();
}

// ---------------------------------------------------------------- sizing
function fit() {
  const p = store.project; if (!p) return;
  const stage = $('#preview-stage');
  const aw = stage.clientWidth - 24, ah = stage.clientHeight - 24;
  if (aw <= 0 || ah <= 0) return;
  const s = Math.min(aw / p.width, ah / p.height);
  const cw = Math.max(1, Math.floor(p.width * s)), ch = Math.max(1, Math.floor(p.height * s));
  wrap.style.width = cw + 'px'; wrap.style.height = ch + 'px';
  const dpr = window.devicePixelRatio || 1;
  const bw = Math.min(p.width, Math.round(cw * dpr)), bh = Math.round((bw * p.height) / p.width);
  if (canvas.width !== bw || canvas.height !== bh) { canvas.width = bw; canvas.height = bh; }
  requestRender();
}

export function initPlayer() {
  canvas = $('#preview'); ctx = canvas.getContext('2d'); wrap = $('#preview-wrap'); pool = $('#media-pool');
  new ResizeObserver(fit).observe($('#preview-stage'));
  on('load', () => { for (const id of [...sources.keys()]) destroy(id); fit(); });
  on('project', (e) => { if (e?.source === 'aspect' || e?.source === 'history' || e?.source === 'load') fit(); requestRender(); });
  on('selection', requestRender);
  canvas.addEventListener('pointerdown', onPointerDown);
  canvas.addEventListener('pointermove', onPointerMove);
  canvas.addEventListener('pointerup', onPointerUp);
  canvas.addEventListener('pointercancel', onPointerUp);
  document.fonts && document.fonts.addEventListener('loadingdone', requestRender);
  requestAnimationFrame(tick);
}
export { renderer };
