// App bootstrap: top bar, player controls, keyboard shortcuts, panel splitter, routing.
import { $, h, icon, iconBtn, modal, toast } from './util.js';
import {
  store, on, emit, commit, undo, redo, canUndo, canRedo, select, getClip, deleteClip, duplicateClip, copyClip, pasteClip,
  splitAtPlayhead, separateAudio, projectDuration, saveNow, ASPECTS, setAspect,
} from './state.js';
import { initPlayer, togglePlay, step, seek, pause } from './player.js';
import { initTimeline, setZoom, zoomToFit } from './timeline.js';
import { initPanels, importFiles } from './panels.js';
import { initInspector } from './inspector.js';
import { loadFonts } from './fonts.js';
import { openExport } from './exporter.js';
import { showHome, openProject } from './home.js';

function initTopbar() {
  const left = $('.tb-left'), right = $('.tb-right');
  const nameIn = h('input', { id: 'project-name', class: 'name-input', spellcheck: false, title: 'Project name' });
  nameIn.addEventListener('change', () => { if (!store.project) return; store.project.name = nameIn.value.trim() || 'Untitled project'; document.title = store.project.name + ' – Cutline'; commit('rename'); });
  nameIn.addEventListener('keydown', (e) => { if (e.key === 'Enter') nameIn.blur(); });
  const saveEl = h('span', { id: 'save-status', class: 'save-status' });
  left.append(
    iconBtn('home', 'All projects', () => showHome()),
    h('div', { class: 'brand' }, h('span', { html: icon('logo', 20) }), 'Cutline'),
    nameIn, saveEl);
  right.append(
    iconBtn('undo', 'Undo (Ctrl+Z)', undo, 'top-undo'), iconBtn('redo', 'Redo (Ctrl+Y)', redo, 'top-redo'),
    iconBtn('keyboard', 'Keyboard shortcuts (?)', showShortcuts),
    h('button', { class: 'btn primary export-btn', onclick: openExport }, h('span', { html: icon('download', 16) }), 'Export'));
  const labels = { saved: 'All changes saved', saving: 'Saving…', unsaved: 'Unsaved changes', error: 'Could not save. Is the server running?' };
  on('save', (s) => { saveEl.textContent = labels[s] || ''; saveEl.className = 'save-status ' + s; });
  on('load', () => { nameIn.value = store.project.name; saveEl.textContent = labels.saved; saveEl.className = 'save-status saved'; });
  on('project', (e) => { if (!e?.live && store.project && document.activeElement !== nameIn) nameIn.value = store.project.name; });
  const hist = () => { $('.top-undo').disabled = !canUndo(); $('.top-redo').disabled = !canRedo(); };
  on('history', hist);
}

function initPlayerBar() {
  const bar = $('#player-bar');
  const playBtn = h('button', { class: 'play-btn', title: 'Play / pause (Space)', onclick: togglePlay, html: icon('play', 20) });
  const timeEl = h('span', { class: 'pb-time' }, '00:00:00');
  const durEl = h('span', { class: 'pb-dur muted' }, '00:00:00');
  const aspectSel = h('select', { class: 'pb-aspect', title: 'Canvas aspect ratio' }, Object.keys(ASPECTS).map((k) => h('option', { value: k }, k)));
  aspectSel.addEventListener('change', () => setAspect(aspectSel.value));
  bar.append(
    h('div', { class: 'pb-left' }, timeEl, h('span', { class: 'muted' }, ' / '), durEl),
    h('div', { class: 'pb-center' },
      iconBtn('stepBack', 'Previous frame (←)', () => step(-1)), playBtn, iconBtn('stepFwd', 'Next frame (→)', () => step(1))),
    h('div', { class: 'pb-right' }, aspectSel,
      iconBtn('fullscreen', 'Full screen preview (F)', toggleFullscreen)));
  const fmt = (t) => { const fps = store.project?.fps || 30; const m = Math.floor(t / 60), s = Math.floor(t % 60), f = Math.floor((t % 1) * fps + 1e-6); return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}:${String(f).padStart(2, '0')}`; };
  on('time', () => { timeEl.textContent = fmt(store.time); });
  on('project', (e) => { if (!store.project) return; durEl.textContent = fmt(projectDuration()); if (!e?.live) aspectSel.value = store.project.aspect; });
  on('playstate', () => { playBtn.innerHTML = icon(store.playing ? 'pause' : 'play', 20); });
}

function toggleFullscreen() {
  const el = $('#preview-area');
  if (document.fullscreenElement) document.exitFullscreen(); else el.requestFullscreen?.();
}

const SHORTCUTS = [
  ['Space', 'Play / pause'], ['← / →', 'Previous / next frame'], ['Shift + ← / →', 'Back / forward 1 second'],
  ['Home / End', 'Go to start / end'], ['S', 'Split at playhead'], ['Delete', 'Delete selected clip'],
  ['Shift + Delete', 'Delete and close the gap'], ['Ctrl + D', 'Duplicate clip'], ['Ctrl + C / V', 'Copy / paste clip'],
  ['Ctrl + Z / Ctrl + Y', 'Undo / redo'], ['Ctrl + S', 'Save now'], ['Ctrl + E', 'Export'], ['+ / -', 'Zoom timeline'],
  ['Ctrl + scroll', 'Zoom timeline at cursor'], ['Z', 'Zoom timeline to fit'], ['N', 'Snapping on/off'], ['F', 'Full screen preview'], ['Esc', 'Deselect'],
];
function showShortcuts() {
  modal({ title: 'Keyboard shortcuts', body: h('div', { class: 'shortcut-list' }, SHORTCUTS.map(([k, d]) => h('div', { class: 'shortcut' }, h('kbd', {}, k), h('span', {}, d)))) });
}

function initKeyboard() {
  document.addEventListener('keydown', (e) => {
    if (!store.project || $('#home').classList.contains('open') || $('#modal-root').children.length) return;
    const tag = document.activeElement?.tagName;
    const typing = ['INPUT', 'TEXTAREA', 'SELECT'].includes(tag) && !(tag === 'INPUT' && ['range', 'color', 'checkbox'].includes(document.activeElement.type));
    const ctrl = e.ctrlKey || e.metaKey;
    const k = e.key;
    if (ctrl && k.toLowerCase() === 's') { e.preventDefault(); saveNow().then(() => toast('Saved')); return; }
    if (ctrl && k.toLowerCase() === 'e') { e.preventDefault(); openExport(); return; }
    if (typing) return;
    const sel = store.selected;
    const fps = store.project.fps || 30;
    let handled = true;
    if (ctrl && k.toLowerCase() === 'z' && !e.shiftKey) undo();
    else if (ctrl && (k.toLowerCase() === 'y' || (k.toLowerCase() === 'z' && e.shiftKey))) redo();
    else if (ctrl && k.toLowerCase() === 'd') { if (sel) duplicateClip(sel); }
    else if (ctrl && k.toLowerCase() === 'c') { if (sel && copyClip(sel)) toast('Clip copied'); }
    else if (ctrl && k.toLowerCase() === 'v') { if (!pasteClip()) handled = false; }
    else if (ctrl) handled = false;
    else if (k === ' ') togglePlay();
    else if (k === 'ArrowLeft') { pause(); seek(e.shiftKey ? store.time - 1 : Math.round(store.time * fps - 1) / fps); }
    else if (k === 'ArrowRight') { pause(); seek(e.shiftKey ? store.time + 1 : Math.round(store.time * fps + 1) / fps); }
    else if (k === 'Home') { pause(); seek(0); }
    else if (k === 'End') { pause(); seek(projectDuration()); }
    else if (k === 's' || k === 'S') { if (!splitAtPlayhead()) toast('Move the playhead over a clip to split it'); }
    else if (k === 'Delete' || k === 'Backspace') { if (sel) deleteClip(sel, e.shiftKey); }
    else if (k === '+' || k === '=') setZoom(store.pps * 1.4);
    else if (k === '-' || k === '_') setZoom(store.pps / 1.4);
    else if (k === 'z' || k === 'Z') zoomToFit();
    else if (k === 'n' || k === 'N') { store.snap = !store.snap; toast('Snapping ' + (store.snap ? 'on' : 'off')); emit('history'); }
    else if (k === 'f' || k === 'F') toggleFullscreen();
    else if (k === 'Escape') select(null);
    else if (k === '?') showShortcuts();
    else handled = false;
    if (handled) e.preventDefault();
  });
}

function initSplitter() {
  const app = $('#app'); const split = $('#h-split');
  const saved = +localStorage.getItem('cutline-tl-h');
  if (saved) app.style.setProperty('--tl-h', saved + 'px');
  split.addEventListener('pointerdown', (e) => {
    split.setPointerCapture(e.pointerId);
    const mv = (ev) => {
      const hgt = Math.min(window.innerHeight - 260, Math.max(170, window.innerHeight - ev.clientY - 3));
      app.style.setProperty('--tl-h', hgt + 'px');
    };
    const up = () => {
      split.removeEventListener('pointermove', mv); split.removeEventListener('pointerup', up);
      localStorage.setItem('cutline-tl-h', parseInt(getComputedStyle(app).getPropertyValue('--tl-h')) || 300);
    };
    split.addEventListener('pointermove', mv); split.addEventListener('pointerup', up);
  });
}

function initGlobalDrop() {
  // Files dropped anywhere outside the timeline/panels go to the media library.
  window.addEventListener('dragover', (e) => { if ([...e.dataTransfer.types].includes('Files')) e.preventDefault(); });
  window.addEventListener('drop', (e) => {
    if (!e.dataTransfer.files.length) return;
    e.preventDefault();
    if (store.project && !$('#home').classList.contains('open')) importFiles(e.dataTransfer.files);
  });
}

async function boot() {
  initTopbar(); initPlayerBar(); initPlayer(); initTimeline(); initPanels(); initInspector();
  initKeyboard(); initSplitter(); initGlobalDrop();
  await loadFonts();
  const id = new URLSearchParams(location.hash.slice(1)).get('p');
  if (id) openProject(id); else showHome();
}
boot();
