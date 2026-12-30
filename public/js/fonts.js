// Font library: built-in Windows fonts plus fonts the user uploads (single files or .zip families).
import { api } from './util.js';
import { emit } from './state.js';
import { fontString } from './engine.js';

export const SYSTEM_FONTS = [
  'Arial', 'Arial Black', 'Bahnschrift', 'Calibri', 'Cambria', 'Candara', 'Comic Sans MS', 'Consolas', 'Constantia',
  'Corbel', 'Courier New', 'Franklin Gothic Medium', 'Gabriola', 'Georgia', 'Impact', 'Ink Free', 'Lucida Console',
  'Nirmala UI', 'Palatino Linotype', 'Segoe Print', 'Segoe Script', 'Segoe UI', 'Sitka Text', 'Tahoma',
  'Times New Roman', 'Trebuchet MS', 'Verdana',
];

let faces = [];
const registered = new Set();

function register(f) {
  if (registered.has(f.id)) return;
  registered.add(f.id);
  const weight = f.weightRange ? `${Math.round(f.weightRange[0])} ${Math.round(f.weightRange[1])}` : String(f.weight || 400);
  try {
    const ff = new FontFace(f.family, `url(${f.url})`, { weight, style: f.italic ? 'italic' : 'normal' });
    document.fonts.add(ff);
    ff.load().then(() => emit('fonts')).catch((e) => console.warn('Font failed to load', f.family, e));
  } catch (e) { console.warn(e); }
}

export async function loadFonts() {
  try { faces = await api('/api/fonts'); } catch { faces = []; }
  faces.forEach(register);
  emit('fonts');
}

export function customFamilies() {
  const map = new Map();
  for (const f of faces) { if (!map.has(f.family)) map.set(f.family, []); map.get(f.family).push(f); }
  return [...map.entries()].map(([name, list]) => ({ name, faces: list })).sort((a, b) => a.name.localeCompare(b.name));
}

export function isCustom(family) { return faces.some((f) => f.family === family); }

export function weightsFor(family) {
  const list = faces.filter((f) => f.family === family);
  if (!list.length) return [400, 700];
  const set = new Set();
  for (const f of list) {
    if (f.weightRange) { for (let w = 100; w <= 900; w += 100) if (w >= f.weightRange[0] && w <= f.weightRange[1]) set.add(w); }
    else set.add(f.weight || 400);
  }
  return [...set].sort((a, b) => a - b);
}

export function hasItalic(family) {
  const list = faces.filter((f) => f.family === family);
  return !list.length || list.some((f) => f.italic);
}

export async function uploadFonts(files) {
  const added = [];
  for (const file of files) {
    const res = await api('/api/fonts', { method: 'POST', raw: file, headers: { 'x-filename': encodeURIComponent(file.name) } });
    added.push(...res.added);
  }
  for (const f of added) if (!faces.some((x) => x.id === f.id)) faces.push(f);
  added.forEach(register);
  emit('fonts');
  return added;
}

export async function deleteFamily(name) {
  await api('/api/fonts/' + encodeURIComponent(name), { method: 'DELETE' });
  faces = faces.filter((f) => f.family !== name);
  for (const ff of [...document.fonts]) if (ff.family.replace(/"/g, '') === name) document.fonts.delete(ff);
  emit('fonts');
}

// Make sure every font used by text clips is loaded before exporting frames.
export async function ensureProjectFonts(project) {
  const jobs = [];
  for (const c of project.clips) if (c.type === 'text' && c.text) jobs.push(document.fonts.load(fontString(c.text, 40), c.text.content || 'A'));
  await Promise.allSettled(jobs);
  await document.fonts.ready;
}
