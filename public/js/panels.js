// Left side panel: Media, Text, Transitions, Filters, Fonts.
import { $, h, icon, iconBtn, fmtDur, toast, confirmBox, hexToRgba, api } from './util.js';
import {
  store, on, getClip, getMedia, commit, addMediaToTimeline, addText, removeMedia, mainTrack, trackClips,
  projectDuration, clipEnd, addCaptions, captionClips, captionsToSrt, CAPTION_STYLES, emit,
} from './state.js';
import { FILTERS, TRANSITIONS } from './engine.js';
import { customFamilies, SYSTEM_FONTS, uploadFonts, deleteFamily } from './fonts.js';

const TABS = [
  { id: 'media', label: 'Media', icon: 'film' },
  { id: 'text', label: 'Text', icon: 'text' },
  { id: 'captions', label: 'Captions', icon: 'cc' },
  { id: 'transitions', label: 'Transitions', icon: 'sparkle' },
  { id: 'filters', label: 'Filters', icon: 'filter' },
  { id: 'fonts', label: 'Fonts', icon: 'font' },
];
let active = 'media';
const uploads = new Map(); // tmpId -> {name, progress, stage}
let transDur = 0.6;

// ---------------------------------------------------------------- text presets
export const TEXT_PRESETS = {
  plain: { name: 'Basic', text: {} },
  title: { name: 'Big title', text: { font: 'Arial Black', weight: 400, size: 150, shadow: true, shadowBlur: 24, shadowColor: '#000000' } },
  subtitle: { name: 'Subtitle', yFrac: 0.36, text: { font: 'Segoe UI', weight: 600, size: 54, bg: true, bgOpacity: 0.55, content: 'Subtitle text' } },
  caption: { name: 'Caption', yFrac: 0.3, text: { font: 'Arial Black', weight: 400, size: 80, color: '#ffe14d', outline: true, outlineWidth: 8, content: 'CAPTION' } },
  lower: { name: 'Lower third', xFrac: -0.22, yFrac: 0.3, text: { font: 'Segoe UI', weight: 700, size: 52, align: 'left', bg: true, bgColor: '#2dd4bf', bgOpacity: 1, color: '#05201d', content: 'Name Surname\nRole or place' , animIn: 'slideLeft', animOut: 'fade' } },
  neon: { name: 'Neon glow', text: { font: 'Segoe UI', weight: 700, size: 120, color: '#ffffff', shadow: true, shadowColor: '#ff2bd6', shadowBlur: 45, content: 'NEON' } },
  outline: { name: 'Outlined', text: { font: 'Impact', weight: 400, size: 130, color: '#ffffff', outline: true, outlineColor: '#000000', outlineWidth: 10 } },
  script: { name: 'Handwritten', text: { font: 'Segoe Script', weight: 400, size: 100, shadow: true, shadowBlur: 10 } },
  typewriter: { name: 'Typewriter', text: { font: 'Courier New', weight: 700, size: 76, animIn: 'typewriter', animInDur: 1.2, content: 'Once upon a time…' } },
  pop: { name: 'Pop in', text: { font: 'Impact', weight: 400, size: 140, color: '#ffffff', outline: true, outlineWidth: 6, animIn: 'pop', animInDur: 0.45, animOut: 'zoom', content: 'WOW!' } },
};
export function resolvePreset(id) {
  const pr = TEXT_PRESETS[id] || TEXT_PRESETS.plain; const p = store.project;
  return { text: { ...pr.text }, x: (pr.xFrac || 0) * p.width, y: (pr.yFrac || 0) * p.height };
}

// ---------------------------------------------------------------- media import
export function importFiles(files, at = {}) {
  const list = [...files].filter((f) => f.size > 0);
  if (!list.length) return;
  setTab('media');
  for (const file of list) uploadOne(file, at);
}

function uploadOne(file, at) {
  const tmp = Math.random().toString(36).slice(2);
  uploads.set(tmp, { name: file.name, progress: 0, stage: 'Uploading' });
  renderIfActive('media');
  const xhr = new XMLHttpRequest();
  xhr.open('POST', '/api/media');
  xhr.setRequestHeader('x-filename', encodeURIComponent(file.name));
  xhr.upload.onprogress = (e) => {
    if (!e.lengthComputable) return;
    const u = uploads.get(tmp); u.progress = e.loaded / e.total;
    if (u.progress >= 1) u.stage = 'Processing';
    updateUploadRow(tmp);
  };
  xhr.upload.onload = () => { const u = uploads.get(tmp); if (u) { u.progress = 1; u.stage = 'Processing'; updateUploadRow(tmp); } };
  xhr.onload = () => {
    uploads.delete(tmp);
    let data = null; try { data = JSON.parse(xhr.responseText); } catch { /* bad */ }
    if (xhr.status !== 200 || !data || data.error) { toast(`${file.name}: ${data?.error || 'import failed'}`, 'error', 6000); renderIfActive('media'); return; }
    if (!store.project) return;
    store.project.media.push(data);
    commit('media');
    if (at.time != null) addMediaToTimeline(data.id, { time: at.time, trackId: at.trackId });
    renderIfActive('media');
  };
  xhr.onerror = () => { uploads.delete(tmp); toast(`${file.name}: upload failed`, 'error'); renderIfActive('media'); };
  xhr.send(file);
}

function updateUploadRow(tmp) {
  const row = document.querySelector(`[data-upload="${tmp}"]`); const u = uploads.get(tmp);
  if (!row || !u) return;
  row.querySelector('.up-bar > i').style.width = Math.round(u.progress * 100) + '%';
  row.querySelector('.up-stage').textContent = u.stage === 'Processing' ? 'Processing…' : Math.round(u.progress * 100) + '%';
}

const pickers = {};
function pickFiles(accept, multiple, cb) {
  // Persistent (hidden) inputs, one per file type.
  let inp = pickers[accept];
  if (!inp) {
    inp = h('input', { type: 'file', accept, multiple, class: 'file-picker', style: { display: 'none' }, 'data-accept': accept });
    document.body.append(inp);
    pickers[accept] = inp;
  }
  inp.onchange = () => { const files = [...inp.files]; inp.value = ''; if (files.length) cb(files); };
  return inp;
}
const MEDIA_ACCEPT = 'video/*,audio/*,image/*,.mkv,.avi,.mov,.wmv,.flv,.m4a,.flac,.wav';
const FONT_ACCEPT = '.ttf,.otf,.woff,.woff2,.zip';

// ---------------------------------------------------------------- tab renderers
function renderMedia(root) {
  const p = store.project;
  root.append(
    h('div', { class: 'panel-head' }, h('h3', {}, 'Media'),
      h('button', { class: 'btn primary sm', id: 'btn-import', onclick: () => pickFiles(MEDIA_ACCEPT, true, (f) => importFiles(f)).click() },
        h('span', { html: icon('upload', 15) }), 'Import')),
  );
  const drop = h('div', { class: 'dropzone' }, h('span', { html: icon('upload', 22) }), h('div', {}, 'Drop videos, music or photos here'), h('div', { class: 'muted small' }, 'MP4, MOV, MKV, MP3, WAV, JPG, PNG and more'));
  drop.addEventListener('click', () => $('#btn-import').click());
  drop.addEventListener('dragover', (e) => { if ([...e.dataTransfer.types].includes('Files')) { e.preventDefault(); drop.classList.add('over'); } });
  drop.addEventListener('dragleave', () => drop.classList.remove('over'));
  drop.addEventListener('drop', (e) => { e.preventDefault(); e.stopPropagation(); drop.classList.remove('over'); importFiles(e.dataTransfer.files); });

  if (uploads.size) {
    root.append(h('div', { class: 'uploads' }, [...uploads.entries()].map(([k, u]) =>
      h('div', { class: 'upload-row', 'data-upload': k },
        h('div', { class: 'up-name' }, u.name),
        h('div', { class: 'up-bar' }, h('i', { style: { width: Math.round(u.progress * 100) + '%' } })),
        h('div', { class: 'up-stage muted small' }, u.stage === 'Processing' ? 'Processing…' : Math.round(u.progress * 100) + '%')))));
  }
  if (!p.media.length) { root.append(drop); return; }
  root.append(drop);
  drop.classList.add('compact');
  const used = new Set(p.clips.map((c) => c.mediaId));
  const grid = h('div', { class: 'media-grid' });
  for (const m of [...p.media].reverse()) {
    const card = h('div', { class: 'media-card' + (used.has(m.id) ? ' used' : ''), draggable: true, title: m.name },
      h('div', { class: 'media-thumb' + (m.type === 'audio' ? ' audio' : '') },
        m.thumb ? h('img', { src: m.thumb, alt: '', draggable: false }) : h('span', { html: icon(m.type === 'audio' ? 'music' : 'image', 28) }),
        m.type !== 'image' ? h('span', { class: 'media-dur' }, fmtDur(m.duration)) : null,
        used.has(m.id) ? h('span', { class: 'media-used', title: 'Used in timeline', html: icon('check', 11) }) : null,
        h('button', { class: 'media-add', title: m.type === 'audio' ? 'Add at playhead' : 'Add to end of main track', html: icon('plus', 16),
          onclick: (e) => { e.stopPropagation(); addMediaToTimeline(m.id); } }),
        h('button', { class: 'media-del', title: 'Remove from project', html: icon('x', 13),
          onclick: async (e) => {
            e.stopPropagation();
            if (used.has(m.id) && !(await confirmBox('Remove media?', `"${m.name}" is used in the timeline. Removing it also removes those clips.`, 'Remove'))) return;
            removeMedia(m.id);
          } })),
      h('div', { class: 'media-name' }, m.name));
    card.addEventListener('dragstart', (e) => { e.dataTransfer.setData('application/x-media', m.id); e.dataTransfer.effectAllowed = 'copy'; });
    card.addEventListener('dblclick', () => addMediaToTimeline(m.id));
    grid.append(card);
  }
  root.append(grid);
}

function renderText(root) {
  root.append(h('div', { class: 'panel-head' }, h('h3', {}, 'Text'), h('span', { class: 'muted small' }, 'Click or drag to timeline')));
  const grid = h('div', { class: 'preset-grid' });
  for (const [id, pr] of Object.entries(TEXT_PRESETS)) {
    const T = pr.text;
    const sample = h('span', {
      class: 'preset-sample',
      style: {
        fontFamily: `"${T.font || 'Arial'}"`, fontWeight: T.weight || 700, color: T.color || '#fff',
        background: T.bg ? hexToRgba(T.bgColor || '#000000', T.bgOpacity ?? 0.6) : 'transparent',
        WebkitTextStroke: T.outline ? `1.5px ${T.outlineColor || '#000'}` : '',
        textShadow: T.shadow ? `0 0 ${Math.min(14, (T.shadowBlur || 10) / 3)}px ${T.shadowColor || '#000'}` : '',
        padding: T.bg ? '2px 8px' : '0', borderRadius: '4px',
      },
    }, (T.content || 'Aa').split('\n')[0].slice(0, 14));
    const card = h('div', { class: 'preset-card', draggable: true, title: 'Add ' + pr.name },
      h('div', { class: 'preset-box' }, sample), h('div', { class: 'preset-name' }, pr.name));
    card.addEventListener('click', () => addText(resolvePreset(id)));
    card.addEventListener('dragstart', (e) => { e.dataTransfer.setData('application/x-text', id); e.dataTransfer.effectAllowed = 'copy'; });
    grid.append(card);
  }
  root.append(grid);
}

function selectedVisual() {
  const c = getClip(store.selected);
  return c && c.type !== 'audio' ? c : null;
}

function renderTransitions(root) {
  const sel = selectedVisual();
  root.append(h('div', { class: 'panel-head' }, h('h3', {}, 'Transitions')));
  root.append(h('p', { class: 'muted small hint' }, sel ? 'Click to apply to the start of the selected clip, or drag onto any clip.' : 'Select a clip in the timeline, or drag a transition onto a clip.'));
  const durIn = h('input', { type: 'range', min: 0.2, max: 2, step: 0.1, value: transDur, oninput: (e) => { transDur = +e.target.value; durVal.textContent = transDur.toFixed(1) + 's'; } });
  const durVal = h('span', { class: 'val' }, transDur.toFixed(1) + 's');
  root.append(h('div', { class: 'prop-row' }, h('label', {}, 'Duration'), durIn, durVal));
  const grid = h('div', { class: 'trans-grid' });
  for (const t of TRANSITIONS) {
    const activeT = sel && (sel.transition?.type || 'none') === t.id;
    const card = h('div', { class: 'trans-card' + (activeT ? ' active' : ''), draggable: t.id !== 'none', title: t.name },
      h('div', { class: `trans-demo t-${t.id}` }, h('i', { class: 'a' }), h('i', { class: 'b' })), h('div', { class: 'preset-name' }, t.name));
    card.addEventListener('click', () => {
      const c = selectedVisual();
      if (!c) return toast('Select a clip in the timeline first');
      c.transition = t.id === 'none' ? null : { type: t.id, duration: Math.min(transDur, c.duration) };
      commit('transition');
    });
    card.addEventListener('dragstart', (e) => { e.dataTransfer.setData('application/x-transition', t.id); });
    grid.append(card);
  }
  root.append(grid);
  root.append(h('button', { class: 'btn block', onclick: () => {
    const clips = trackClips(mainTrack().id);
    if (clips.length < 2) return toast('Add at least two clips to the main track first');
    const type = selectedVisual()?.transition?.type || 'dissolve';
    clips.slice(1).forEach((c) => { c.transition = { type, duration: Math.min(transDur, c.duration) }; });
    commit('transition'); toast(`Applied "${TRANSITIONS.find((x) => x.id === type).name}" between all main-track clips`);
  } }, 'Apply between all main-track clips'));
}

function renderFilters(root) {
  const sel = selectedVisual();
  const m = sel && getMedia(sel.mediaId);
  root.append(h('div', { class: 'panel-head' }, h('h3', {}, 'Filters')));
  root.append(h('p', { class: 'muted small hint' }, sel && sel.type !== 'text' ? 'Click a filter to apply it to the selected clip.' : 'Select a video or photo clip to apply a filter.'));
  const grid = h('div', { class: 'filter-grid' });
  for (const [id, f] of Object.entries(FILTERS)) {
    const card = h('div', { class: 'filter-card' + (sel && sel.filter === id ? ' active' : '') },
      h('div', { class: 'filter-thumb', style: { filter: f.css || 'none' } },
        m?.thumb ? h('img', { src: m.thumb, alt: '' }) : h('div', { class: 'filter-sample' }),
        f.temp ? h('i', { class: 'filter-tint', style: { background: f.temp > 0 ? '#ff8a1e' : '#1e7bff', opacity: Math.abs(f.temp) * 1.2 } }) : null),
      h('div', { class: 'preset-name' }, f.name));
    card.addEventListener('click', () => {
      const c = selectedVisual();
      if (!c || c.type === 'text') return toast('Select a video or photo clip first');
      c.filter = id; commit('filter');
    });
    grid.append(card);
  }
  root.append(grid);
}

function renderFonts(root) {
  root.append(h('div', { class: 'panel-head' }, h('h3', {}, 'Fonts'),
    h('button', { class: 'btn primary sm', onclick: () => pickFiles(FONT_ACCEPT, true, doFontUpload).click() },
      h('span', { html: icon('upload', 15) }), 'Upload')));
  root.append(h('p', { class: 'muted small hint' }, 'Upload .ttf, .otf, .woff or .woff2 files, or a whole font family as a .zip (for example a download from a font website). Uploaded fonts appear in the font list of every text clip.'));
  const drop = h('div', { class: 'dropzone compact' }, h('span', { html: icon('font', 20) }), h('div', {}, 'Drop font files or a .zip here'));
  drop.addEventListener('click', () => pickFiles(FONT_ACCEPT, true, doFontUpload).click());
  drop.addEventListener('dragover', (e) => { if ([...e.dataTransfer.types].includes('Files')) { e.preventDefault(); drop.classList.add('over'); } });
  drop.addEventListener('dragleave', () => drop.classList.remove('over'));
  drop.addEventListener('drop', (e) => { e.preventDefault(); e.stopPropagation(); drop.classList.remove('over'); doFontUpload([...e.dataTransfer.files]); });
  root.append(drop);

  const fams = customFamilies();
  root.append(h('div', { class: 'section-label' }, `Your fonts (${fams.length})`));
  if (!fams.length) root.append(h('p', { class: 'muted small' }, 'No fonts uploaded yet.'));
  for (const f of fams) {
    const weights = [...new Set(f.faces.flatMap((x) => x.weightRange ? [`${Math.round(x.weightRange[0])}–${Math.round(x.weightRange[1])}`] : [x.weight + (x.italic ? 'i' : '')]))];
    root.append(h('div', { class: 'font-row' },
      h('div', { class: 'font-info' },
        h('div', { class: 'font-preview', style: { fontFamily: `"${f.name}"` } }, f.name),
        h('div', { class: 'muted small' }, `${f.faces.length} style${f.faces.length > 1 ? 's' : ''} · weights ${weights.join(', ')}`)),
      iconBtn('trash', 'Delete font family', async () => {
        if (!(await confirmBox('Delete font?', `Delete "${f.name}" from your font library? Text using it will fall back to a default font.`, 'Delete'))) return;
        await deleteFamily(f.name); toast(`Deleted ${f.name}`);
      }, 'sm')));
  }
  root.append(h('details', { class: 'sys-fonts' }, h('summary', {}, `Built-in fonts (${SYSTEM_FONTS.length})`),
    SYSTEM_FONTS.map((n) => h('div', { class: 'font-preview small-preview', style: { fontFamily: `"${n}"` } }, n))));
}

async function doFontUpload(files) {
  if (!files.length) return;
  try {
    toast('Uploading fonts…');
    const added = await uploadFonts(files);
    const fams = [...new Set(added.map((f) => f.family))];
    toast(`Added ${added.length} font style${added.length === 1 ? '' : 's'}: ${fams.join(', ')}`, 'success', 5000);
  } catch (e) { toast(e.message, 'error', 6000); }
}

// ---------------------------------------------------------------- captions
const LANGS = [['auto', 'Detect automatically'], ['en', 'English'], ['te', 'Telugu'], ['hi', 'Hindi'], ['ta', 'Tamil'], ['kn', 'Kannada'],
  ['ml', 'Malayalam'], ['mr', 'Marathi'], ['bn', 'Bengali'], ['gu', 'Gujarati'], ['pa', 'Punjabi'], ['ur', 'Urdu'], ['es', 'Spanish'],
  ['fr', 'French'], ['de', 'German'], ['pt', 'Portuguese'], ['it', 'Italian'], ['ru', 'Russian'], ['ar', 'Arabic'], ['ja', 'Japanese'],
  ['ko', 'Korean'], ['zh', 'Chinese']];
const cap = { status: null, what: 'project', language: 'auto', translate: false, style: 'clean', maxChars: null, uppercase: false, job: null };

function capRow(label, control) { return h('div', { class: 'prop-row cap-row' }, h('label', {}, label), control); }

async function runCaptions() {
  const p = store.project;
  let proj = p, duration = projectDuration();
  if (cap.what === 'selected') {
    const c = getClip(store.selected);
    if (!c || !(c.type === 'audio' || (c.type === 'video' && getMedia(c.mediaId)?.hasAudio))) return toast('Select a video or audio clip that has sound first');
    proj = { ...p, tracks: p.tracks.map((t) => ({ ...t, muted: false })), clips: [{ ...c, muted: false }] };
    duration = clipEnd(c);
  }
  if (duration <= 0) return toast('Add a video or audio clip with speech first');
  if (captionClips().length && !(await confirmBox('Replace captions?', 'This project already has auto-captions. Generating again replaces them.', 'Replace'))) return;
  cap.job = { t0: Date.now() };
  render();
  const timer = setInterval(() => { const el = document.querySelector('.cap-elapsed'); if (el && cap.job) el.textContent = `${Math.round((Date.now() - cap.job.t0) / 1000)} s`; }, 1000);
  try {
    const r = await api('/api/captions', { method: 'POST', body: { project: proj, duration, language: cap.language, translate: cap.translate } });
    if (!r.segments.length) toast('No speech was found in the audio', 'error', 5000);
    else {
      const n = addCaptions(r.segments, { style: cap.style, maxChars: cap.maxChars || defaultChars(), uppercase: cap.uppercase });
      toast(`Added ${n} captions in ${Math.round(r.seconds)} s`, 'success', 5000);
    }
  } catch (e) { toast(e.message, 'error', 8000); }
  finally { clearInterval(timer); cap.job = null; render(); }
}
const defaultChars = () => (store.project.height > store.project.width ? 26 : 40);

function restyleCaptions() {
  const st = CAPTION_STYLES[cap.style]; const list = captionClips();
  if (!list.length) return;
  for (const c of list) {
    const keep = { content: cap.uppercase ? c.text.content.toUpperCase() : c.text.content, size: c.text.size };
    c.text = { ...c.text, outline: false, shadow: false, bg: false, animIn: 'none', ...st.text, ...keep };
  }
  commit('captions'); toast(`Restyled ${list.length} captions`);
}

function downloadSrt() {
  const srt = captionsToSrt(); if (!srt) return toast('No captions yet');
  const a = h('a', { href: URL.createObjectURL(new Blob([srt], { type: 'text/plain' })), download: `${store.project.name}.srt` });
  a.click(); setTimeout(() => URL.revokeObjectURL(a.href), 2000);
}

function renderCaptions(root) {
  root.append(h('div', { class: 'panel-head' }, h('h3', {}, 'Auto-captions')));
  if (!cap.status) {
    api('/api/captions/status').then((s) => { cap.status = s; renderIfActive('captions'); }).catch(() => {});
    root.append(h('p', { class: 'muted small' }, 'Checking for the speech model…'));
    return;
  }
  if (!cap.status.model) {
    root.append(h('p', { class: 'muted small hint' }, 'Auto-captions need a speech model file. Put a whisper.cpp model such as ggml-small-q5_1.bin in the "models" folder inside the Cutline folder, then reopen this tab.'));
    return;
  }
  root.append(h('p', { class: 'muted small hint' }, 'Turns speech into timed text clips, fully offline. Captions land on their own track and can be edited like any text.'));
  const sel = (opts, val, onch) => { const s = h('select', {}, opts.map(([v, t]) => h('option', { value: v }, t))); s.value = val; s.addEventListener('change', () => onch(s.value)); return s; };
  const chk = (val, onch) => { const c = h('input', { type: 'checkbox', checked: val }); c.addEventListener('change', () => onch(c.checked)); return c; };
  const chars = cap.maxChars || defaultChars();
  const charVal = h('span', { class: 'val' }, String(chars));
  root.append(
    capRow('Transcribe', sel([['project', 'Whole timeline'], ['selected', 'Selected clip only']], cap.what, (v) => { cap.what = v; })),
    capRow('Language', sel(LANGS, cap.language, (v) => { cap.language = v; })),
    capRow('Translate', h('label', { class: 'check' }, chk(cap.translate, (v) => { cap.translate = v; }), 'Into English')),
    h('div', { class: 'section-label' }, 'Style'),
    h('div', { class: 'cap-styles' }, Object.entries(CAPTION_STYLES).map(([k, st]) => {
      const T = st.text;
      return h('button', { class: 'cap-style' + (cap.style === k ? ' active' : ''), onclick: () => { cap.style = k; render(); } },
        h('span', { style: { fontFamily: `"${T.font}"`, fontWeight: T.weight, color: T.color, background: T.bg ? hexToRgba(T.bgColor, T.bgOpacity) : 'transparent',
          WebkitTextStroke: T.outline ? '1px #000' : '', textShadow: T.shadow ? '0 1px 4px #000' : '', padding: '1px 6px', borderRadius: '4px' } }, 'Hello there'),
        h('small', {}, st.name));
    })),
    capRow('Line length', h('div', { class: 'cap-range' }, h('input', { type: 'range', min: 14, max: 70, value: chars, oninput: (e) => { cap.maxChars = +e.target.value; charVal.textContent = e.target.value; } }), charVal)),
    capRow('Capitals', h('label', { class: 'check' }, chk(cap.uppercase, (v) => { cap.uppercase = v; }), 'ALL CAPS')),
  );
  if (cap.job) {
    root.append(h('div', { class: 'cap-running' }, h('div', { class: 'spinner' }), h('div', {}, h('div', {}, 'Listening to the audio…'),
      h('div', { class: 'muted small' }, 'Elapsed ', h('span', { class: 'cap-elapsed' }, `${Math.round((Date.now() - cap.job.t0) / 1000)} s`), ' · about a third of the audio length'))));
  } else {
    root.append(h('button', { class: 'btn primary block', onclick: runCaptions }, h('span', { html: icon('cc', 16) }), 'Generate captions'));
  }
  const n = captionClips().length;
  root.append(h('div', { class: 'section-label' }, `Captions in this project (${n})`));
  if (n) {
    root.append(h('div', { class: 'btn-row' },
      h('button', { class: 'btn sm', onclick: restyleCaptions }, 'Apply style to all'),
      h('button', { class: 'btn sm', onclick: downloadSrt }, h('span', { html: icon('download', 14) }), '.srt file'),
      h('button', { class: 'btn sm', onclick: async () => {
        if (!(await confirmBox('Remove captions?', `Remove all ${n} auto-captions from the timeline?`, 'Remove'))) return;
        store.project.clips = store.project.clips.filter((c) => !c.caption); commit('captions'); emit('selection');
      } }, h('span', { html: icon('trash', 14) }), 'Remove')));
    root.append(h('p', { class: 'muted small hint' }, 'Click a caption in the timeline to fix its words or timing.'));
  } else root.append(h('p', { class: 'muted small' }, 'None yet.'));
  root.append(h('p', { class: 'muted small' }, `Model: ${cap.status.model}${cap.status.vad ? ' · voice detection on' : ''}`));
}

// ---------------------------------------------------------------- shell
const RENDER = { media: renderMedia, text: renderText, captions: renderCaptions, transitions: renderTransitions, filters: renderFilters, fonts: renderFonts };

function render() {
  const root = $('#left-content');
  const scroll = root.scrollTop;
  root.textContent = '';
  if (!store.project) return;
  RENDER[active](root);
  root.scrollTop = scroll;
  document.querySelectorAll('#left-tabs button').forEach((b) => b.classList.toggle('active', b.dataset.tab === active));
}
function renderIfActive(...tabs) { if (tabs.includes(active)) render(); }
export function setTab(id) { if (active !== id) { active = id; render(); } }

export function initPanels() {
  const nav = $('#left-tabs');
  for (const t of TABS) {
    nav.append(h('button', { 'data-tab': t.id, title: t.label, onclick: () => { active = t.id; render(); } },
      h('span', { html: icon(t.icon, 20) }), h('span', { class: 'tab-label' }, t.label)));
  }
  pickFiles(MEDIA_ACCEPT, true, (f) => importFiles(f));
  pickFiles(FONT_ACCEPT, true, doFontUpload);
  on('load', render);
  on('project', (e) => { if (!e?.live) renderIfActive('media', 'transitions', 'filters', 'captions'); });
  on('selection', () => renderIfActive('transitions', 'filters'));
  on('fonts', () => renderIfActive('fonts'));
  on('import-files', ({ files, time, trackId }) => importFiles(files, { time, trackId }));
  on('drop-text', ({ preset, time, trackId }) => addText(resolvePreset(preset), { time, trackId }));
}
