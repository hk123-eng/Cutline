// Projects screen: create, open, rename, delete, import/export project files.
import { $, h, icon, api, fmtDur, toast, confirmBox, uid } from './util.js';
import { store, ASPECTS, newProject, loadProject, saveNow, normalizeProject } from './state.js';
import { pause } from './player.js';

let selectedAspect = localStorage.getItem('cutline-aspect') || '16:9';

export async function openProject(id) {
  try {
    let p = await api('/api/projects/' + id); let restored = false;
    const backup = localStorage.getItem('cutline-backup-' + id);
    if (backup) {
      try {
        const b = JSON.parse(backup);
        if ((b.modified || 0) > (p.modified || 0) && await confirmBox('Recover unsaved changes?', 'This project has changes that were not saved last time. Restore them?', 'Restore')) { p = b; restored = true; }
      } catch { /* ignore */ }
      localStorage.removeItem('cutline-backup-' + id);
    }
    loadProject(p);
    if (restored) await api(`/api/projects/${id}`, { method: 'PUT', body: store.project });
    localStorage.setItem('cutline-last', id);
    history.replaceState(null, '', '#p=' + id);
    document.title = p.name + ' – Cutline';
    hideHome();
  } catch (e) {
    toast(e.message, 'error');
    showHome();
  }
}

async function createProject(name) {
  const p = newProject(name || 'Untitled project', selectedAspect);
  await api(`/api/projects/${p.id}`, { method: 'PUT', body: p });
  await openProject(p.id);
}

export function hideHome() { $('#home').classList.remove('open'); }

export async function showHome() {
  pause();
  if (store.project) await saveNow();
  history.replaceState(null, '', location.pathname);
  document.title = 'Cutline';
  const el = $('#home'); el.classList.add('open');
  el.replaceChildren(h('div', { class: 'home-inner' }, h('div', { class: 'muted' }, 'Loading…')));
  let list = [];
  try { list = await api('/api/projects'); } catch (e) { toast(e.message, 'error'); }
  render(el, list);
}

function render(el, list) {
  const nameIn = h('input', { type: 'text', class: 'text-field', placeholder: 'Project name', value: '' });
  nameIn.addEventListener('keydown', (e) => { if (e.key === 'Enter') createProject(nameIn.value.trim()); });
  const aspects = h('div', { class: 'aspect-grid big' }, Object.entries(ASPECTS).map(([k, [w, hh]]) => {
    const s = 34 / Math.max(w, hh);
    const b = h('button', { class: 'aspect-btn' + (k === selectedAspect ? ' active' : ''), title: `${w}×${hh}`, onclick: () => {
      selectedAspect = k; localStorage.setItem('cutline-aspect', k);
      aspects.querySelectorAll('.aspect-btn').forEach((x) => x.classList.toggle('active', x === b));
    } }, h('i', { style: { width: w * s + 'px', height: hh * s + 'px' } }), h('span', {}, k),
    h('small', {}, { '16:9': 'YouTube', '9:16': 'Shorts / Reels', '1:1': 'Square', '4:5': 'Portrait post', '4:3': 'Classic', '21:9': 'Cinema' }[k]));
    return b;
  }));
  const fileIn = h('input', { type: 'file', accept: '.json,application/json', style: { display: 'none' } });
  fileIn.addEventListener('change', async () => {
    const f = fileIn.files[0]; if (!f) return;
    try {
      const data = normalizeProject(JSON.parse(await f.text()));
      if (!data.clips || !data.tracks) throw new Error('Not a Cutline project file');
      if (list.some((x) => x.id === data.id)) data.id = uid('p');
      await api(`/api/projects/${data.id}`, { method: 'PUT', body: data });
      openProject(data.id);
    } catch (e) { toast('Could not open file: ' + e.message, 'error'); }
  });

  const grid = h('div', { class: 'project-grid' });
  for (const pr of list) {
    const card = h('div', { class: 'project-card', onclick: () => openProject(pr.id) },
      h('div', { class: 'project-thumb' }, pr.thumb ? h('img', { src: pr.thumb, alt: '' }) : h('span', { html: icon('film', 30) }),
        h('span', { class: 'project-aspect' }, pr.aspect || '')),
      h('div', { class: 'project-meta' },
        h('div', { class: 'project-name' }, pr.name),
        h('div', { class: 'muted small' }, `${new Date(pr.modified).toLocaleString()} · ${fmtDur(pr.duration)}`)),
      h('div', { class: 'project-actions' },
        h('button', { class: 'icon-btn sm', title: 'Rename', html: icon('text', 14), onclick: async (e) => {
          e.stopPropagation();
          const n = prompt('Rename project', pr.name); if (!n || !n.trim()) return;
          const full = await api('/api/projects/' + pr.id); full.name = n.trim();
          await api('/api/projects/' + pr.id, { method: 'PUT', body: full }); showHome();
        } }),
        h('button', { class: 'icon-btn sm', title: 'Save project file (.json)', html: icon('download', 14), onclick: async (e) => {
          e.stopPropagation();
          const full = await api('/api/projects/' + pr.id);
          const a = h('a', { href: URL.createObjectURL(new Blob([JSON.stringify(full, null, 1)], { type: 'application/json' })), download: `${pr.name}.cutline.json` });
          a.click(); setTimeout(() => URL.revokeObjectURL(a.href), 2000);
        } }),
        h('button', { class: 'icon-btn sm danger', title: 'Delete project', html: icon('trash', 14), onclick: async (e) => {
          e.stopPropagation();
          if (!(await confirmBox('Delete project?', `"${pr.name}" will be deleted permanently. Your original media files on disk are not affected.`, 'Delete'))) return;
          await api('/api/projects/' + pr.id, { method: 'DELETE' }); showHome();
        } })));
    grid.append(card);
  }

  el.replaceChildren(h('div', { class: 'home-inner' },
    h('div', { class: 'home-brand' }, h('span', { class: 'logo', html: icon('logo', 30) }), h('h1', {}, 'Cutline'), h('span', { class: 'muted' }, 'Local video editor')),
    h('section', { class: 'home-new' },
      h('h2', {}, 'New project'),
      aspects,
      h('div', { class: 'home-new-row' }, nameIn,
        h('button', { class: 'btn primary', onclick: () => createProject(nameIn.value.trim()) }, h('span', { html: icon('plus', 16) }), 'Create project'),
        h('button', { class: 'btn', onclick: () => fileIn.click() }, h('span', { html: icon('folder', 16) }), 'Open project file'), fileIn)),
    h('section', {},
      h('h2', {}, `Recent projects ${list.length ? `(${list.length})` : ''}`),
      list.length ? grid : h('p', { class: 'muted' }, 'No projects yet. Create one above.'))));
  setTimeout(() => nameIn.focus(), 50);
}
