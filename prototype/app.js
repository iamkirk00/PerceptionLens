'use strict';

const video = document.createElement('video');
video.playsInline = true;
video.muted = true;

const canvas = document.getElementById('view');
const ctx = canvas.getContext('2d');
const patchCanvas = document.createElement('canvas');
const pctx = patchCanvas.getContext('2d');

// offscreen detector (moon auto-detect + horizon auto-detect read from here)
const detCanvas = document.createElement('canvas');
const detCtx = detCanvas.getContext('2d', { willReadFrequently: true });

const state = {
  mode: 'moon',            // 'moon' | 'ridge'
  boost: 2.0,
  sizeFrac: 0.14,          // moon patch radius as fraction of min(canvas w,h)
  point: { x: 0.5, y: 0.35 }, // normalized: moon center, or ridge anchor azimuth
  horizon: 0.55,           // normalized y of horizon seam (ridge mode, manual fallback)
  guideUntil: 0,
  compareRaw: false,
  running: false,
  // moon auto-detect
  moonOverrideUntil: 0,    // while > now, tap wins and auto-detect pauses
  moonLocked: false,       // have we announced a lock this mode-session?
  sizeManual: false,       // user touched the Size slider → stop auto-sizing
  // post-capture review (ridge)
  reviewBoost: 2.0,
};

const $ = (id) => document.getElementById(id);
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const lum = (r, g, b) => 0.299 * r + 0.587 * g + 0.114 * b;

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

function coverMap(cw, ch) {
  const vw = video.videoWidth, vh = video.videoHeight;
  const scale = Math.max(cw / vw, ch / vh);
  return { scale, sx: (vw - cw / scale) / 2, sy: (vh - ch / scale) / 2, vw, vh };
}

// ---------- moon auto-detect (brightest compact blob in the visible frame) ----------

// Returns { x, y, sizeFrac } in canvas-normalized coords, or null. The detector
// samples exactly the cover-cropped region the preview shows, so coordinates map
// 1:1 onto the canvas. Finding the moon is trivial: a small, bright, round blob
// against dark sky — no ML needed (see docs/ARCHITECTURE.md).
function detectMoon(m, cw, ch) {
  const dw = 128, dh = Math.max(1, Math.round(128 * ch / cw));
  if (detCanvas.width !== dw || detCanvas.height !== dh) {
    detCanvas.width = dw; detCanvas.height = dh;
  }
  detCtx.drawImage(video, m.sx, m.sy, cw / m.scale, ch / m.scale, 0, 0, dw, dh);
  const data = detCtx.getImageData(0, 0, dw, dh).data;

  let maxLum = 0;
  for (let i = 0; i < data.length; i += 4) {
    const l = lum(data[i], data[i + 1], data[i + 2]);
    if (l > maxLum) maxLum = l;
  }
  if (maxLum < 150) return null;                    // nothing bright enough to be a moon

  const thresh = Math.max(165, maxLum * 0.80);
  let sx = 0, sy = 0, n = 0, minx = dw, maxx = 0, miny = dh, maxy = 0, p = 0;
  for (let y = 0; y < dh; y++) {
    for (let x = 0; x < dw; x++, p += 4) {
      if (lum(data[p], data[p + 1], data[p + 2]) >= thresh) {
        sx += x; sy += y; n++;
        if (x < minx) minx = x; if (x > maxx) maxx = x;
        if (y < miny) miny = y; if (y > maxy) maxy = y;
      }
    }
  }
  if (n < 3) return null;
  if (n / (dw * dh) > 0.12) return null;            // too large → bright sky/sun, not a disc
  const bboxArea = (maxx - minx + 1) * (maxy - miny + 1);
  if (n / bboxArea < 0.35) return null;             // scattered highlights, not a round blob

  const r = Math.sqrt(n / Math.PI);
  return {
    x: (sx / n) / dw,
    y: (sy / n) / dh,
    sizeFrac: clamp((r / Math.min(dw, dh)) * 1.25, 0.05, 0.3),
  };
}

// ---------- horizon auto-detect (sky -> terrain boundary), for ridge amplify ----------

// Reads a static source canvas (post-capture). For each column it finds where the
// bright, low-texture sky gives way to darker terrain; the base horizon is the low
// points (valleys) between peaks — the correct anchor for magnification.
function detectHorizon(src) {
  const cw = src.width, ch = src.height;
  const hw = 200, hh = Math.max(1, Math.round(200 * ch / cw));
  if (detCanvas.width !== hw || detCanvas.height !== hh) {
    detCanvas.width = hw; detCanvas.height = hh;
  }
  detCtx.drawImage(src, 0, 0, hw, hh);
  const data = detCtx.getImageData(0, 0, hw, hh).data;
  const L = (x, y) => { const i = (y * hw + x) * 4; return lum(data[i], data[i + 1], data[i + 2]); };

  // sky brightness estimate from the top band
  const topRows = Math.max(1, Math.round(hh * 0.08));
  let skySum = 0, skyN = 0;
  for (let y = 0; y < topRows; y++) for (let x = 0; x < hw; x++) { skySum += L(x, y); skyN++; }
  const skyLum = skySum / skyN;
  if (skyLum < 110) return { ok: false };           // no clear bright sky → fall back to manual

  const drop = 42;                                   // luminance fall that marks terrain
  const silhouette = new Array(hw);
  for (let x = 0; x < hw; x++) {
    let row = hh;                                    // default: all sky in this column
    for (let y = topRows; y < hh; y++) {
      if (L(x, y) < skyLum - drop) { row = y; break; }
    }
    silhouette[x] = row;
  }

  const sorted = silhouette.slice().sort((a, b) => a - b);
  const baseRow = sorted[Math.floor(sorted.length * 0.85)];   // valleys → base horizon
  let peakRow = hh, peakX = hw / 2;
  for (let x = 0; x < hw; x++) if (silhouette[x] < peakRow) { peakRow = silhouette[x]; peakX = x; }

  const baseY = baseRow / hh;
  if (baseY < 0.15 || baseY > 0.96) return { ok: false };
  if (baseRow - peakRow < hh * 0.02) return { ok: false };    // flat: no real ridge to amplify
  return { ok: true, baseY, peakX: peakX / hw };
}

// ---------- rendering (live preview) ----------

function drawScene(g2d, cw, ch, showGuides) {
  const m = coverMap(cw, ch);
  g2d.drawImage(video, m.sx, m.sy, cw / m.scale, ch / m.scale, 0, 0, cw, ch);
  if (state.compareRaw) return;

  if (state.mode === 'moon') drawMoon(g2d, cw, ch, m, showGuides);
  else drawRidgeGuides(g2d, cw, ch, showGuides);   // ridge preview stays plain; amplify post-capture
}

function drawMoon(g2d, cw, ch, m, showGuides) {
  const R = state.sizeFrac * Math.min(cw, ch);
  const g = state.boost;
  const cx = state.point.x * cw, cy = state.point.y * ch;

  // source half-size in video pixels for a g× magnified patch
  const rv = R / (m.scale * g);
  const vcx = clamp(m.sx + cx / m.scale, rv, m.vw - rv);
  const vcy = clamp(m.sy + cy / m.scale, rv, m.vh - rv);

  const s = Math.ceil(2 * R);
  if (patchCanvas.width !== s) { patchCanvas.width = s; patchCanvas.height = s; }
  pctx.clearRect(0, 0, s, s);
  pctx.drawImage(video, vcx - rv, vcy - rv, 2 * rv, 2 * rv, 0, 0, s, s);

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

// Ridge preview is intentionally plain — the intelligent amplification runs after
// capture where there's time and the full frame. We only show the horizon guide
// (draggable) so the user can hint the anchor if auto-detect needs help.
function drawRidgeGuides(g2d, cw, ch, showGuides) {
  if (!showGuides || performance.now() >= state.guideUntil) return;
  const hy = state.horizon * ch, ax = state.point.x * cw;
  g2d.save();
  g2d.strokeStyle = 'rgba(255,255,255,0.55)';
  g2d.setLineDash([10, 8]);
  g2d.lineWidth = 1.5;
  g2d.beginPath();
  g2d.moveTo(0, hy); g2d.lineTo(cw, hy); g2d.stroke();
  g2d.setLineDash([]);
  g2d.fillStyle = 'rgba(255,255,255,0.85)';
  g2d.beginPath();
  g2d.moveTo(ax, hy - 10); g2d.lineTo(ax - 6, hy - 2); g2d.lineTo(ax + 6, hy - 2);
  g2d.closePath(); g2d.fill();
  g2d.restore();
}

// ---------- ridge amplification (post-capture, on a static full-res frame) ----------

// Uniformly magnifies the region above the (auto-detected) base horizon, anchored
// at the horizon line so the ground seam stays put and peaks grow — telephoto
// "compression". Real pixels rescaled; lateral content is cropped off-frame,
// exactly as a longer lens would have framed it (see docs/PERCEPTION-MODEL.md).
function renderRidgeAmplified(src, boost) {
  const cw = src.width, ch = src.height;
  const det = detectHorizon(src);
  const hy = (det.ok ? det.baseY : state.horizon) * ch;
  const ax = (det.ok ? det.peakX : state.point.x) * cw;

  const out = document.createElement('canvas');
  out.width = cw; out.height = ch;
  const octx = out.getContext('2d');
  octx.drawImage(src, 0, 0);                          // base frame (foreground untouched)
  if (hy < 8 || boost <= 1.001) return out;

  const srcW = cw / boost, srcH = hy / boost;
  const srcX = clamp(ax - (ax / cw) * srcW, 0, cw - srcW);
  const srcY = clamp(hy - srcH, 0, ch - srcH);

  const bh = Math.ceil(hy);
  const band = document.createElement('canvas');
  band.width = cw; band.height = bh;
  const bctx = band.getContext('2d');
  bctx.drawImage(src, srcX, srcY, srcW, srcH, 0, 0, cw, bh);

  // feather the last strip above the seam into the base frame
  const feather = Math.max(12, bh * 0.06);
  bctx.globalCompositeOperation = 'destination-in';
  const grad = bctx.createLinearGradient(0, bh - feather, 0, bh);
  grad.addColorStop(0, 'rgba(0,0,0,1)');
  grad.addColorStop(1, 'rgba(0,0,0,0)');
  bctx.fillStyle = 'rgba(0,0,0,1)';
  bctx.fillRect(0, 0, cw, bh - feather);
  bctx.fillStyle = grad;
  bctx.fillRect(0, bh - feather, cw, feather);
  bctx.globalCompositeOperation = 'source-over';

  octx.drawImage(band, 0, 0);
  return out;
}

// ---------- main loop ----------

let frame = 0;

function tick() {
  if (!state.running) return;
  if (video.readyState >= 2) {
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const cw = Math.round(canvas.clientWidth * dpr);
    const ch = Math.round(canvas.clientHeight * dpr);
    if (canvas.width !== cw || canvas.height !== ch) {
      canvas.width = cw; canvas.height = ch;
    }

    // moon auto-detect a few times per second, unless the user just tapped
    if (state.mode === 'moon' && ++frame % 6 === 0 &&
        performance.now() > state.moonOverrideUntil) {
      const d = detectMoon(coverMap(cw, ch), cw, ch);
      if (d) {
        state.point = { x: d.x, y: d.y };
        if (!state.sizeManual) { state.sizeFrac = d.sizeFrac; $('size').value = d.sizeFrac; }
        if (!state.moonLocked) { state.moonLocked = true; showHint('🌕 Moon locked — auto-tracking'); }
      }
    }

    drawScene(ctx, cw, ch, true);
  }
  requestAnimationFrame(tick);
}

// ---------- capture ----------

function capture() {
  const m = coverMap(canvas.width, canvas.height);
  // full-resolution crop of exactly what the preview shows
  const cw = Math.round(canvas.width / m.scale);
  const ch = Math.round(canvas.height / m.scale);
  const out = document.createElement('canvas');
  out.width = cw; out.height = ch;
  drawScene(out.getContext('2d'), cw, ch, false);

  flashEffect();

  if (state.mode === 'ridge') { openReview(out); return; }   // amplify + compare after capture
  saveCanvas(out, `Saved ${cw}×${ch} · boost ${state.boost.toFixed(2)}×`);
}

function saveCanvas(cvs, note) {
  cvs.toBlob((blob) => {
    if (!blob) { toast('Capture failed'); return; }
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `perception-lens-${Date.now()}.jpg`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 10000);
    toast(note);
  }, 'image/jpeg', 0.92);
}

function flashEffect() {
  const flash = $('flash');
  flash.style.transition = 'none';
  flash.style.opacity = '0.9';
  requestAnimationFrame(() => {
    flash.style.transition = 'opacity .35s ease-out';
    flash.style.opacity = '0';
  });
}

// ---------- post-capture review (Standard vs Amplified) ----------

let reviewSrc = null;      // plain full-res capture
let reviewAmp = null;      // amplified full-res result (for saving)

function openReview(srcCanvas) {
  reviewSrc = srcCanvas;
  state.reviewBoost = state.boost;      // seed strength from the Boost slider
  renderReview();
  $('review').style.display = 'flex';
}

function renderReview() {
  reviewAmp = renderRidgeAmplified(reviewSrc, state.reviewBoost);
  blitFit($('revStd'), reviewSrc);
  blitFit($('revAmp'), reviewAmp);
  $('revBoost').textContent = `${state.reviewBoost.toFixed(2).replace(/0$/, '')}×`;
  $('revImprove').disabled = state.reviewBoost >= 3.5 - 1e-6;
}

function blitFit(dst, srcC) {
  const maxDim = 1600;
  const s = Math.min(1, maxDim / Math.max(srcC.width, srcC.height));
  dst.width = Math.round(srcC.width * s);
  dst.height = Math.round(srcC.height * s);
  dst.getContext('2d').drawImage(srcC, 0, 0, dst.width, dst.height);
}

function closeReview() {
  $('review').style.display = 'none';
  reviewSrc = reviewAmp = null;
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
  if (mode === 'moon') {
    state.moonLocked = false;
    showHint('Finding the moon automatically — tap to place it yourself');
  } else {
    showHint('Frame the mountains and shoot — you’ll get a Standard vs Amplified preview');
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
    state.moonOverrideUntil = performance.now() + 6000;   // honor the tap, pause auto-detect
    state.moonLocked = false;
  } else {
    state.point.x = p.x;
    state.horizon = p.y;
  }
  state.guideUntil = performance.now() + 1500;
}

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

// review controls
$('revImprove').addEventListener('click', () => {
  state.reviewBoost = clamp(state.reviewBoost + 0.4, 1, 3.5);
  renderReview();
});
$('revSave').addEventListener('click', () => {
  if (reviewAmp) saveCanvas(reviewAmp, `Saved amplified · boost ${state.reviewBoost.toFixed(2)}×`);
});
$('revRetake').addEventListener('click', closeReview);

const rawBtn = $('rawBtn');
rawBtn.addEventListener('pointerdown', () => { state.compareRaw = true; });
rawBtn.addEventListener('pointerup', () => { state.compareRaw = false; });
rawBtn.addEventListener('pointerleave', () => { state.compareRaw = false; });

$('startBtn').addEventListener('click', async () => {
  try {
    await startCamera();
    $('startOverlay').style.display = 'none';
    state.guideUntil = performance.now() + 3000;
    showHint('Finding the moon automatically — tap to place it yourself', 4500);
  } catch (err) {
    $('startOverlay').style.display = 'none';
    $('errOverlay').style.display = 'flex';
    $('errMsg').textContent =
      (location.protocol !== 'https:' && location.hostname !== 'localhost')
        ? 'Camera access requires HTTPS (or localhost). Deploy this page to a secure host and try again.'
        : `${err.name}: ${err.message}`;
  }
});
