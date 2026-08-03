'use strict';

const video = document.createElement('video');
video.playsInline = true;
video.muted = true;

const canvas = document.getElementById('view');
const ctx = canvas.getContext('2d');
const patchCanvas = document.createElement('canvas');
const pctx = patchCanvas.getContext('2d');
const ridgeCanvas = document.createElement('canvas');
const rctx = ridgeCanvas.getContext('2d');

const state = {
  mode: 'moon',            // 'moon' | 'ridge'
  boost: 2.0,
  sizeFrac: 0.14,          // moon patch radius as fraction of min(canvas w,h)
  point: { x: 0.5, y: 0.35 }, // normalized: moon center, or ridge anchor azimuth
  horizon: 0.55,           // normalized y of horizon seam (ridge mode)
  skyline: null,           // detected per-column skyline (normalized y), or null
  auto: { moon: true, ridge: true }, // auto-detection engaged per mode
  sizeManual: false,       // user took over the Size slider
  guideUntil: 0,
  compareRaw: false,
  running: false,
  review: null,            // { raw, amplified, params } while the capture screen is open
};

const $ = (id) => document.getElementById(id);

// ---------- camera ----------

async function startCamera() {
  const stream = await navigator.mediaDevices.getUserMedia({
    audio: false,
    video: {
      facingMode: { ideal: 'environment' },
      width: { ideal: 4096 },
      height: { ideal: 2160 },
    },
  });
  video.srcObject = stream;
  await video.play();
  state.running = true;
  requestAnimationFrame(tick);
}

// ---------- geometry: canvas <-> video "cover" mapping ----------

function coverMap(cw, ch, src = video) {
  const vw = src === video ? video.videoWidth : src.width;
  const vh = src === video ? video.videoHeight : src.height;
  const scale = Math.max(cw / vw, ch / vh);
  return { scale, sx: (vw - cw / scale) / 2, sy: (vh - ch / scale) / 2, vw, vh };
}

const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

// ---------- rendering ----------

// `src` is the live video or a captured still; `p` holds the effect params
// (the live state, or a review snapshot being tuned after capture).
function drawScene(g2d, cw, ch, showGuides, src = video, p = state) {
  const m = coverMap(cw, ch, src);
  g2d.drawImage(src, m.sx, m.sy, cw / m.scale, ch / m.scale, 0, 0, cw, ch);
  if (p.compareRaw) return;

  if (p.mode === 'moon') drawMoon(g2d, cw, ch, m, showGuides, src, p);
  else drawRidge(g2d, cw, ch, m, showGuides, src, p);
}

function drawMoon(g2d, cw, ch, m, showGuides, src, p) {
  const R = p.sizeFrac * Math.min(cw, ch);
  const g = p.boost;
  const cx = p.point.x * cw, cy = p.point.y * ch;

  // source half-size in video pixels for a g× magnified patch
  const rv = R / (m.scale * g);
  let vcx = m.sx + cx / m.scale;
  let vcy = m.sy + cy / m.scale;
  vcx = clamp(vcx, rv, m.vw - rv);
  vcy = clamp(vcy, rv, m.vh - rv);

  const s = Math.ceil(2 * R);
  if (patchCanvas.width !== s) { patchCanvas.width = s; patchCanvas.height = s; }
  pctx.clearRect(0, 0, s, s);
  pctx.drawImage(src, vcx - rv, vcy - rv, 2 * rv, 2 * rv, 0, 0, s, s);

  // feathered radial mask: opaque core, transparent rim
  pctx.globalCompositeOperation = 'destination-in';
  const grad = pctx.createRadialGradient(s / 2, s / 2, 0, s / 2, s / 2, s / 2);
  grad.addColorStop(0, 'rgba(0,0,0,1)');
  grad.addColorStop(0.72, 'rgba(0,0,0,1)');
  grad.addColorStop(1, 'rgba(0,0,0,0)');
  pctx.fillStyle = grad;
  pctx.fillRect(0, 0, s, s);
  pctx.globalCompositeOperation = 'source-over';

  g2d.drawImage(patchCanvas, cx - R, cy - R, 2 * R, 2 * R);

  if (showGuides && performance.now() < state.guideUntil) {
    // (guide timing is global on purpose: review taps re-arm it too)
    g2d.save();
    g2d.strokeStyle = 'rgba(255,255,255,0.8)';
    g2d.setLineDash([6, 6]);
    g2d.lineWidth = 1.5;
    g2d.beginPath();
    g2d.arc(cx, cy, R, 0, Math.PI * 2);
    g2d.stroke();
    g2d.restore();
  }
}

function drawRidge(g2d, cw, ch, m, showGuides, src, p) {
  const hy = p.horizon * ch;
  if (hy < 8) return;
  const g = p.boost;
  const ax = p.point.x * cw;

  // magnify everything above the horizon, anchored at (ax, hy) so the seam
  // stays continuous where the terrain meets the ground line
  const srcW = cw / (m.scale * g);
  const srcH = hy / (m.scale * g);
  const vax = m.sx + ax / m.scale;
  const vay = m.sy + hy / m.scale;
  const srcX = clamp(vax - (ax / cw) * srcW, 0, m.vw - srcW);
  const srcY = clamp(vay - srcH, 0, m.vh - srcH);

  const w = Math.ceil(cw), h = Math.ceil(hy);
  if (ridgeCanvas.width !== w || ridgeCanvas.height !== h) {
    ridgeCanvas.width = w; ridgeCanvas.height = h;
  }
  rctx.clearRect(0, 0, w, h);
  rctx.drawImage(src, srcX, srcY, srcW, srcH, 0, 0, w, h);

  // crossfade the last strip above the seam into the base frame
  const feather = Math.max(12, h * 0.06);
  rctx.globalCompositeOperation = 'destination-in';
  const grad = rctx.createLinearGradient(0, h - feather, 0, h);
  grad.addColorStop(0, 'rgba(0,0,0,1)');
  grad.addColorStop(1, 'rgba(0,0,0,0)');
  rctx.fillStyle = 'rgba(0,0,0,1)';
  rctx.fillRect(0, 0, w, h - feather);
  rctx.fillStyle = grad;
  rctx.fillRect(0, h - feather, w, feather);
  rctx.globalCompositeOperation = 'source-over';

  g2d.drawImage(ridgeCanvas, 0, 0, w, h);

  if (showGuides) {
    g2d.save();
    g2d.strokeStyle = 'rgba(255,255,255,0.55)';
    g2d.setLineDash([10, 8]);
    g2d.lineWidth = 1.5;
    g2d.beginPath();
    g2d.moveTo(0, hy);
    g2d.lineTo(cw, hy);
    g2d.stroke();
    if (p.skyline && performance.now() < state.guideUntil) {
      g2d.strokeStyle = 'rgba(127,180,255,0.7)';
      g2d.setLineDash([3, 5]);
      g2d.beginPath();
      const ys = p.skyline, n = ys.length;
      for (let i = 0; i < n; i++) {
        const px = (i / (n - 1)) * cw, py = ys[i] * ch;
        if (i) g2d.lineTo(px, py); else g2d.moveTo(px, py);
      }
      g2d.stroke();
    }
    g2d.setLineDash([]);
    g2d.fillStyle = 'rgba(255,255,255,0.85)';
    g2d.beginPath();
    g2d.moveTo(ax, hy - 10); g2d.lineTo(ax - 6, hy - 2); g2d.lineTo(ax + 6, hy - 2);
    g2d.closePath(); g2d.fill();
    g2d.restore();
  }
}

function tick() {
  if (!state.running) return;
  if (state.review) { requestAnimationFrame(tick); return; }
  if (video.readyState >= 2) {
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const cw = Math.round(canvas.clientWidth * dpr);
    const ch = Math.round(canvas.clientHeight * dpr);
    if (canvas.width !== cw || canvas.height !== ch) {
      canvas.width = cw; canvas.height = ch;
    }
    drawScene(ctx, cw, ch, true);
  }
  requestAnimationFrame(tick);
}

// ---------- auto-detection: moon disc + skyline ----------
// Cheap luminance heuristics on a downscaled copy of the visible frame —
// the roadmap's segmentation models replace these, the interfaces stay.

const detCanvas = document.createElement('canvas');
const dctx = detCanvas.getContext('2d', { willReadFrequently: true });

function grabDetFrame(W) {
  if (video.readyState < 2 || !canvas.width || !canvas.height) return null;
  const cw = canvas.width, ch = canvas.height;
  const H = Math.max(40, Math.round(W * ch / cw));
  if (detCanvas.width !== W || detCanvas.height !== H) {
    detCanvas.width = W; detCanvas.height = H;
  }
  const m = coverMap(cw, ch);
  dctx.drawImage(video, m.sx, m.sy, cw / m.scale, ch / m.scale, 0, 0, W, H);
  const d = dctx.getImageData(0, 0, W, H).data;
  const lum = new Float32Array(W * H);
  for (let i = 0; i < lum.length; i++) {
    const j = i * 4;
    lum[i] = 0.299 * d[j] + 0.587 * d[j + 1] + 0.114 * d[j + 2];
  }
  return { lum, W, H };
}

// Brightest compact blob in the upper part of the frame. The real moon is
// only a few pixels even at this resolution, so the bar for "found" is a
// bright, roughly-round cluster — not scene understanding.
function detectMoon() {
  const f = grabDetFrame(320);
  if (!f) return null;
  const { lum, W, H } = f;
  const yMax = Math.floor(H * 0.78);
  let peak = 0;
  for (let y = 0; y < yMax; y++)
    for (let x = 0; x < W; x++) peak = Math.max(peak, lum[y * W + x]);
  if (peak < 170) return null;
  const thr = Math.max(160, peak * 0.82);
  let n = 0, sx = 0, sy = 0, x0 = W, x1 = 0, y0 = H, y1 = 0;
  for (let y = 0; y < yMax; y++)
    for (let x = 0; x < W; x++)
      if (lum[y * W + x] >= thr) {
        n++; sx += x; sy += y;
        if (x < x0) x0 = x; if (x > x1) x1 = x;
        if (y < y0) y0 = y; if (y > y1) y1 = y;
      }
  if (n < 2 || n > W * yMax * 0.05) return null; // nothing, or just bright sky
  const bw = x1 - x0 + 1, bh = y1 - y0 + 1;
  if (Math.max(bw, bh) / Math.min(bw, bh) > 2.5) return null; // not disc-ish
  if (n / (bw * bh) < 0.4) return null;                       // not compact
  return { x: sx / n / W, y: sy / n / H, r: Math.sqrt(n / Math.PI) / H };
}

function applyMoonDetect(hit, announce) {
  if (!hit) {
    if (announce) toast('No moon found — tap to place the lens');
    return false;
  }
  const prev = state.point;
  state.point = {
    x: prev.x + (hit.x - prev.x) * 0.45,
    y: prev.y + (hit.y - prev.y) * 0.45,
  };
  if (!state.sizeManual && canvas.width) {
    const frac = state.boost * hit.r * 1.7 * canvas.height
      / Math.min(canvas.width, canvas.height);
    state.sizeFrac = clamp(frac, 0.07, 0.3);
  }
  if (Math.hypot(hit.x - prev.x, hit.y - prev.y) > 0.02) {
    state.guideUntil = performance.now() + 1200;
  }
  if (announce) toast('Moon locked 🌕');
  return true;
}

// Per-column sky/terrain boundary: sky is what matches the brightness at the
// top of the column; the skyline is where that stops holding.
function detectSkyline() {
  const f = grabDetFrame(160);
  if (!f) return null;
  const { lum, W, H } = f;
  const ys = new Float32Array(W);
  let found = 0;
  for (let x = 0; x < W; x++) {
    const ref = (lum[x] + lum[W + x] + lum[2 * W + x]) / 3;
    let b = -1;
    for (let y = 3; y < H - 1; y++) {
      if (lum[y * W + x] < ref * 0.66 && lum[(y + 1) * W + x] < ref * 0.66) {
        b = y; break;
      }
    }
    if (b > 0) { ys[x] = b / H; found++; } else ys[x] = NaN;
  }
  if (found < W * 0.35) return null;
  let last = 0.5;
  for (let x = 0; x < W; x++) { if (isNaN(ys[x])) ys[x] = last; else last = ys[x]; }
  for (let pass = 0; pass < 2; pass++) {
    const c = ys.slice();
    for (let x = 0; x < W; x++) {
      let s = 0, k = 0;
      for (let o = -4; o <= 4; o++) {
        const xx = x + o;
        if (xx >= 0 && xx < W) { s += c[xx]; k++; }
      }
      ys[x] = s / k;
    }
  }
  return ys;
}

function applySkylineDetect(ys, announce) {
  if (!ys) {
    if (announce) toast('No skyline found — drag to set the horizon');
    return false;
  }
  state.skyline = ys;
  // anchor the seam at the base of the ridge: the low (deepest) end of the
  // detected skyline, nudged just below it
  const sorted = Array.from(ys).sort((a, b) => a - b);
  const base = clamp(sorted[Math.floor(sorted.length * 0.88)] + 0.015, 0.1, 0.95);
  const prev = state.horizon;
  state.horizon = prev + (base - prev) * 0.5;
  if (Math.abs(base - prev) > 0.015) state.guideUntil = performance.now() + 1500;
  if (announce) toast('Skyline locked 🏔');
  return true;
}

setInterval(() => {
  if (!state.running || state.review) return;
  if (state.mode === 'moon' && state.auto.moon) applyMoonDetect(detectMoon(), false);
  if (state.mode === 'ridge' && state.auto.ridge) applySkylineDetect(detectSkyline(), false);
}, 650);

// ---------- capture ----------

function capture() {
  const m = coverMap(canvas.width, canvas.height);
  // freeze a full-resolution raw crop of exactly what the preview shows;
  // the enhancement is re-rendered from it in the review screen, tunable
  const cw = Math.round(canvas.width / m.scale);
  const ch = Math.round(canvas.height / m.scale);
  const raw = document.createElement('canvas');
  raw.width = cw; raw.height = ch;
  raw.getContext('2d').drawImage(video, m.sx, m.sy, cw, ch, 0, 0, cw, ch);

  state.review = {
    raw,
    amplified: true,
    params: {
      mode: state.mode, boost: state.boost, sizeFrac: state.sizeFrac,
      point: { ...state.point }, horizon: state.horizon,
      skyline: state.skyline,
    },
  };
  $('reviewBoost').value = state.boost;
  $('reviewHint').textContent = state.mode === 'moon'
    ? 'Drag the photo to re-aim the lens · tune the boost below'
    : 'Drag the photo to move the horizon seam · tune the boost below';
  $('review').classList.add('open'); // before setAB: renderReview needs layout
  setAB(true);

  const flash = $('flash');
  flash.style.transition = 'none';
  flash.style.opacity = '0.9';
  requestAnimationFrame(() => {
    flash.style.transition = 'opacity .35s ease-out';
    flash.style.opacity = '0';
  });
}

// ---------- review screen ----------

function renderReview() {
  const rv = state.review;
  if (!rv) return;
  const c = $('reviewCanvas');
  const stage = $('reviewStage');
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  const fit = Math.min(stage.clientWidth / rv.raw.width,
                       stage.clientHeight / rv.raw.height) || 0.1;
  const w = Math.max(1, Math.round(rv.raw.width * fit * dpr));
  const h = Math.max(1, Math.round(rv.raw.height * fit * dpr));
  if (c.width !== w || c.height !== h) { c.width = w; c.height = h; }
  c.style.width = `${Math.round(w / dpr)}px`;
  c.style.height = `${Math.round(h / dpr)}px`;
  const g = c.getContext('2d');
  if (rv.amplified) drawScene(g, w, h, true, rv.raw, rv.params);
  else g.drawImage(rv.raw, 0, 0, rv.raw.width, rv.raw.height, 0, 0, w, h);
}

function setAB(amplified) {
  if (state.review) state.review.amplified = amplified;
  $('abStandard').classList.toggle('active', !amplified);
  $('abAmplified').classList.toggle('active', amplified);
  $('reviewBoost').disabled = !amplified;
  renderReview();
}

function closeReview() {
  state.review = null;
  $('review').classList.remove('open');
}

function saveReviewPhoto() {
  const rv = state.review;
  if (!rv) return;
  const out = document.createElement('canvas');
  out.width = rv.raw.width; out.height = rv.raw.height;
  const g = out.getContext('2d');
  if (rv.amplified) drawScene(g, out.width, out.height, false, rv.raw, rv.params);
  else g.drawImage(rv.raw, 0, 0);

  out.toBlob((blob) => {
    if (!blob) { toast('Save failed'); return; }
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `perception-lens-${Date.now()}.jpg`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 10000);
    toast(rv.amplified
      ? `Saved amplified ${out.width}×${out.height} · ${rv.params.boost.toFixed(2)}×`
      : `Saved standard ${out.width}×${out.height}`);
    closeReview();
  }, 'image/jpeg', 0.92);
}

// ---------- UI ----------

let toastTimer = 0;
function toast(msg) {
  const t = $('toast');
  t.textContent = msg;
  t.style.opacity = '1';
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { t.style.opacity = '0'; }, 2600);
}

let hintTimer = 0;
function showHint(msg, ms = 3200) {
  const h = $('hint');
  h.textContent = msg;
  h.style.opacity = '.8';
  clearTimeout(hintTimer);
  hintTimer = setTimeout(() => { h.style.opacity = '0'; }, ms);
}

function setMode(mode) {
  state.mode = mode;
  $('modeMoon').classList.toggle('active', mode === 'moon');
  $('modeRidge').classList.toggle('active', mode === 'ridge');
  $('sizeRow').style.display = mode === 'moon' ? 'flex' : 'none';
  refreshAutoBtn();
  if (mode === 'moon') {
    showHint(state.auto.moon
      ? 'Auto-tracking the moon — tap to place it manually'
      : 'Tap the moon (or any distant subject) to place the lens');
    if (state.auto.moon && state.running) applyMoonDetect(detectMoon(), false);
  } else {
    showHint(state.auto.ridge
      ? 'Auto-detecting the skyline — drag to adjust the seam'
      : 'Drag to set the horizon line at the base of the mountains');
    if (state.auto.ridge && state.running) applySkylineDetect(detectSkyline(), false);
  }
  state.guideUntil = performance.now() + 2000;
}

function pointerPos(e) {
  const r = canvas.getBoundingClientRect();
  return {
    x: clamp((e.clientX - r.left) / r.width, 0, 1),
    y: clamp((e.clientY - r.top) / r.height, 0, 1),
  };
}

let dragging = false;
canvas.addEventListener('pointerdown', (e) => {
  dragging = true;
  canvas.setPointerCapture(e.pointerId);
  applyPointer(e);
});
canvas.addEventListener('pointermove', (e) => { if (dragging) applyPointer(e); });
canvas.addEventListener('pointerup', () => { dragging = false; });

function applyPointer(e) {
  const p = pointerPos(e);
  if (state.mode === 'moon') {
    state.point = p;
  } else {
    state.point.x = p.x;
    state.horizon = p.y;
  }
  if (state.auto[state.mode]) {
    state.auto[state.mode] = false;
    refreshAutoBtn();
  }
  state.guideUntil = performance.now() + 1500;
}

function refreshAutoBtn() {
  $('autoBtn').classList.toggle('active', state.auto[state.mode]);
}

$('autoBtn').addEventListener('click', () => {
  state.auto[state.mode] = !state.auto[state.mode];
  refreshAutoBtn();
  if (!state.auto[state.mode]) { toast('Auto off — manual control'); return; }
  if (state.mode === 'moon') applyMoonDetect(detectMoon(), true);
  else applySkylineDetect(detectSkyline(), true);
});

$('boost').addEventListener('input', (e) => {
  state.boost = parseFloat(e.target.value);
  $('boostBadge').textContent = `${state.boost.toFixed(2).replace(/0$/, '')}×`;
});
$('size').addEventListener('input', (e) => {
  state.sizeFrac = parseFloat(e.target.value);
  state.sizeManual = true;
  state.guideUntil = performance.now() + 1200;
});
$('modeMoon').addEventListener('click', () => setMode('moon'));
$('modeRidge').addEventListener('click', () => setMode('ridge'));
$('shutter').addEventListener('click', capture);

$('abStandard').addEventListener('click', () => setAB(false));
$('abAmplified').addEventListener('click', () => setAB(true));
$('reviewBoost').addEventListener('input', (e) => {
  if (!state.review) return;
  state.review.params.boost = parseFloat(e.target.value);
  renderReview();
});
$('saveBtn').addEventListener('click', saveReviewPhoto);
$('discardBtn').addEventListener('click', closeReview);
window.addEventListener('resize', () => { if (state.review) renderReview(); });

const reviewCanvas = $('reviewCanvas');
let reviewDragging = false;
reviewCanvas.addEventListener('pointerdown', (e) => {
  reviewDragging = true;
  reviewCanvas.setPointerCapture(e.pointerId);
  applyReviewPointer(e);
});
reviewCanvas.addEventListener('pointermove', (e) => {
  if (reviewDragging) applyReviewPointer(e);
});
reviewCanvas.addEventListener('pointerup', () => { reviewDragging = false; });

function applyReviewPointer(e) {
  const rv = state.review;
  if (!rv || !rv.amplified) return;
  const r = reviewCanvas.getBoundingClientRect();
  const p = {
    x: clamp((e.clientX - r.left) / r.width, 0, 1),
    y: clamp((e.clientY - r.top) / r.height, 0, 1),
  };
  if (rv.params.mode === 'moon') {
    rv.params.point = p;
  } else {
    rv.params.point = { ...rv.params.point, x: p.x };
    rv.params.horizon = p.y;
  }
  state.guideUntil = performance.now() + 1200;
  renderReview();
}

const rawBtn = $('rawBtn');
rawBtn.addEventListener('pointerdown', () => { state.compareRaw = true; });
rawBtn.addEventListener('pointerup', () => { state.compareRaw = false; });
rawBtn.addEventListener('pointerleave', () => { state.compareRaw = false; });

$('startBtn').addEventListener('click', async () => {
  try {
    await startCamera();
    $('startOverlay').style.display = 'none';
    state.guideUntil = performance.now() + 3000;
    showHint('Auto-tracking the moon — tap to place it manually', 4500);
  } catch (err) {
    $('startOverlay').style.display = 'none';
    $('errOverlay').style.display = 'flex';
    $('errMsg').textContent =
      (location.protocol !== 'https:' && location.hostname !== 'localhost')
        ? 'Camera access requires HTTPS (or localhost). Deploy this page to a secure host and try again.'
        : `${err.name}: ${err.message}`;
  }
});
