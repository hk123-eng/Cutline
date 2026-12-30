// The compositor. The same code draws the live preview and every exported frame,
// so what you see in the preview is what you get in the MP4.
import { clamp, ease, hexToRgba } from './util.js';

export const FILTERS = {
  none: { name: 'None', css: '' },
  vivid: { name: 'Vivid', css: 'saturate(1.55) contrast(1.08)' },
  warm: { name: 'Warm', css: 'saturate(1.1)', temp: 0.35 },
  cool: { name: 'Cool', css: 'saturate(1.05)', temp: -0.35 },
  bw: { name: 'B&W', css: 'grayscale(1)' },
  noir: { name: 'Noir', css: 'grayscale(1) contrast(1.45) brightness(0.9)' },
  vintage: { name: 'Vintage', css: 'sepia(0.45) contrast(0.92) saturate(0.85) brightness(1.04)', temp: 0.12 },
  fade: { name: 'Faded', css: 'contrast(0.8) brightness(1.1) saturate(0.75)' },
  dramatic: { name: 'Dramatic', css: 'contrast(1.35) saturate(1.2) brightness(0.93)' },
  sunset: { name: 'Sunset', css: 'saturate(1.3) hue-rotate(-8deg)', temp: 0.28 },
  mint: { name: 'Mint', css: 'saturate(0.9) hue-rotate(12deg) brightness(1.05)', temp: -0.15 },
  sepia: { name: 'Sepia', css: 'sepia(0.85) contrast(1.05)' },
};

export const TRANSITIONS = [
  { id: 'none', name: 'None' },
  { id: 'fade', name: 'Fade to black' },
  { id: 'dissolve', name: 'Dissolve' },
  { id: 'slideLeft', name: 'Slide left' },
  { id: 'slideRight', name: 'Slide right' },
  { id: 'slideUp', name: 'Slide up' },
  { id: 'wipeLeft', name: 'Wipe left' },
  { id: 'wipeRight', name: 'Wipe right' },
  { id: 'zoomIn', name: 'Zoom' },
  { id: 'circle', name: 'Circle reveal' },
];

export const TEXT_ANIMS = [
  ['none', 'None'], ['fade', 'Fade'], ['slideUp', 'Slide up'], ['slideDown', 'Slide down'],
  ['slideLeft', 'Slide sideways'], ['pop', 'Pop'], ['zoom', 'Zoom'], ['typewriter', 'Typewriter'],
];

export function activeOnTrack(p, trackId, t) {
  for (const c of p.clips) if (c.trackId === trackId && t >= c.start && t < c.start + c.duration) return c;
  return null;
}

export function srcTimeOf(c, t, media) {
  const s = c.in + (t - c.start) * c.speed;
  return clamp(s, 0, media && media.duration ? media.duration - 0.001 : Infinity);
}

// Draw list for time t: one entry per visible track, bottom track first.
export function buildOps(p, t) {
  const ops = [];
  const vis = p.tracks.filter((x) => x.kind === 'visual');
  const main = vis[vis.length - 1];
  for (let i = vis.length - 1; i >= 0; i--) {
    const tr = vis[i]; if (tr.hidden) continue;
    const c = activeOnTrack(p, tr.id, t); if (!c) continue;
    let prev = null, prog = null;
    const T = c.transition;
    if (T && T.type && T.type !== 'none' && T.duration > 0 && t < c.start + T.duration) {
      prog = (t - c.start) / T.duration;
      prev = p.clips.find((x) => x.trackId === tr.id && x !== c && Math.abs(x.start + x.duration - c.start) < 0.02) || null;
    }
    ops.push({ clip: c, prev, prog, main: tr === main });
  }
  return ops;
}

// Video clips whose frames are needed at time t (including the outgoing clip of a transition).
export function videoClipsNeeded(p, t) {
  const out = [];
  for (const op of buildOps(p, t)) for (const c of [op.clip, op.prev]) if (c && c.type === 'video') out.push(c);
  return out;
}

export function cssFilter(c) {
  const a = c.adjust || {}; const parts = [];
  if (a.brightness) parts.push(`brightness(${(1 + (a.brightness / 100) * 0.6).toFixed(3)})`);
  if (a.contrast) parts.push(`contrast(${(1 + (a.contrast / 100) * 0.6).toFixed(3)})`);
  if (a.saturation) parts.push(`saturate(${Math.max(0, 1 + a.saturation / 100).toFixed(3)})`);
  const f = FILTERS[c.filter]; if (f && f.css) parts.push(f.css);
  return parts.join(' ') || 'none';
}
const tempOf = (c) => ((c.adjust?.temperature || 0) / 100) * 0.5 + (FILTERS[c.filter]?.temp || 0);

export function fontString(T, size) {
  const fam = /["',]/.test(T.font) ? T.font : `"${T.font}"`;
  return `${T.italic ? 'italic ' : ''}${T.weight || 400} ${Math.max(1, size)}px ${fam}, sans-serif`;
}

function srcSize(src) {
  if (src instanceof HTMLVideoElement) return [src.videoWidth, src.videoHeight];
  return [src.naturalWidth || src.width, src.naturalHeight || src.height];
}

export class Renderer {
  constructor() {
    this.boxes = new Map();
    this.tmp = document.createElement('canvas');
    this.bg = document.createElement('canvas');
  }

  // getVisual(clip) returns a ready <video>/<img> for the clip, or null.
  render(ctx, p, t, getVisual) {
    this.p = p; this.W = p.width; this.H = p.height; this.getVisual = getVisual; this.boxes.clear();
    ctx.save();
    ctx.globalAlpha = 1; ctx.filter = 'none';
    ctx.fillStyle = p.background?.type === 'color' ? p.background.color : '#000';
    ctx.fillRect(0, 0, this.W, this.H);
    const ops = buildOps(p, t);
    for (const op of ops) {
      if (op.main && p.background?.type === 'blur') {
        this.drawBlurBg(ctx, op.prev && op.prog < 0.5 ? op.prev : op.clip);
      }
      if (op.prog != null) this.drawTransition(ctx, op, t);
      else this.drawItem(ctx, op.clip, t, null, true);
    }
    ctx.restore();
    this.ops = ops;
    return ops;
  }

  drawBlurBg(ctx, c) {
    if (!c || c.type === 'text') return;
    const src = this.getVisual(c); if (!src) return;
    const [iw, ih] = srcSize(src); if (!iw || !ih) return;
    const { W, H } = this;
    const bw = Math.max(16, Math.round(W / 24)), bh = Math.max(16, Math.round(H / 24));
    const b = this.bg; if (b.width !== bw || b.height !== bh) { b.width = bw; b.height = bh; }
    const g = b.getContext('2d');
    g.filter = 'blur(1.5px)';
    const s = Math.max(bw / iw, bh / ih);
    g.drawImage(src, (bw - iw * s) / 2, (bh - ih * s) / 2, iw * s, ih * s);
    g.filter = 'none';
    ctx.save();
    ctx.imageSmoothingEnabled = true; ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(b, -W * 0.06, -H * 0.06, W * 1.12, H * 1.12);
    ctx.fillStyle = 'rgba(0,0,0,0.28)'; ctx.fillRect(0, 0, W, H);
    ctx.restore();
  }

  drawItem(ctx, c, t, fx, record) {
    fx = fx || {};
    const alpha = fx.alpha ?? 1;
    if (alpha <= 0.002) return;
    if (c.type === 'text') return this.drawText(ctx, c, t, fx, record);
    const src = this.getVisual(c); if (!src) return;
    const [iw, ih] = srcSize(src); if (!iw || !ih) return;
    const { W, H } = this;
    const cr = c.crop || {};
    const sx = iw * (cr.l || 0), sy = ih * (cr.t || 0);
    const sw = Math.max(1, iw * (1 - (cr.l || 0) - (cr.r || 0))), sh = Math.max(1, ih * (1 - (cr.t || 0) - (cr.b || 0)));
    const fit = Math.min(W / sw, H / sh);
    const dw = sw * fit * c.scale, dh = sh * fit * c.scale;
    const cx = W / 2 + c.x + (fx.dx || 0), cy = H / 2 + c.y + (fx.dy || 0);
    const rot = ((c.rotation || 0) * Math.PI) / 180; const z = fx.zoom || 1;
    ctx.save();
    if (fx.clip) fx.clip(ctx);
    ctx.translate(cx, cy); ctx.rotate(rot);
    ctx.scale((c.flipH ? -1 : 1) * z, (c.flipV ? -1 : 1) * z);
    ctx.globalAlpha = clamp(c.opacity * alpha, 0, 1);
    const filter = cssFilter(c); const temp = tempOf(c);
    if (temp) {
      const tw = Math.max(1, Math.round(Math.min(dw, 1920))), th = Math.max(1, Math.round((dh * tw) / dw));
      const tmp = this.tmp; tmp.width = tw; tmp.height = th;
      const tc = tmp.getContext('2d');
      tc.filter = filter; tc.drawImage(src, sx, sy, sw, sh, 0, 0, tw, th); tc.filter = 'none';
      tc.globalCompositeOperation = 'soft-light'; tc.globalAlpha = Math.min(1, Math.abs(temp) * 1.6);
      tc.fillStyle = temp > 0 ? '#ff8a1e' : '#1e7bff'; tc.fillRect(0, 0, tw, th);
      tc.globalCompositeOperation = 'source-over'; tc.globalAlpha = 1;
      ctx.drawImage(tmp, -dw / 2, -dh / 2, dw, dh);
    } else {
      ctx.filter = filter;
      ctx.drawImage(src, sx, sy, sw, sh, -dw / 2, -dh / 2, dw, dh);
    }
    ctx.restore();
    if (record) this.boxes.set(c.id, { cx: W / 2 + c.x, cy: H / 2 + c.y, w: dw, h: dh, rot });
  }

  drawText(ctx, c, t, fx, record) {
    const T = c.text; if (!T) return;
    const { W, H } = this;
    const lt = t - c.start;
    let alpha = c.opacity * (fx.alpha ?? 1), dx = 0, dy = 0, sc = 1, chars = Infinity;
    const full = String(T.content ?? '');
    const total = full.replace(/\n/g, '').length;
    const size = T.size;
    const apply = (type, p, isIn) => {
      p = clamp(p, 0, 1); const e = ease.out(p);
      switch (type) {
        case 'fade': alpha *= p; break;
        case 'slideUp': dy += (1 - e) * size * 1.2; alpha *= e; break;
        case 'slideDown': dy -= (1 - e) * size * 1.2; alpha *= e; break;
        case 'slideLeft': dx += (1 - e) * size * 3 * (isIn ? 1 : -1); alpha *= e; break;
        case 'pop': sc *= p >= 1 ? 1 : Math.max(0.01, ease.outBack(p)); alpha *= Math.min(1, p * 2.5); break;
        case 'zoom': sc *= 1 + (1 - e) * 0.6; alpha *= e; break;
        case 'typewriter': chars = Math.min(chars, Math.floor(total * p)); break;
      }
    };
    const din = Math.min(T.animInDur || 0.5, c.duration / 2), dout = Math.min(T.animOutDur || 0.5, c.duration / 2);
    if (T.animIn !== 'none' && lt < din) apply(T.animIn, lt / din, true);
    if (T.animOut !== 'none' && lt > c.duration - dout) apply(T.animOut, (c.duration - lt) / dout, false);
    if (alpha <= 0.002 && !record) return;

    ctx.save();
    ctx.font = fontString(T, size);
    if ('letterSpacing' in ctx) ctx.letterSpacing = `${T.letterSpacing || 0}px`;
    const lines = full.split('\n');
    const widths = lines.map((l) => ctx.measureText(l).width);
    const maxW = Math.max(1, ...widths);
    const lineH = size * (T.lineHeight || 1.2);
    const pad = T.bg ? size * 0.35 : size * 0.1;
    const boxW = maxW + pad * 2, boxH = lines.length * lineH + pad * 2;
    const rot = ((c.rotation || 0) * Math.PI) / 180;
    const s = c.scale * sc * (fx.zoom || 1);
    if (record) this.boxes.set(c.id, { cx: W / 2 + c.x, cy: H / 2 + c.y, w: boxW * c.scale, h: boxH * c.scale, rot });
    if (alpha <= 0.002) { ctx.restore(); return; }
    if (fx.clip) fx.clip(ctx);
    ctx.translate(W / 2 + c.x + dx + (fx.dx || 0), H / 2 + c.y + dy + (fx.dy || 0));
    ctx.rotate(rot); ctx.scale(s, s);
    ctx.globalAlpha = clamp(alpha, 0, 1);
    if (T.bg) {
      ctx.fillStyle = hexToRgba(T.bgColor, T.bgOpacity);
      ctx.beginPath(); ctx.roundRect(-boxW / 2, -boxH / 2, boxW, boxH, T.bgRadius || 0); ctx.fill();
    }
    ctx.textBaseline = 'middle'; ctx.textAlign = 'left';
    let remaining = chars;
    lines.forEach((line, i) => {
      const lw = widths[i];
      const x = T.align === 'left' ? -boxW / 2 + pad : T.align === 'right' ? boxW / 2 - pad - lw : -lw / 2;
      const y = -boxH / 2 + pad + lineH * (i + 0.5);
      let str = line;
      if (remaining !== Infinity) { str = line.slice(0, Math.max(0, remaining)); remaining -= line.length; }
      if (!str) return;
      if (T.shadow) {
        ctx.shadowColor = T.shadowColor; ctx.shadowBlur = T.shadowBlur; ctx.shadowOffsetX = size * 0.04; ctx.shadowOffsetY = size * 0.05;
      }
      if (T.outline && T.outlineWidth > 0) {
        ctx.strokeStyle = T.outlineColor; ctx.lineWidth = T.outlineWidth * 2; ctx.lineJoin = 'round'; ctx.miterLimit = 2;
        ctx.strokeText(str, x, y);
        ctx.shadowColor = 'transparent';
      }
      ctx.fillStyle = T.color;
      ctx.fillText(str, x, y);
      ctx.shadowColor = 'transparent';
    });
    ctx.restore();
  }

  drawTransition(ctx, op, t) {
    const { clip: c, prev } = op; const { W, H } = this;
    const p = ease.inOut(clamp(op.prog, 0, 1));
    const A = (fx) => { if (prev) this.drawItem(ctx, prev, Math.min(t, prev.start + prev.duration - 0.001) , fx, false); };
    const B = (fx) => this.drawItem(ctx, c, t, fx, true);
    const rect = (x, y, w, hh) => (g) => { g.beginPath(); g.rect(x, y, w, hh); g.clip(); };
    switch (c.transition.type) {
      case 'fade': if (p < 0.5) { A({ alpha: 1 - p * 2 }); B({ alpha: 0 }); } else B({ alpha: (p - 0.5) * 2 }); break;
      case 'dissolve': A({}); B({ alpha: p }); break;
      case 'slideLeft': A({ dx: -p * W }); B({ dx: (1 - p) * W }); break;
      case 'slideRight': A({ dx: p * W }); B({ dx: -(1 - p) * W }); break;
      case 'slideUp': A({ dy: -p * H }); B({ dy: (1 - p) * H }); break;
      case 'wipeLeft': A({}); B({ clip: rect(W * (1 - p), 0, W * p + 1, H) }); break;
      case 'wipeRight': A({}); B({ clip: rect(0, 0, W * p, H) }); break;
      case 'zoomIn': A({ zoom: 1 + p * 0.6, alpha: 1 - p }); B({ zoom: 0.85 + 0.15 * p, alpha: p }); break;
      case 'circle': A({}); B({ clip: (g) => { g.beginPath(); g.arc(W / 2, H / 2, Math.max(0.1, (p * Math.hypot(W, H)) / 2), 0, Math.PI * 2); g.clip(); } }); break;
      default: B({});
    }
  }
}
