// Multi-track timeline: ruler, playhead, clip drag/trim with snapping, zoom, drops from the side panels.
import { $, h, icon, iconBtn, clamp, fmtTime, fmtDur, toast } from './util.js';
import {
  store, on, emit, P, getClip, getTrack, getMedia, clipEnd, kindOf, projectDuration, mainTrack, trackClips,
  maxSourceDuration, hasSource, isFree, placeClip, cleanupTracks, commit, live, MIN_DUR, addMediaToTimeline, addText,
  select, splitAtPlayhead, deleteClip, duplicateClip, separateAudio, undo, redo, canUndo, canRedo, visualTracks, audioTracks,
} from './state.js';
import { seek, pause } from './player.js';

const HEAD_W = 136;
const ROW_H = { main: 66, visual: 48, audio: 48 };
const MIN_PPS = 4, MAX_PPS = 600;

let scrollEl, contentEl, rowsEl, rulerCanvas, playheadEl, snapEl, dropEl, zoomInput, durLabel;
const stripCache = new Map();
const peaksCache = new Map();
let renderQueued = false;

export function scheduleRender() {
  if (renderQueued) return;
  renderQueued = true;
  requestAnimationFrame(() => { renderQueued = false; render(); });
}

// ---------------------------------------------------------------- caches
function getStrip(m) {
  const url = m.strip || m.thumb; if (!url) return null;
  let e = stripCache.get(url);
  if (!e) {
    const img = new Image(); e = { img, ok: false };
    img.onload = () => { e.ok = true; scheduleRender(); };
    img.src = url; stripCache.set(url, e);
  }
  return e.ok ? e.img : null;
}
function getPeaks(m) {
  if (!m.peaks) return null;
  let e = peaksCache.get(m.peaks);
  if (!e) {
    e = { data: null }; peaksCache.set(m.peaks, e);
    fetch(m.peaks).then((r) => r.json()).then((d) => { e.data = d; scheduleRender(); }).catch(() => {});
  }
  return e.data;
}

// ---------------------------------------------------------------- render
function rowHeight(tr) { return tr === mainTrack() ? ROW_H.main : ROW_H[tr.kind]; }

function trackLabel(tr) {
  if (tr === mainTrack()) return 'Main';
  if (tr.kind === 'visual') {
    const vis = visualTracks(); return 'Layer ' + (vis.length - vis.indexOf(tr));
  }
  return 'Audio ' + (audioTracks().indexOf(tr) + 1);
}

function render() {
  const p = P(); if (!p || !contentEl) return;
  const dur = projectDuration();
  const viewW = scrollEl.clientWidth;
  const totalSec = Math.max(dur + 30, (viewW - HEAD_W) / store.pps + 5);
  contentEl.style.width = HEAD_W + totalSec * store.pps + 'px';
  rowsEl.textContent = '';
  const main = mainTrack();
  let firstAudio = true;
  for (const tr of p.tracks) {
    const isMain = tr === main;
    const rh = rowHeight(tr);
    const row = h('div', {
      class: `tl-row kind-${tr.kind}${isMain ? ' main' : ''}${tr.hidden ? ' is-hidden' : ''}${tr.muted ? ' is-muted' : ''}${tr.kind === 'audio' && firstAudio ? ' first-audio' : ''}`,
      style: { height: rh + 'px' },
    });
    if (tr.kind === 'audio') firstAudio = false;
    const head = h('div', { class: 'tl-head' },
      h('span', { class: 'tl-head-icon', html: icon(tr.kind === 'audio' ? 'music' : isMain ? 'film' : 'image', 14) }),
      h('span', { class: 'tl-head-name' }, trackLabel(tr)),
      h('span', { class: 'tl-head-btns' },
        tr.kind === 'visual' ? iconBtn(tr.hidden ? 'eyeOff' : 'eye', tr.hidden ? 'Show track' : 'Hide track', () => { tr.hidden = !tr.hidden; commit('track'); }, 'sm' + (tr.hidden ? ' off' : '')) : null,
        iconBtn(tr.muted ? 'mute' : 'volume', tr.muted ? 'Unmute track' : 'Mute track', () => { tr.muted = !tr.muted; commit('track'); }, 'sm' + (tr.muted ? ' off' : ''))));
    const lane = h('div', { class: 'tl-lane', 'data-track': tr.id });
    for (const c of trackClips(tr.id)) lane.append(clipEl(c, rh));
    if (isMain && !p.clips.some((c) => c.trackId === tr.id)) {
      lane.append(h('div', { class: 'tl-empty-hint' }, 'Drag videos or photos here, or click + on a media item'));
    }
    row.append(head, lane);
    rowsEl.append(row);
  }
  durLabel.textContent = fmtDur(dur);
  drawRuler(); updatePlayhead(); updateZoomUI(); updateToolbar();
}

function clipLabel(c) {
  if (c.type === 'text') return (c.text?.content || 'Text').replace(/\n/g, ' ');
  return getMedia(c.mediaId)?.name || c.type;
}

function clipEl(c, rh) {
  const el = h('div', { class: `clip clip-${c.type}${c.id === store.selected ? ' selected' : ''}${c.muted ? ' is-muted' : ''}`, 'data-id': c.id });
  const cv = h('canvas', { class: 'clip-canvas' });
  el.append(cv);
  const badges = [];
  if (c.speed !== 1) badges.push(h('span', { class: 'badge' }, c.speed + '×'));
  if (c.filter && c.filter !== 'none') badges.push(h('span', { class: 'badge' }, 'FX'));
  if (c.muted && c.type === 'video' && getMedia(c.mediaId)?.hasAudio) badges.push(h('span', { class: 'badge', html: icon('mute', 11) }));
  el.append(h('div', { class: 'clip-label' },
    h('span', { class: 'clip-ic', html: icon(c.type === 'text' ? 'text' : c.type === 'audio' ? 'music' : c.type === 'image' ? 'image' : 'film', 12) }),
    h('span', { class: 'clip-name' }, clipLabel(c)), badges, h('span', { class: 'clip-dur' }, fmtDur(c.duration))));
  if (c.transition && c.transition.type !== 'none') {
    el.append(h('div', { class: 'clip-trans', title: 'Transition: ' + c.transition.type, style: { width: Math.max(8, c.transition.duration * store.pps) + 'px' } }));
  }
  el.append(h('div', { class: 'handle handle-l', title: 'Drag to trim' }), h('div', { class: 'handle handle-r', title: 'Drag to trim' }));
  positionClip(el, c);
  drawClipCanvas(cv, c, Math.max(1, c.duration * store.pps), rh - 6);
  return el;
}

function positionClip(el, c) {
  el.style.left = c.start * store.pps + 'px';
  el.style.width = Math.max(2, c.duration * store.pps) + 'px';
}

function drawClipCanvas(cv, c, wPx, hPx) {
  const dpr = window.devicePixelRatio || 1;
  const cw = Math.min(Math.ceil(wPx * dpr), 12000), ch = Math.ceil(hPx * dpr);
  cv.width = cw; cv.height = ch;
  const g = cv.getContext('2d');
  g.setTransform(cw / wPx, 0, 0, dpr, 0, 0);
  const m = getMedia(c.mediaId);
  if (!m) return;
  if (c.type === 'video' || c.type === 'image') {
    const waveH = c.type === 'video' && m.hasAudio && !c.muted ? Math.round(Math.min(16, hPx * 0.3)) : 0;
    const fh = hPx - waveH;
    const img = getStrip(m);
    if (img) {
      const count = c.type === 'video' ? (m.stripCount || 1) : 1;
      const fw = img.naturalWidth / count, fhh = img.naturalHeight;
      const aspect = fw / fhh || 16 / 9;
      const tileW = Math.max(8, fh * aspect);
      for (let x = 0; x < wPx; x += tileW) {
        let idx = 0;
        if (c.type === 'video' && m.duration > 0) {
          const st = c.in + ((x + tileW / 2) / store.pps) * c.speed;
          idx = clamp(Math.floor((st / m.duration) * count), 0, count - 1);
        }
        g.drawImage(img, idx * fw, 0, fw, fhh, x, 0, tileW, fh);
      }
    }
    if (waveH) { g.fillStyle = 'rgba(0,0,0,0.45)'; g.fillRect(0, fh, wPx, waveH); drawWave(g, c, m, fh, wPx, waveH, 'rgba(140,230,210,0.85)'); }
  } else if (c.type === 'audio') {
    drawWave(g, c, m, 0, wPx, hPx, 'rgba(160,255,215,0.75)');
  }
}

function drawWave(g, c, m, y, w, hh, color) {
  const peaks = getPeaks(m); if (!peaks) return;
  const rate = 50; const step = Math.max(1, w / 6000);
  g.fillStyle = color;
  const mid = y + hh / 2; const vol = Math.min(1.5, c.volume);
  for (let x = 0; x < w; x += step) {
    const t0 = c.in + (x / store.pps) * c.speed, t1 = c.in + ((x + step) / store.pps) * c.speed;
    const i0 = Math.floor(t0 * rate), i1 = Math.max(i0 + 1, Math.ceil(t1 * rate));
    let mx = 0;
    for (let i = i0; i < i1 && i < peaks.length; i++) if (peaks[i] > mx) mx = peaks[i];
    const a = Math.min(1, (mx / 100) * vol) * (hh - 2);
    g.fillRect(x, mid - a / 2, Math.max(1, step * 0.8), Math.max(1, a));
  }
}

// ---------------------------------------------------------------- ruler & playhead
function rulerStep(pps) {
  const steps = [0.1, 0.2, 0.5, 1, 2, 5, 10, 15, 30, 60, 120, 300, 600];
  for (const s of steps) if (s * pps >= 80) return s;
  return 600;
}
function drawRuler() {
  const w = Math.max(1, scrollEl.clientWidth - HEAD_W); const hh = 28; const dpr = window.devicePixelRatio || 1;
  rulerCanvas.width = Math.round(w * dpr); rulerCanvas.height = hh * dpr;
  rulerCanvas.style.width = w + 'px'; rulerCanvas.style.height = hh + 'px';
  const g = rulerCanvas.getContext('2d'); g.setTransform(dpr, 0, 0, dpr, 0, 0);
  g.clearRect(0, 0, w, hh);
  const sl = scrollEl.scrollLeft, pps = store.pps;
  const major = rulerStep(pps); const minor = major / (major >= 1 && major % 5 === 0 ? 5 : 2);
  const t0 = sl / pps, t1 = (sl + w) / pps;
  g.font = '10px Inter, Segoe UI, sans-serif'; g.textBaseline = 'top';
  for (let i = Math.floor(t0 / minor); i * minor <= t1 + minor; i++) {
    const t = i * minor; const x = Math.round(t * pps - sl) + 0.5;
    const isMajor = Math.abs(t / major - Math.round(t / major)) < 1e-6;
    g.strokeStyle = isMajor ? 'rgba(255,255,255,0.35)' : 'rgba(255,255,255,0.14)';
    g.beginPath(); g.moveTo(x, isMajor ? 14 : 20); g.lineTo(x, hh); g.stroke();
    if (isMajor) {
      g.fillStyle = 'rgba(255,255,255,0.55)';
      const label = major < 1 ? t.toFixed(1) + 's' : fmtDur(t);
      g.fillText(label, x + 4, 4);
    }
  }
}

function updatePlayhead() {
  if (!playheadEl) return;
  const x = HEAD_W + store.time * store.pps;
  playheadEl.style.transform = `translateX(${x}px)`;
  $('#tl-time').textContent = fmtTime(store.time, P()?.fps || 30);
  if (store.playing) {
    const sl = scrollEl.scrollLeft, vw = scrollEl.clientWidth;
    if (x > sl + vw - 40) scrollEl.scrollLeft = x - HEAD_W - 40;
    else if (x < sl + HEAD_W) scrollEl.scrollLeft = Math.max(0, x - HEAD_W - 40);
  }
}

// ---------------------------------------------------------------- zoom
function ppsFromSlider(v) { return MIN_PPS * Math.pow(MAX_PPS / MIN_PPS, v / 1000); }
function sliderFromPps(pps) { return (Math.log(pps / MIN_PPS) / Math.log(MAX_PPS / MIN_PPS)) * 1000; }
function updateZoomUI() { if (zoomInput) zoomInput.value = sliderFromPps(store.pps); }

export function setZoom(pps, anchorClientX) {
  const rect = scrollEl.getBoundingClientRect();
  const ax = anchorClientX != null ? anchorClientX - rect.left - HEAD_W : (HEAD_W + store.time * store.pps - scrollEl.scrollLeft) - HEAD_W;
  const anchorT = (scrollEl.scrollLeft + ax) / store.pps;
  store.pps = clamp(pps, MIN_PPS, MAX_PPS);
  render();
  scrollEl.scrollLeft = Math.max(0, anchorT * store.pps - ax);
  drawRuler();
}
export function zoomToFit() {
  const d = Math.max(projectDuration(), 5);
  store.pps = clamp((scrollEl.clientWidth - HEAD_W - 60) / d, MIN_PPS, MAX_PPS);
  render(); scrollEl.scrollLeft = 0; drawRuler();
}

// ---------------------------------------------------------------- toolbar
function updateToolbar() {
  const sel = getClip(store.selected);
  const set = (id, on) => { const b = $('#' + id); if (b) b.disabled = !on; };
  set('tb-undo', canUndo()); set('tb-redo', canRedo());
  set('tb-delete', !!sel); set('tb-ripple', !!sel); set('tb-dup', !!sel);
  set('tb-detach', !!(sel && sel.type === 'video' && getMedia(sel.mediaId)?.hasAudio && !sel.muted));
  $('#tb-snap')?.classList.toggle('active', store.snap);
}

function buildToolbar() {
  const tb = $('#tl-toolbar');
  const zoom = h('input', { type: 'range', min: 0, max: 1000, step: 1, class: 'zoom-slider', title: 'Timeline zoom',
    oninput: (e) => setZoom(ppsFromSlider(+e.target.value)) });
  zoomInput = zoom;
  durLabel = h('span', { class: 'tl-dur' });
  tb.append(
    h('div', { class: 'tb-group' },
      iconBtn('undo', 'Undo (Ctrl+Z)', undo, 'tb'), iconBtn('redo', 'Redo (Ctrl+Y)', redo, 'tb')),
    h('div', { class: 'tb-sep' }),
    h('div', { class: 'tb-group' },
      iconBtn('split', 'Split at playhead (S)', () => { if (!splitAtPlayhead()) toast('Move the playhead over a clip to split it'); }, 'tb'),
      iconBtn('trash', 'Delete (Del)', () => store.selected && deleteClip(store.selected), 'tb'),
      iconBtn('ripple', 'Delete and close gap (Shift+Del)', () => store.selected && deleteClip(store.selected, true), 'tb'),
      iconBtn('duplicate', 'Duplicate (Ctrl+D)', () => store.selected && duplicateClip(store.selected), 'tb'),
      iconBtn('detach', 'Separate audio from video', () => { if (store.selected && separateAudio(store.selected)) toast('Audio moved to its own track'); }, 'tb')),
    h('div', { class: 'tb-spacer' }),
    h('span', { class: 'tl-timecode' }, h('span', { id: 'tl-time' }, '00:00:00'), h('span', { class: 'muted' }, ' / '), durLabel),
    h('div', { class: 'tb-spacer' }),
    h('div', { class: 'tb-group' },
      iconBtn('magnet', 'Snapping (N)', () => { store.snap = !store.snap; updateToolbar(); }, 'tb toggle'),
      iconBtn('zoomOut', 'Zoom out (-)', () => setZoom(store.pps / 1.4), 'tb'),
      zoom,
      iconBtn('zoomIn', 'Zoom in (+)', () => setZoom(store.pps * 1.4), 'tb'),
      iconBtn('fit', 'Zoom to fit', zoomToFit, 'tb')));
  const ids = ['tb-undo', 'tb-redo', 'tb-split', 'tb-delete', 'tb-ripple', 'tb-dup', 'tb-detach', 'tb-snap'];
  [...tb.querySelectorAll('.icon-btn')].slice(0, 8).forEach((b, i) => { b.id = ids[i]; });
}

// ---------------------------------------------------------------- clip dragging
function snapPoints(excludeId) {
  const pts = [0, store.time];
  for (const c of P().clips) if (c.id !== excludeId) pts.push(c.start, clipEnd(c));
  return pts;
}
function findSnap(edges, pts, thr) {
  let best = null;
  for (const e of edges) for (const p of pts) {
    const d = p - e;
    if (Math.abs(d) <= thr && (!best || Math.abs(d) < Math.abs(best.delta))) best = { delta: d, at: p };
  }
  return best;
}
function showSnap(at) {
  if (at == null) { snapEl.style.display = 'none'; return; }
  snapEl.style.display = 'block'; snapEl.style.transform = `translateX(${HEAD_W + at * store.pps}px)`;
}

function startClipDrag(e, el) {
  e.preventDefault();
  const id = el.dataset.id; const c = getClip(id); if (!c) return;
  if (store.playing) pause();
  select(id);
  const mode = e.target.classList.contains('handle-l') ? 'trimL' : e.target.classList.contains('handle-r') ? 'trimR' : 'move';
  const o = { start: c.start, duration: c.duration, in: c.in, trackId: c.trackId };
  const x0 = e.clientX, y0 = e.clientY; let moved = false;
  const pts = snapPoints(id); const thr = 8 / store.pps;
  const others = trackClips(c.trackId).filter((x) => x.id !== id);
  const prevEnd = Math.max(0, ...others.filter((x) => clipEnd(x) <= o.start + 1e-4).map(clipEnd));
  const nextStart = Math.min(Infinity, ...others.filter((x) => x.start >= o.start + o.duration - 1e-4).map((x) => x.start));
  const srcMax = maxSourceDuration(c);
  const rh = el.parentElement ? el.parentElement.clientHeight : 48;
  const cv = el.querySelector('.clip-canvas');
  el.setPointerCapture(e.pointerId);

  const onMove = (ev) => {
    const dxPx = ev.clientX - x0;
    if (!moved && Math.abs(dxPx) < 3 && Math.abs(ev.clientY - y0) < 3) return;
    moved = true; el.classList.add('dragging');
    const d = dxPx / store.pps; let snapAt = null;
    if (mode === 'move') {
      let ns = Math.max(0, o.start + d);
      if (store.snap) { const r = findSnap([ns, ns + o.duration], pts, thr); if (r) { ns += r.delta; snapAt = r.at; } }
      c.start = Math.max(0, ns);
      const under = document.elementFromPoint(ev.clientX, ev.clientY)?.closest('.tl-lane');
      if (under && under.dataset.track !== c.trackId) {
        const tr = getTrack(under.dataset.track);
        if (tr && tr.kind === kindOf(c.type)) { c.trackId = tr.id; under.append(el); }
      }
    } else if (mode === 'trimL') {
      const minStart = Math.max(prevEnd, hasSource(c) ? o.start - o.in / c.speed : 0);
      const maxStart = o.start + o.duration - MIN_DUR;
      let ns = clamp(o.start + d, minStart, maxStart);
      if (store.snap) { const r = findSnap([ns], pts, thr); if (r && ns + r.delta >= minStart && ns + r.delta <= maxStart) { ns += r.delta; snapAt = r.at; } }
      c.start = ns; c.duration = o.start + o.duration - ns;
      if (hasSource(c)) c.in = Math.max(0, o.in + (ns - o.start) * c.speed);
    } else {
      const maxEnd = Math.min(nextStart, o.start + (srcMax - o.in) / c.speed);
      const minEnd = o.start + MIN_DUR;
      let ne = clamp(o.start + o.duration + d, minEnd, maxEnd);
      if (store.snap) { const r = findSnap([ne], pts, thr); if (r && ne + r.delta >= minEnd && ne + r.delta <= maxEnd) { ne += r.delta; snapAt = r.at; } }
      c.duration = ne - o.start;
    }
    positionClip(el, c);
    if (mode !== 'move' && cv) drawClipCanvas(cv, c, Math.max(1, c.duration * store.pps), rh - 6);
    showSnap(snapAt);
    live('timeline');
  };
  const onUp = () => {
    el.removeEventListener('pointermove', onMove);
    el.removeEventListener('pointerup', onUp);
    el.removeEventListener('pointercancel', onUp);
    el.classList.remove('dragging'); showSnap(null);
    if (moved) {
      if (mode === 'move' && !isFree(c.trackId, c.start, clipEnd(c), c.id)) placeClip(c, c.trackId);
      cleanupTracks();
      commit('timeline');
    }
  };
  el.addEventListener('pointermove', onMove);
  el.addEventListener('pointerup', onUp);
  el.addEventListener('pointercancel', onUp);
}

// ---------------------------------------------------------------- drops from panels / files
const DROP_TYPES = ['application/x-media', 'application/x-text', 'application/x-transition', 'Files'];
function dropTarget(e) {
  const lane = document.elementFromPoint(e.clientX, e.clientY)?.closest('.tl-lane');
  const r = contentEl.getBoundingClientRect();
  let t = Math.max(0, (e.clientX - r.left - HEAD_W) / store.pps);
  if (store.snap) { const s = findSnap([t], snapPoints(null), 10 / store.pps); if (s) t += s.delta; }
  return { lane, trackId: lane?.dataset.track || null, time: t };
}

function initDnD() {
  contentEl.addEventListener('dragover', (e) => {
    const types = [...e.dataTransfer.types];
    if (!types.some((t) => DROP_TYPES.includes(t))) return;
    e.preventDefault(); e.dataTransfer.dropEffect = 'copy';
    const { time } = dropTarget(e);
    dropEl.style.display = 'block'; dropEl.style.transform = `translateX(${HEAD_W + time * store.pps}px)`;
    document.querySelectorAll('.clip.drop-hover').forEach((x) => x.classList.remove('drop-hover'));
    if (types.includes('application/x-transition')) e.target.closest?.('.clip')?.classList.add('drop-hover');
  });
  contentEl.addEventListener('dragleave', (e) => { if (!contentEl.contains(e.relatedTarget)) dropEl.style.display = 'none'; });
  contentEl.addEventListener('drop', (e) => {
    dropEl.style.display = 'none';
    document.querySelectorAll('.clip.drop-hover').forEach((x) => x.classList.remove('drop-hover'));
    const dt = e.dataTransfer; const { trackId, time } = dropTarget(e);
    const mediaId = dt.getData('application/x-media');
    const textPreset = dt.getData('application/x-text');
    const trans = dt.getData('application/x-transition');
    if (mediaId) { e.preventDefault(); e.stopPropagation(); addMediaToTimeline(mediaId, { time, trackId }); }
    else if (textPreset) { e.preventDefault(); e.stopPropagation(); emit('drop-text', { preset: textPreset, time, trackId }); }
    else if (trans) {
      e.preventDefault(); e.stopPropagation();
      const cEl = e.target.closest?.('.clip'); const c = cEl && getClip(cEl.dataset.id);
      if (c && c.type !== 'audio') { c.transition = { type: trans, duration: c.transition?.duration || 0.6 }; select(c.id); commit('transition'); }
      else toast('Drop the transition onto a video, photo or text clip');
    } else if (dt.files && dt.files.length) {
      e.preventDefault(); e.stopPropagation();
      emit('import-files', { files: [...dt.files], time, trackId });
    }
  });
}

// ---------------------------------------------------------------- init
export function initTimeline() {
  scrollEl = $('#tl-scroll'); contentEl = $('#tl-content');
  buildToolbar();
  rulerCanvas = h('canvas', { class: 'tl-ruler-canvas' });
  const rulerRow = h('div', { class: 'tl-ruler-row' }, h('div', { class: 'tl-corner' }), rulerCanvas);
  rowsEl = h('div', { class: 'tl-rows' });
  playheadEl = h('div', { class: 'tl-playhead' }, h('div', { class: 'tl-playhead-knob' }));
  snapEl = h('div', { class: 'tl-snapline' });
  dropEl = h('div', { class: 'tl-dropline' });
  contentEl.append(rulerRow, rowsEl, playheadEl, snapEl, dropEl);

  // Ruler: click/drag to move the playhead.
  rulerRow.addEventListener('pointerdown', (e) => {
    if (e.target.closest('.tl-corner')) return;
    const toT = (ev) => (ev.clientX - rulerCanvas.getBoundingClientRect().left + scrollEl.scrollLeft) / store.pps;
    seek(toT(e));
    rulerRow.setPointerCapture(e.pointerId);
    const mv = (ev) => seek(toT(ev));
    const up = () => { rulerRow.removeEventListener('pointermove', mv); rulerRow.removeEventListener('pointerup', up); };
    rulerRow.addEventListener('pointermove', mv); rulerRow.addEventListener('pointerup', up);
  });

  rowsEl.addEventListener('pointerdown', (e) => {
    if (e.button !== 0) return;
    const cEl = e.target.closest('.clip');
    if (cEl) return startClipDrag(e, cEl);
    const lane = e.target.closest('.tl-lane');
    if (lane) { select(null); seek((e.clientX - lane.getBoundingClientRect().left) / store.pps); }
  });
  rowsEl.addEventListener('dblclick', (e) => { const cEl = e.target.closest('.clip'); if (cEl) emit('focus-inspector'); });

  scrollEl.addEventListener('scroll', drawRuler, { passive: true });
  scrollEl.addEventListener('wheel', (e) => {
    if (e.ctrlKey || e.metaKey) { e.preventDefault(); setZoom(store.pps * (e.deltaY < 0 ? 1.15 : 1 / 1.15), e.clientX); }
    else if (e.shiftKey || Math.abs(e.deltaX) > Math.abs(e.deltaY)) { /* native horizontal */ }
  }, { passive: false });
  new ResizeObserver(() => scheduleRender()).observe(scrollEl);
  initDnD();

  on('project', (e) => { if (!e?.live) scheduleRender(); else { $('#tl-time') && updatePlayhead(); } });
  on('load', () => { requestAnimationFrame(() => zoomToFit()); });
  on('selection', () => {
    rowsEl.querySelectorAll('.clip').forEach((el) => el.classList.toggle('selected', el.dataset.id === store.selected));
    updateToolbar();
  });
  on('history', updateToolbar);
  on('time', updatePlayhead);
}
