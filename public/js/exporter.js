// Export: renders every frame with the same compositor as the preview and streams JPEG frames
// to the local server, which encodes them with FFmpeg (H.264 + AAC) into an MP4.
import { h, icon, api, modal, toast, fmtDur, fmtBytes } from './util.js';
import { store, getMedia, projectDuration } from './state.js';
import { Renderer, videoClipsNeeded, srcTimeOf } from './engine.js';
import { pause, getImage } from './player.js';
import { ensureProjectFonts } from './fonts.js';

const RES = [[720, '720p HD'], [1080, '1080p Full HD'], [1440, '1440p 2K'], [2160, '2160p 4K']];
let config = null;
const prefs = JSON.parse(localStorage.getItem('cutline-export') || '{}');

function dims(p, short) {
  const even = (n) => Math.max(2, Math.round(n / 2) * 2);
  if (p.width >= p.height) return [even((short * p.width) / p.height), even(short)];
  return [even(short), even((short * p.height) / p.width)];
}

export async function openExport() {
  const p = store.project; if (!p) return;
  pause();
  const duration = projectDuration();
  if (duration <= 0) return toast('Add something to the timeline first');
  if (!config) { try { config = await api('/api/config'); } catch { config = { exportDir: '' } } }

  const name = h('input', { type: 'text', class: 'text-field', value: p.name });
  const format = h('select', {}, h('option', { value: 'mp4' }, 'Video (MP4, H.264)'), h('option', { value: 'mp3' }, 'Audio only (MP3)'));
  const res = h('select', {}, RES.map(([v, l]) => h('option', { value: v }, l)));
  res.value = String(prefs.res || 1080);
  const fps = h('select', {}, [24, 25, 30, 50, 60].map((f) => h('option', { value: f }, f + ' fps')));
  fps.value = String(p.fps || 30);
  const quality = h('select', {}, h('option', { value: 'standard' }, 'Standard (smaller file)'), h('option', { value: 'high' }, 'High (recommended)'), h('option', { value: 'best' }, 'Best (large file, slower)'));
  quality.value = prefs.quality || 'high';
  const dir = h('input', { type: 'text', class: 'text-field', value: prefs.dir || config.exportDir, spellcheck: false });
  const info = h('p', { class: 'muted small' });
  const videoRows = h('div', {},
    row('Resolution', res), row('Frame rate', fps), row('Quality', quality));
  const upd = () => {
    const [w, hh] = dims(p, +res.value);
    videoRows.style.display = format.value === 'mp4' ? '' : 'none';
    info.textContent = format.value === 'mp4' ? `${w} × ${hh} · ${fmtDur(duration)} · ${Math.ceil(duration * +fps.value)} frames` : `${fmtDur(duration)} of audio · 320 kbps`;
  };
  [format, res, fps].forEach((x) => x.addEventListener('change', upd));
  upd();

  const body = h('div', { class: 'export-form' },
    row('File name', name), row('Format', format), videoRows, row('Save to folder', dir), info);
  const m = modal({
    title: 'Export', body,
    actions: [
      { label: 'Cancel' },
      { label: 'Export', primary: true, onClick: () => {
        const settings = { name: name.value.trim() || p.name, format: format.value, res: +res.value, fps: +fps.value, quality: quality.value, dir: dir.value.trim() };
        Object.assign(prefs, { res: settings.res, quality: settings.quality, dir: settings.dir });
        localStorage.setItem('cutline-export', JSON.stringify(prefs));
        runExport(m, settings);
      } },
    ],
  });
}

function row(label, control) { return h('div', { class: 'prop-row wide' }, h('label', {}, label), control); }

async function runExport(m, s) {
  const p = JSON.parse(JSON.stringify(store.project));
  const duration = projectDuration(p);
  const bar = h('i'); const status = h('div', { class: 'export-status' }, 'Preparing…');
  const detail = h('div', { class: 'muted small' });
  let cancelled = false; let jobId = null;
  const cancelBtn = h('button', { class: 'btn', onclick: async () => {
    cancelled = true; cancelBtn.disabled = true; status.textContent = 'Cancelling…';
  } }, 'Cancel export');
  m.box.querySelector('.modal-body').replaceChildren(h('div', { class: 'export-progress' }, status, h('div', { class: 'progress' }, bar), detail));
  m.foot.replaceChildren(cancelBtn);

  try {
    let result;
    if (s.format === 'mp3') {
      status.textContent = 'Mixing audio…'; bar.style.width = '50%';
      result = await api('/api/export-audio', { method: 'POST', body: { project: p, duration, name: s.name, outDir: s.dir } });
    } else {
      result = await exportVideo(p, duration, s, {
        onStart: (id) => { jobId = id; },
        isCancelled: () => cancelled,
        onProgress: (n, total, eta) => {
          bar.style.width = ((n / total) * 100).toFixed(1) + '%';
          status.textContent = `Rendering frame ${n} of ${total}`;
          detail.textContent = eta != null ? `About ${fmtDur(eta)} left` : '';
        },
        onFinishing: () => { status.textContent = 'Finishing the file…'; detail.textContent = ''; },
      });
    }
    if (!result) {
      if (jobId) await api(`/api/export/${jobId}/cancel`, { method: 'POST' }).catch(() => {});
      m.close(); toast('Export cancelled'); return;
    }
    bar.style.width = '100%';
    status.textContent = 'Export complete';
    detail.replaceChildren(h('div', { class: 'export-path' }, result.path), h('div', {}, fmtBytes(result.size)));
    m.foot.replaceChildren(
      h('button', { class: 'btn', onclick: () => api('/api/reveal', { method: 'POST', body: { path: result.path } }) }, h('span', { html: icon('folder', 15) }), 'Show in folder'),
      h('button', { class: 'btn', onclick: () => api('/api/open', { method: 'POST', body: { path: result.path } }) }, h('span', { html: icon('play', 15) }), s.format === 'mp3' ? 'Play audio' : 'Play video'),
      h('button', { class: 'btn primary', onclick: m.close }, 'Done'));
  } catch (e) {
    console.error(e);
    if (jobId) api(`/api/export/${jobId}/cancel`, { method: 'POST' }).catch(() => {});
    status.textContent = 'Export failed';
    detail.textContent = e.message;
    m.foot.replaceChildren(h('button', { class: 'btn primary', onclick: m.close }, 'Close'));
  }
}

function waitEvent(el, ev, ms = 8000) {
  return new Promise((resolve) => {
    const done = () => { el.removeEventListener(ev, done); clearTimeout(t); resolve(); };
    const t = setTimeout(done, ms);
    el.addEventListener(ev, done);
  });
}

async function exportVideo(p, duration, s, cb) {
  const [W, H] = dims(p, s.res);
  const fps = s.fps; const total = Math.max(1, Math.round(duration * fps));
  await ensureProjectFonts(p);

  // One decoder per video clip, separate from the preview's.
  const vids = new Map();
  const pool = document.getElementById('media-pool');
  for (const c of p.clips) {
    if (c.type !== 'video') continue;
    const m = p.media.find((x) => x.id === c.mediaId); if (!m) continue;
    const el = document.createElement('video');
    el.muted = true; el.preload = 'auto'; el.playsInline = true; el.src = m.url;
    pool.append(el);
    vids.set(c.id, el);
  }
  await Promise.all([...vids.values()].map((el) => (el.readyState >= 2 ? null : waitEvent(el, 'loadeddata', 20000))));
  const imgs = p.clips.filter((c) => c.type === 'image').map((c) => p.media.find((x) => x.id === c.mediaId)).filter(Boolean).map((m) => getImage(m.url));
  await Promise.all(imgs.map((img) => img.decode().catch(() => {})));

  const canvas = document.createElement('canvas'); canvas.width = W; canvas.height = H;
  const ctx = canvas.getContext('2d');
  const k = W / p.width;
  const renderer = new Renderer();
  const getVisual = (c) => {
    if (c.type === 'video') { const el = vids.get(c.id); return el && el.readyState >= 2 ? el : null; }
    if (c.type === 'image') { const m = p.media.find((x) => x.id === c.mediaId); const img = m && getImage(m.url); return img && img.naturalWidth ? img : null; }
    return null;
  };
  const seekTo = (el, t) => {
    if (Math.abs(el.currentTime - t) < 0.0005 && el.readyState >= 2) return null;
    const pr = waitEvent(el, 'seeked', 8000);
    el.currentTime = t;
    return pr;
  };

  const { id } = await api('/api/export/start', { method: 'POST', body: { project: p, width: W, height: H, fps, duration: total / fps, quality: s.quality, name: s.name, outDir: s.dir } });
  cb.onStart(id);

  // Frames go to FFmpeg as raw RGBA pixels: reading pixels is fast, JPEG encoding in the browser is not.
  const inflight = [];
  const t0 = performance.now();
  try {
    for (let n = 0; n < total; n++) {
      if (cb.isCancelled()) { await Promise.allSettled(inflight); return null; }
      const t = n / fps;
      const seeks = [];
      for (const c of videoClipsNeeded(p, t)) {
        const el = vids.get(c.id); if (!el) continue;
        const m = p.media.find((x) => x.id === c.mediaId);
        const target = Math.min(srcTimeOf(c, t, m) + 0.0015, (m?.duration || Infinity) - 0.001);
        const pr = seekTo(el, Math.max(0, target)); if (pr) seeks.push(pr);
      }
      await Promise.all(seeks);
      ctx.setTransform(k, 0, 0, k, 0, 0);
      renderer.render(ctx, p, t, getVisual);
      const pixels = ctx.getImageData(0, 0, W, H).data;
      // Keep at most two uploads in flight, in order.
      while (inflight.length >= 2) await inflight.shift();
      const prev = inflight[inflight.length - 1] || Promise.resolve();
      inflight.push(prev.then(() => fetch(`/api/export/${id}/frame`, { method: 'POST', body: pixels })).then(async (r) => {
        if (!r.ok) { const d = await r.json().catch(() => ({})); throw new Error(d.error || 'Encoder error'); }
      }));
      if (n % 3 === 0 || n === total - 1) {
        const el = (performance.now() - t0) / 1000;
        cb.onProgress(n + 1, total, n > 10 ? (el / (n + 1)) * (total - n - 1) : null);
      }
    }
    for (const pr of inflight) await pr;
  } finally {
    for (const el of vids.values()) { el.removeAttribute('src'); el.load(); el.remove(); }
  }
  cb.onFinishing();
  return api(`/api/export/${id}/finish`, { method: 'POST' });
}
