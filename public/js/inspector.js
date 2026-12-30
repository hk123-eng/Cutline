// Right-side properties panel for the selected clip (or the project when nothing is selected).
import { $, h, icon, iconBtn, clamp, toast } from './util.js';
import {
  store, on, getClip, getMedia, commit, live, select, ASPECTS, setAspect, separateAudio, maxSourceDuration, MIN_DUR, trackClips, clipEnd,
} from './state.js';
import { FILTERS, TRANSITIONS, TEXT_ANIMS } from './engine.js';
import { SYSTEM_FONTS, customFamilies, weightsFor, hasItalic } from './fonts.js';

let root;
const tabByType = {};
let lastSel = null;

// ---------------------------------------------------------------- control builders
// get/set work on the *current* clip object, looked up by id each time (undo replaces objects).
function slider(label, { get, set, min, max, step = 1, unit = '', toView = (v) => v, fromView = (v) => v, digits = 0 }) {
  const range = h('input', { type: 'range', min, max, step });
  const num = h('input', { type: 'number', class: 'num', min, max, step });
  const show = () => { const v = toView(get()); range.value = v; num.value = (+v).toFixed(digits); };
  const apply = (v, final) => {
    v = clamp(+v, min, max); if (Number.isNaN(v)) return;
    set(fromView(v)); range.value = v; if (document.activeElement !== num) num.value = (+v).toFixed(digits);
    final ? commit('inspector') : live('inspector');
  };
  range.addEventListener('input', () => apply(range.value, false));
  range.addEventListener('change', () => apply(range.value, true));
  num.addEventListener('change', () => apply(num.value, true));
  show();
  return h('div', { class: 'prop-row' }, h('label', {}, label), range, h('span', { class: 'num-wrap' }, num, unit ? h('span', { class: 'unit' }, unit) : null));
}
function selectRow(label, options, { get, set }) {
  const sel = h('select', {}, options.map(([v, t]) => h('option', { value: v }, t)));
  sel.value = String(get());
  sel.addEventListener('change', () => { set(sel.value); commit('inspector-rebuild'); });
  return h('div', { class: 'prop-row' }, h('label', {}, label), sel);
}
function colorRow(label, { get, set }) {
  const inp = h('input', { type: 'color', value: get() });
  inp.addEventListener('input', () => { set(inp.value); live('inspector'); });
  inp.addEventListener('change', () => { set(inp.value); commit('inspector'); });
  return h('div', { class: 'prop-row' }, h('label', {}, label), h('div', { class: 'color-wrap' }, inp, h('span', { class: 'muted small' }, get())));
}
function toggleRow(label, { get, set }, rebuild = true) {
  const sw = h('button', { class: 'switch' + (get() ? ' on' : ''), role: 'switch', 'aria-checked': String(!!get()),
    onclick: () => { set(!get()); commit(rebuild ? 'inspector-rebuild' : 'inspector'); sw.classList.toggle('on', !!get()); } }, h('i'));
  return h('div', { class: 'prop-row' }, h('label', {}, label), sw);
}
function section(title, ...rows) {
  return h('div', { class: 'insp-section' }, title ? h('div', { class: 'insp-title' }, title) : null, rows);
}
function segmented(options, value, onPick) {
  return h('div', { class: 'segmented' }, options.map(([v, label, ic]) =>
    h('button', { class: v === value ? 'active' : '', title: typeof label === 'string' ? label : '', onclick: () => onPick(v) },
      ic ? h('span', { html: icon(ic, 15) }) : null, ic ? null : label)));
}

// ---------------------------------------------------------------- property groups
const C = () => getClip(store.selected);

function transformSection(c) {
  const p = store.project;
  return section('Position & size',
    slider('Scale', { get: () => C().scale, set: (v) => { C().scale = v; }, min: 5, max: 500, unit: '%', toView: (v) => Math.round(v * 100), fromView: (v) => v / 100 }),
    slider('X', { get: () => C().x, set: (v) => { C().x = v; }, min: -p.width, max: p.width, unit: 'px' }),
    slider('Y', { get: () => C().y, set: (v) => { C().y = v; }, min: -p.height, max: p.height, unit: 'px' }),
    slider('Rotation', { get: () => C().rotation, set: (v) => { C().rotation = v; }, min: -180, max: 180, unit: '°' }),
    slider('Opacity', { get: () => C().opacity, set: (v) => { C().opacity = v; }, min: 0, max: 100, unit: '%', toView: (v) => Math.round(v * 100), fromView: (v) => v / 100 }),
    h('div', { class: 'btn-row' },
      c.type !== 'text' ? h('button', { class: 'btn sm' + (c.flipH ? ' active' : ''), onclick: () => { C().flipH = !C().flipH; commit('inspector-rebuild'); } }, h('span', { html: icon('flipH', 14) }), 'Flip H') : null,
      c.type !== 'text' ? h('button', { class: 'btn sm' + (c.flipV ? ' active' : ''), onclick: () => { C().flipV = !C().flipV; commit('inspector-rebuild'); } }, h('span', { html: icon('flipV', 14) }), 'Flip V') : null,
      h('button', { class: 'btn sm', onclick: () => { Object.assign(C(), { x: 0, y: 0, scale: 1, rotation: 0, opacity: 1, flipH: false, flipV: false }); commit('inspector-rebuild'); } }, h('span', { html: icon('reset', 14) }), 'Reset')));
}

function cropSection() {
  const cs = (k, label) => slider(label, { get: () => C().crop[k], set: (v) => { C().crop[k] = v; }, min: 0, max: 45, unit: '%', toView: (v) => Math.round(v * 100), fromView: (v) => v / 100 });
  return section('Crop', cs('l', 'Left'), cs('r', 'Right'), cs('t', 'Top'), cs('b', 'Bottom'),
    h('div', { class: 'btn-row' }, h('button', { class: 'btn sm', onclick: () => { C().crop = { l: 0, t: 0, r: 0, b: 0 }; commit('inspector-rebuild'); } }, 'Reset crop')));
}

function adjustSection() {
  const a = (k, label) => slider(label, { get: () => C().adjust[k], set: (v) => { C().adjust[k] = v; }, min: -100, max: 100 });
  return [
    section('Filter', selectRow('Preset', Object.entries(FILTERS).map(([k, f]) => [k, f.name]), { get: () => C().filter, set: (v) => { C().filter = v; } })),
    section('Adjust', a('brightness', 'Brightness'), a('contrast', 'Contrast'), a('saturation', 'Saturation'), a('temperature', 'Temperature'),
      h('div', { class: 'btn-row' }, h('button', { class: 'btn sm', onclick: () => { C().adjust = { brightness: 0, contrast: 0, saturation: 0, temperature: 0 }; C().filter = 'none'; commit('inspector-rebuild'); } }, 'Reset all'))),
  ];
}

function speedSection(c) {
  const presets = [0.25, 0.5, 1, 1.5, 2, 3, 4];
  const setSpeed = (s) => {
    const cl = C(); const srcDur = cl.duration * cl.speed;
    let newDur = srcDur / s;
    const maxDur = (maxSourceDuration(cl) - cl.in) / s;
    newDur = Math.max(MIN_DUR, Math.min(newDur, maxDur));
    // Don't run into the next clip on the same track.
    const next = trackClips(cl.trackId).find((x) => x.id !== cl.id && x.start >= clipEnd(cl) - 1e-4);
    if (next) newDur = Math.min(newDur, next.start - cl.start);
    cl.speed = s; cl.duration = newDur;
  };
  return section('Speed',
    h('div', { class: 'chip-row' }, presets.map((s) => h('button', { class: 'chip' + (Math.abs(c.speed - s) < 1e-3 ? ' active' : ''), onclick: () => { setSpeed(s); commit('inspector-rebuild'); } }, s + '×'))),
    slider('Custom', { get: () => C().speed, set: setSpeed, min: 0.25, max: 4, step: 0.05, unit: '×', digits: 2 }),
    h('p', { class: 'muted small' }, 'Changing speed changes the clip length. Audio keeps its pitch.'));
}

function audioSection(c) {
  const m = getMedia(c.mediaId);
  const rows = [
    slider('Volume', { get: () => C().volume, set: (v) => { C().volume = v; }, min: 0, max: 200, unit: '%', toView: (v) => Math.round(v * 100), fromView: (v) => v / 100 }),
    toggleRow('Mute clip', { get: () => C().muted, set: (v) => { C().muted = v; } }),
    slider('Fade in', { get: () => C().fadeIn, set: (v) => { C().fadeIn = v; }, min: 0, max: Math.min(10, c.duration / 2), step: 0.1, unit: 's', digits: 1 }),
    slider('Fade out', { get: () => C().fadeOut, set: (v) => { C().fadeOut = v; }, min: 0, max: Math.min(10, c.duration / 2), step: 0.1, unit: 's', digits: 1 }),
  ];
  if (c.type === 'video' && m?.hasAudio && !c.muted) {
    rows.push(h('div', { class: 'btn-row' }, h('button', { class: 'btn sm', onclick: () => { if (separateAudio(c.id)) toast('Audio moved to its own track'); } }, h('span', { html: icon('detach', 14) }), 'Separate audio')));
  }
  if (c.type === 'video' && !m?.hasAudio) return section('Audio', h('p', { class: 'muted small' }, 'This video has no audio track.'));
  return section('Audio', ...rows);
}

function transitionSection(c) {
  return section('Transition in',
    selectRow('Type', TRANSITIONS.map((t) => [t.id, t.name]), { get: () => C().transition?.type || 'none', set: (v) => { C().transition = v === 'none' ? null : { type: v, duration: C().transition?.duration || Math.min(0.6, C().duration) }; } }),
    c.transition ? slider('Duration', { get: () => C().transition.duration, set: (v) => { C().transition.duration = v; }, min: 0.1, max: Math.max(0.1, Math.min(3, c.duration)), step: 0.1, unit: 's', digits: 1 }) : null,
    h('p', { class: 'muted small' }, 'Plays at the start of this clip, blending from the clip just before it on the same track.'));
}

function fontOptions() {
  const custom = customFamilies().map((f) => f.name);
  const groups = [];
  if (custom.length) groups.push(h('optgroup', { label: 'Your fonts' }, custom.map((n) => h('option', { value: n }, n))));
  groups.push(h('optgroup', { label: 'Built-in' }, SYSTEM_FONTS.map((n) => h('option', { value: n }, n))));
  return groups;
}

function textSections(c) {
  const T = () => C().text;
  const ta = h('textarea', { class: 'text-input', rows: 3, value: c.text.content, spellcheck: false });
  ta.addEventListener('input', () => { T().content = ta.value; live('inspector'); });
  ta.addEventListener('change', () => { T().content = ta.value; commit('inspector'); });

  const fontSel = h('select', {}, fontOptions());
  if (![...fontSel.options].some((o) => o.value === c.text.font)) fontSel.prepend(h('option', { value: c.text.font }, c.text.font + ' (missing)'));
  fontSel.value = c.text.font;
  fontSel.addEventListener('change', () => {
    T().font = fontSel.value;
    const ws = weightsFor(fontSel.value);
    if (!ws.includes(+T().weight)) T().weight = ws.reduce((a, b) => (Math.abs(b - 400) < Math.abs(a - 400) ? b : a), ws[0]);
    commit('inspector-rebuild');
  });
  const weights = weightsFor(c.text.font);
  const wNames = { 100: 'Thin', 200: 'Extra light', 300: 'Light', 400: 'Regular', 500: 'Medium', 600: 'Semibold', 700: 'Bold', 800: 'Extra bold', 900: 'Black' };
  const wList = [...new Set([...weights, +c.text.weight])].sort((a, b) => a - b);

  return [
    section('Text', ta),
    section('Font',
      h('div', { class: 'prop-row' }, h('label', {}, 'Font'), fontSel),
      selectRow('Weight', wList.map((w) => [String(w), `${wNames[w] || w} (${w})`]), { get: () => C().text.weight, set: (v) => { T().weight = +v; } }),
      slider('Size', { get: () => T().size, set: (v) => { T().size = v; }, min: 8, max: 400, unit: 'px' }),
      colorRow('Color', { get: () => T().color, set: (v) => { T().color = v; } }),
      h('div', { class: 'prop-row' }, h('label', {}, 'Style'),
        h('div', { class: 'seg-wrap' },
          segmented([['left', 'Left'], ['center', 'Center'], ['right', 'Right']], c.text.align, (v) => { T().align = v; commit('inspector-rebuild'); }),
          hasItalic(c.text.font) ? h('button', { class: 'btn sm italic-btn' + (c.text.italic ? ' active' : ''), title: 'Italic', onclick: () => { T().italic = !T().italic; commit('inspector-rebuild'); } }, h('i', {}, 'I')) : null)),
      slider('Line height', { get: () => T().lineHeight, set: (v) => { T().lineHeight = v; }, min: 0.8, max: 3, step: 0.05, digits: 2 }),
      slider('Spacing', { get: () => T().letterSpacing, set: (v) => { T().letterSpacing = v; }, min: -10, max: 60, unit: 'px' })),
    section('Outline', toggleRow('Outline', { get: () => T().outline, set: (v) => { T().outline = v; } }),
      c.text.outline ? colorRow('Color', { get: () => T().outlineColor, set: (v) => { T().outlineColor = v; } }) : null,
      c.text.outline ? slider('Width', { get: () => T().outlineWidth, set: (v) => { T().outlineWidth = v; }, min: 1, max: 40, unit: 'px' }) : null),
    section('Shadow / glow', toggleRow('Shadow', { get: () => T().shadow, set: (v) => { T().shadow = v; } }),
      c.text.shadow ? colorRow('Color', { get: () => T().shadowColor, set: (v) => { T().shadowColor = v; } }) : null,
      c.text.shadow ? slider('Blur', { get: () => T().shadowBlur, set: (v) => { T().shadowBlur = v; }, min: 0, max: 100, unit: 'px' }) : null),
    section('Background', toggleRow('Background box', { get: () => T().bg, set: (v) => { T().bg = v; } }),
      c.text.bg ? colorRow('Color', { get: () => T().bgColor, set: (v) => { T().bgColor = v; } }) : null,
      c.text.bg ? slider('Opacity', { get: () => T().bgOpacity, set: (v) => { T().bgOpacity = v; }, min: 0, max: 100, unit: '%', toView: (v) => Math.round(v * 100), fromView: (v) => v / 100 }) : null,
      c.text.bg ? slider('Corners', { get: () => T().bgRadius, set: (v) => { T().bgRadius = v; }, min: 0, max: 100, unit: 'px' }) : null),
  ];
}

function animSection(c) {
  return section('Animation',
    selectRow('In', TEXT_ANIMS, { get: () => C().text.animIn, set: (v) => { C().text.animIn = v; } }),
    c.text.animIn !== 'none' ? slider('In length', { get: () => C().text.animInDur, set: (v) => { C().text.animInDur = v; }, min: 0.1, max: 3, step: 0.1, unit: 's', digits: 1 }) : null,
    selectRow('Out', TEXT_ANIMS.filter(([k]) => k !== 'typewriter'), { get: () => C().text.animOut, set: (v) => { C().text.animOut = v; } }),
    c.text.animOut !== 'none' ? slider('Out length', { get: () => C().text.animOutDur, set: (v) => { C().text.animOutDur = v; }, min: 0.1, max: 3, step: 0.1, unit: 's', digits: 1 }) : null);
}

function projectPanel() {
  const p = store.project;
  const name = h('input', { type: 'text', value: p.name, class: 'text-field' });
  name.addEventListener('change', () => { p.name = name.value.trim() || 'Untitled project'; commit('rename'); });
  return [
    h('div', { class: 'insp-head' }, h('h3', {}, 'Project'), h('span', { class: 'muted small' }, 'Select a clip to edit it')),
    section('Name', name),
    section('Canvas',
      h('div', { class: 'aspect-grid' }, Object.entries(ASPECTS).map(([k, [w, hh]]) => {
        const s = 26 / Math.max(w, hh);
        return h('button', { class: 'aspect-btn' + (p.aspect === k ? ' active' : ''), onclick: () => setAspect(k), title: `${w}×${hh}` },
          h('i', { style: { width: w * s + 'px', height: hh * s + 'px' } }), h('span', {}, k));
      })),
      h('p', { class: 'muted small' }, `${p.width} × ${p.height} px`)),
    section('Background',
      h('div', { class: 'seg-wrap' }, segmented([['blur', 'Blur'], ['black', 'Black'], ['color', 'Colour']], p.background.type, (v) => { p.background.type = v; commit('inspector-rebuild'); })),
      p.background.type === 'color' ? colorRow('Colour', { get: () => p.background.color, set: (v) => { p.background.color = v; } }) : null,
      h('p', { class: 'muted small' }, 'Fills empty space around the main track, for example a horizontal video in a 9:16 project.')),
    section('Playback',
      selectRow('Frame rate', [['24', '24 fps'], ['25', '25 fps'], ['30', '30 fps'], ['50', '50 fps'], ['60', '60 fps']], { get: () => p.fps, set: (v) => { p.fps = +v; } }),
      slider('Master volume', { get: () => p.masterVolume, set: (v) => { p.masterVolume = v; }, min: 0, max: 200, unit: '%', toView: (v) => Math.round(v * 100), fromView: (v) => v / 100 })),
  ];
}

// ---------------------------------------------------------------- shell
function tabsFor(c) {
  const m = getMedia(c.mediaId);
  if (c.type === 'text') return [['text', 'Text'], ['anim', 'Animation'], ['position', 'Position'], ['transition', 'Transition']];
  if (c.type === 'audio') return [['audio', 'Audio'], ['speed', 'Speed']];
  const t = [['video', c.type === 'image' ? 'Photo' : 'Video'], ['adjust', 'Adjust']];
  if (c.type === 'video') { t.push(['speed', 'Speed']); if (m?.hasAudio) t.push(['audio', 'Audio']); }
  t.push(['transition', 'Transition']);
  return t;
}

function render() {
  if (!root) return;
  const scroll = root.scrollTop;
  root.textContent = '';
  if (!store.project) return;
  const c = getClip(store.selected);
  if (!c) { root.append(...projectPanel()); return; }
  const m = getMedia(c.mediaId);
  const tabs = tabsFor(c);
  let tab = tabByType[c.type];
  if (!tabs.some(([k]) => k === tab)) tab = tabs[0][0];
  tabByType[c.type] = tab;
  const typeName = { video: 'Video', image: 'Photo', audio: 'Audio', text: 'Text' }[c.type];
  root.append(h('div', { class: 'insp-head' },
    h('h3', {}, typeName), h('span', { class: 'muted small ellipsis', title: m?.name || '' }, m?.name || ''),
    iconBtn('x', 'Deselect (Esc)', () => select(null), 'sm')));
  root.append(h('div', { class: 'insp-tabs' }, tabs.map(([k, label]) =>
    h('button', { class: k === tab ? 'active' : '', onclick: () => { tabByType[c.type] = k; root.scrollTop = 0; render(); } }, label))));
  const body = h('div', { class: 'insp-body' });
  const add = (x) => body.append(...[x].flat().filter(Boolean));
  switch (tab) {
    case 'video': add(transformSection(c)); add(cropSection()); break;
    case 'adjust': add(adjustSection()); break;
    case 'speed': add(speedSection(c)); break;
    case 'audio': add(audioSection(c)); break;
    case 'transition': add(transitionSection(c)); break;
    case 'text': add(textSections(c)); break;
    case 'anim': add(animSection(c)); break;
    case 'position': add(transformSection(c)); break;
  }
  root.append(body);
  if (store.selected === lastSel) root.scrollTop = scroll;
  lastSel = store.selected;
}

export function initInspector() {
  root = $('#inspector');
  on('load', render);
  on('selection', render);
  on('fonts', () => { const c = getClip(store.selected); if (!c || c.type === 'text') render(); });
  on('project', (e) => {
    if (e?.live) return;
    // Plain value edits from this panel don't need a rebuild (keeps focus in inputs).
    if (e?.source === 'inspector') return;
    render();
  });
}
