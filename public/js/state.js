// Project model, editing operations, undo/redo and autosave.
import { uid, clamp, debounce, api } from './util.js';

export const ASPECTS = {
  '16:9': [1920, 1080], '9:16': [1080, 1920], '1:1': [1080, 1080], '4:5': [1080, 1350], '4:3': [1440, 1080], '21:9': [2560, 1080],
};
export const MIN_DUR = 0.1;

export const store = {
  project: null, selected: null, time: 0, playing: false, pps: 60, snap: true, clipboard: null, saveState: 'saved',
};

// ---------------------------------------------------------------- events
const subs = new Map();
export function on(evt, fn) { if (!subs.has(evt)) subs.set(evt, []); subs.get(evt).push(fn); }
export function emit(evt, data) {
  for (const fn of subs.get(evt) || []) { try { fn(data); } catch (e) { console.error(e); } }
}

// ---------------------------------------------------------------- lookups
export const P = () => store.project;
export const getClip = (id) => store.project?.clips.find((c) => c.id === id) || null;
export const getTrack = (id) => store.project?.tracks.find((t) => t.id === id) || null;
export const getMedia = (id) => store.project?.media.find((m) => m.id === id) || null;
export const clipEnd = (c) => c.start + c.duration;
export const kindOf = (type) => (type === 'audio' ? 'audio' : 'visual');
export function projectDuration(p = store.project) {
  let d = 0; for (const c of p?.clips || []) d = Math.max(d, clipEnd(c)); return d;
}
export const visualTracks = (p = store.project) => p.tracks.filter((t) => t.kind === 'visual');
export const audioTracks = (p = store.project) => p.tracks.filter((t) => t.kind === 'audio');
export function mainTrack(p = store.project) { const v = visualTracks(p); return v[v.length - 1]; }
export function trackClips(trackId, p = store.project) {
  return p.clips.filter((c) => c.trackId === trackId).sort((a, b) => a.start - b.start);
}
export function maxSourceDuration(c) {
  if (c.type === 'video' || c.type === 'audio') { const m = getMedia(c.mediaId); return m ? m.duration : Infinity; }
  return Infinity;
}
export const hasSource = (c) => c.type === 'video' || c.type === 'audio';
export function isFree(trackId, start, end, ignoreId) {
  const eps = 1e-4;
  return !store.project.clips.some((c) => c.trackId === trackId && c.id !== ignoreId && c.start < end - eps && clipEnd(c) > start + eps);
}
export function clipsAt(t) {
  return store.project.clips.filter((c) => t > c.start + 1e-4 && t < clipEnd(c) - 1e-4);
}

// ---------------------------------------------------------------- factories
export const TEXT_DEFAULTS = {
  content: 'Your text here', font: 'Arial', weight: 700, italic: false, size: 96, color: '#ffffff', align: 'center',
  lineHeight: 1.2, letterSpacing: 0, outline: false, outlineColor: '#000000', outlineWidth: 6,
  shadow: false, shadowColor: '#000000', shadowBlur: 16, bg: false, bgColor: '#000000', bgOpacity: 0.6, bgRadius: 14,
  animIn: 'none', animOut: 'none', animInDur: 0.5, animOutDur: 0.5,
};

export function makeClip(type, extra = {}) {
  const c = {
    id: uid('c'), type, trackId: null, mediaId: null, start: 0, duration: 5, in: 0, speed: 1,
    volume: 1, muted: false, fadeIn: 0, fadeOut: 0,
    x: 0, y: 0, scale: 1, rotation: 0, opacity: 1, flipH: false, flipV: false,
    crop: { l: 0, t: 0, r: 0, b: 0 },
    adjust: { brightness: 0, contrast: 0, saturation: 0, temperature: 0 },
    filter: 'none', transition: null, text: null,
  };
  Object.assign(c, extra);
  if (type === 'text') c.text = { ...TEXT_DEFAULTS, ...(extra.text || {}) };
  return c;
}
export function newTrack(kind) { return { id: uid('t'), kind, muted: false, hidden: false }; }

export function newProject(name = 'Untitled project', aspect = '16:9') {
  const [width, height] = ASPECTS[aspect] || ASPECTS['16:9'];
  return {
    id: uid('p'), name, created: Date.now(), modified: Date.now(), aspect, width, height, fps: 30,
    background: { type: 'blur', color: '#000000' }, masterVolume: 1,
    media: [], tracks: [newTrack('visual'), newTrack('audio')], clips: [],
  };
}

export function normalizeProject(p) {
  const base = newProject(p.name, p.aspect);
  const out = { ...base, ...p, background: { ...base.background, ...(p.background || {}) } };
  out.media = p.media || [];
  out.tracks = (p.tracks && p.tracks.length) ? p.tracks.map((t) => ({ muted: false, hidden: false, ...t })) : base.tracks;
  out.clips = (p.clips || []).map((c) => {
    const d = makeClip(c.type);
    const n = { ...d, ...c, crop: { ...d.crop, ...(c.crop || {}) }, adjust: { ...d.adjust, ...(c.adjust || {}) } };
    if (c.type === 'text') n.text = { ...TEXT_DEFAULTS, ...(c.text || {}) };
    return n;
  });
  if (!out.tracks.some((t) => t.kind === 'visual')) out.tracks.unshift(newTrack('visual'));
  if (!out.tracks.some((t) => t.kind === 'audio')) out.tracks.push(newTrack('audio'));
  return out;
}

// ---------------------------------------------------------------- tracks & placement
export function addTrack(kind, aboveTrackId) {
  const p = store.project; const t = newTrack(kind);
  if (kind === 'visual') {
    let idx = aboveTrackId ? p.tracks.findIndex((x) => x.id === aboveTrackId) : p.tracks.findIndex((x) => x.kind === 'visual');
    if (idx < 0) idx = 0;
    p.tracks.splice(idx, 0, t);
  } else p.tracks.push(t);
  return t;
}

// Puts a clip on its preferred track if there is room, otherwise on the nearest free track of the
// same kind, otherwise on a new track.
export function placeClip(clip, preferredTrackId, { avoidMain = false } = {}) {
  const p = store.project; const kind = kindOf(clip.type);
  const s = clip.start, e = clipEnd(clip);
  const main = mainTrack();
  const pref = getTrack(preferredTrackId);
  const allowed = (t) => t.kind === kind && !(avoidMain && t === main);
  if (pref && allowed(pref) && isFree(pref.id, s, e, clip.id)) { clip.trackId = pref.id; return; }
  const list = p.tracks.filter(allowed);
  let ordered;
  if (pref && list.includes(pref)) {
    const i = list.indexOf(pref);
    ordered = kind === 'visual' ? [...list.slice(0, i).reverse(), ...list.slice(i + 1)] : [...list.slice(i + 1), ...list.slice(0, i).reverse()];
  } else ordered = kind === 'visual' ? [...list].reverse() : list;
  for (const t of ordered) if (isFree(t.id, s, e, clip.id)) { clip.trackId = t.id; return; }
  const t = kind === 'visual' ? addTrack('visual', pref && pref.kind === 'visual' ? pref.id : undefined) : addTrack('audio');
  clip.trackId = t.id;
}

export function cleanupTracks() {
  const p = store.project; const main = mainTrack(); const firstAudio = audioTracks()[0];
  const used = new Set(p.clips.map((c) => c.trackId));
  p.tracks = p.tracks.filter((t) => used.has(t.id) || t === main || t === firstAudio);
  if (!p.tracks.some((t) => t.kind === 'audio')) p.tracks.push(newTrack('audio'));
}

// ---------------------------------------------------------------- selection
export function select(id) {
  if (store.selected === id) return;
  store.selected = id;
  emit('selection');
}

// ---------------------------------------------------------------- operations
export function addMediaToTimeline(mediaId, { time = null, trackId = null } = {}) {
  const m = getMedia(mediaId); if (!m) return null;
  const c = makeClip(m.type, { mediaId, duration: m.type === 'image' ? 5 : Math.max(MIN_DUR, m.duration) });
  let pref = trackId && getTrack(trackId)?.kind === kindOf(m.type) ? trackId : null;
  if (time == null) {
    if (m.type === 'audio') { c.start = store.time; pref = pref || audioTracks()[0].id; }
    else {
      pref = mainTrack().id;
      c.start = trackClips(pref).reduce((e, x) => Math.max(e, clipEnd(x)), 0);
    }
  } else {
    c.start = Math.max(0, time);
    if (!pref) pref = m.type === 'audio' ? audioTracks()[0].id : mainTrack().id;
  }
  placeClip(c, pref);
  store.project.clips.push(c);
  store.selected = c.id;
  commit('add');
  emit('selection');
  return c;
}

export function addText(preset = {}, { time = null, trackId = null } = {}) {
  const c = makeClip('text', { start: time ?? store.time, duration: 3, x: preset.x || 0, y: preset.y || 0, text: preset.text || {} });
  const main = mainTrack();
  let pref = trackId && getTrack(trackId)?.kind === 'visual' ? trackId : null;
  if (!pref) {
    const vis = visualTracks();
    pref = vis.length > 1 ? vis[vis.length - 2].id : addTrack('visual', main.id).id;
  }
  placeClip(c, pref, { avoidMain: !trackId || trackId !== main.id });
  store.project.clips.push(c);
  store.selected = c.id;
  commit('add');
  emit('selection');
  return c;
}

// ---------------------------------------------------------------- captions
export const CAPTION_STYLES = {
  clean: { name: 'Clean box', text: { font: 'Segoe UI', weight: 600, color: '#ffffff', bg: true, bgColor: '#000000', bgOpacity: 0.6, bgRadius: 10 } },
  bold: { name: 'Bold yellow', text: { font: 'Arial Black', weight: 400, color: '#ffe14d', outline: true, outlineColor: '#000000', outlineWidth: 7 } },
  pop: { name: 'Pop words', text: { font: 'Impact', weight: 400, color: '#ffffff', outline: true, outlineColor: '#000000', outlineWidth: 6, animIn: 'pop', animInDur: 0.15 } },
  plain: { name: 'Plain white', text: { font: 'Segoe UI', weight: 700, color: '#ffffff', shadow: true, shadowColor: '#000000', shadowBlur: 10 } },
};

// Splits long segments into short captions; time is shared out by number of characters.
function chunkSegment(seg, maxChars) {
  const words = seg.text.split(/\s+/).filter(Boolean);
  const chunks = []; let cur = '';
  for (const w of words) {
    if (cur && (cur + ' ' + w).length > maxChars) { chunks.push(cur); cur = w; } else cur = cur ? cur + ' ' + w : w;
  }
  if (cur) chunks.push(cur);
  const total = chunks.reduce((a, c) => a + c.length, 0) || 1;
  const out = []; let t = seg.start; const span = Math.max(0.2, seg.end - seg.start);
  for (const c of chunks) { const d = (span * c.length) / total; out.push({ start: t, end: t + d, text: c }); t += d; }
  return out;
}

export function captionClips() { return store.project.clips.filter((c) => c.caption); }

export function addCaptions(segments, { style = 'clean', maxChars = 40, uppercase = false, replace = true } = {}) {
  const p = store.project;
  if (replace) p.clips = p.clips.filter((c) => !c.caption);
  cleanupTracks();
  const portrait = p.height > p.width;
  const size = Math.round(Math.min(p.width, p.height) * (portrait ? 0.065 : 0.055));
  const y = Math.round(p.height * (portrait ? 0.2 : 0.37));
  const track = addTrack('visual');
  const st = CAPTION_STYLES[style] || CAPTION_STYLES.clean;
  const items = segments.flatMap((s) => chunkSegment(s, maxChars)).sort((a, b) => a.start - b.start);
  let n = 0;
  items.forEach((it, i) => {
    const next = items[i + 1];
    const end = Math.min(it.end, next ? next.start : Infinity);
    const dur = Math.max(MIN_DUR, end - it.start);
    if (it.start < 0) return;
    const c = makeClip('text', { start: it.start, duration: dur, y, text: { ...st.text, size, content: uppercase ? it.text.toUpperCase() : it.text } });
    c.caption = true; c.trackId = track.id;
    p.clips.push(c); n++;
  });
  cleanupTracks();
  store.selected = null;
  commit('captions');
  emit('selection');
  return n;
}

export function captionsToSrt() {
  const pad = (n, l = 2) => String(Math.floor(n)).padStart(l, '0');
  const ts = (t) => { const ms = Math.round(t * 1000); return `${pad(ms / 3600000)}:${pad((ms % 3600000) / 60000)}:${pad((ms % 60000) / 1000)},${pad(ms % 1000, 3)}`; };
  return captionClips().sort((a, b) => a.start - b.start)
    .map((c, i) => `${i + 1}\n${ts(c.start)} --> ${ts(c.start + c.duration)}\n${c.text.content}\n`).join('\n');
}

export function splitClip(id, t) {
  const c = getClip(id); if (!c) return null;
  if (t <= c.start + MIN_DUR / 2 || t >= clipEnd(c) - MIN_DUR / 2) return null;
  const d1 = t - c.start;
  const n = JSON.parse(JSON.stringify(c));
  n.id = uid('c'); n.start = t; n.duration = c.duration - d1; n.transition = null; n.fadeIn = 0;
  if (hasSource(c)) n.in = c.in + d1 * c.speed;
  c.duration = d1; c.fadeOut = 0;
  if (c.text) { c.text.animOut = 'none'; n.text.animIn = 'none'; }
  store.project.clips.push(n);
  return n;
}

export function splitAtPlayhead() {
  const t = store.time;
  const sel = getClip(store.selected);
  let targets;
  if (sel && t > sel.start && t < clipEnd(sel)) targets = [sel];
  else targets = clipsAt(t).filter((c) => !getTrack(c.trackId)?.hidden);
  let n = 0;
  for (const c of targets) if (splitClip(c.id, t)) n++;
  if (n) commit('split');
  return n;
}

export function deleteClip(id, ripple = false) {
  const p = store.project; const c = getClip(id); if (!c) return;
  p.clips = p.clips.filter((x) => x.id !== id);
  if (ripple) {
    for (const x of p.clips) if (x.trackId === c.trackId && x.start >= c.start - 1e-4) x.start = Math.max(0, x.start - c.duration);
  }
  if (store.selected === id) store.selected = null;
  cleanupTracks();
  commit('delete');
  emit('selection');
}

export function duplicateClip(id) {
  const c = getClip(id); if (!c) return null;
  const n = JSON.parse(JSON.stringify(c));
  n.id = uid('c'); n.start = clipEnd(c);
  placeClip(n, c.trackId);
  store.project.clips.push(n);
  store.selected = n.id;
  commit('duplicate');
  emit('selection');
  return n;
}

export function copyClip(id) { const c = getClip(id); if (c) store.clipboard = JSON.parse(JSON.stringify(c)); return !!c; }
export function pasteClip() {
  if (!store.clipboard) return null;
  const n = JSON.parse(JSON.stringify(store.clipboard));
  if (n.mediaId && !getMedia(n.mediaId)) return null;
  n.id = uid('c'); n.start = store.time;
  placeClip(n, getTrack(n.trackId) ? n.trackId : null);
  store.project.clips.push(n);
  store.selected = n.id;
  commit('paste');
  emit('selection');
  return n;
}

export function separateAudio(id) {
  const c = getClip(id); const m = c && getMedia(c.mediaId);
  if (!c || c.type !== 'video' || !m?.hasAudio) return null;
  const a = makeClip('audio', {
    mediaId: c.mediaId, start: c.start, duration: c.duration, in: c.in, speed: c.speed,
    volume: c.volume, fadeIn: c.fadeIn, fadeOut: c.fadeOut,
  });
  placeClip(a, audioTracks()[0].id);
  store.project.clips.push(a);
  c.muted = true;
  commit('separate');
  return a;
}

export function removeMedia(mediaId) {
  const p = store.project;
  p.clips = p.clips.filter((c) => c.mediaId !== mediaId);
  p.media = p.media.filter((m) => m.id !== mediaId);
  if (store.selected && !getClip(store.selected)) store.selected = null;
  cleanupTracks();
  commit('remove-media');
  emit('selection');
}

export function setAspect(aspect) {
  const p = store.project; const [w, h] = ASPECTS[aspect] || ASPECTS['16:9'];
  const sx = w / p.width, sy = h / p.height;
  for (const c of p.clips) { c.x *= sx; c.y *= sy; }
  p.aspect = aspect; p.width = w; p.height = h;
  commit('aspect');
}

// ---------------------------------------------------------------- history & saving
let undoStack = [], redoStack = [], snapshot = null;

export function loadProject(p) {
  store.project = normalizeProject(p);
  store.selected = null; store.time = 0; store.playing = false;
  undoStack = []; redoStack = [];
  snapshot = JSON.stringify(store.project);
  emit('load');
  emit('project', { source: 'load' });
  emit('selection');
  emit('history');
}

export function commit(source = '') {
  const s = JSON.stringify(store.project);
  if (s === snapshot) { emit('project', { source }); return; }
  undoStack.push(snapshot);
  if (undoStack.length > 200) undoStack.shift();
  redoStack = [];
  snapshot = s;
  scheduleSave();
  emit('project', { source });
  emit('history');
}

// For drags and slider moves: redraw without creating an undo step.
export function live(source = '') { emit('project', { source, live: true }); }

function restore(s) {
  store.project = JSON.parse(s);
  snapshot = s;
  if (store.selected && !getClip(store.selected)) store.selected = null;
  scheduleSave();
  emit('project', { source: 'history' });
  emit('selection');
  emit('history');
}
export function undo() { if (!undoStack.length) return; redoStack.push(snapshot); restore(undoStack.pop()); }
export function redo() { if (!redoStack.length) return; undoStack.push(snapshot); restore(redoStack.pop()); }
export const canUndo = () => undoStack.length > 0;
export const canRedo = () => redoStack.length > 0;

function setSaveState(s) { store.saveState = s; emit('save', s); }
async function doSave() {
  const p = store.project; if (!p) return;
  setSaveState('saving');
  try {
    await api(`/api/projects/${p.id}`, { method: 'PUT', body: { ...p, modified: Date.now() } });
    setSaveState('saved');
  } catch (e) {
    console.error(e);
    setSaveState('error');
    try { localStorage.setItem('cutline-backup-' + p.id, JSON.stringify(p)); } catch { /* full */ }
  }
}
const scheduleSaveDebounced = debounce(doSave, 700);
function scheduleSave() { setSaveState('unsaved'); scheduleSaveDebounced(); }
export async function saveNow() { scheduleSaveDebounced.flush(); if (store.saveState !== 'saved') await doSave(); }
window.addEventListener('beforeunload', () => {
  const p = store.project;
  if (p && store.saveState !== 'saved') {
    try { localStorage.setItem('cutline-backup-' + p.id, JSON.stringify({ ...p, modified: Date.now() })); } catch { /* ignore */ }
    fetch(`/api/projects/${p.id}`, { method: 'PUT', keepalive: true, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ...p, modified: Date.now() }) });
  }
});

export { clamp };
