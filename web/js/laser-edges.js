// Laser mode "Konturen vom Bildschirm": the outlines of the shared screen or
// tab (e.g. a Bad Apple video) drawn by the laser.
//
//   video frame --> small grey image (192 px wide), lightly blurred
//     --> threshold (Otsu: splits the picture into its dark and bright part;
//         a black-and-white video like Bad Apple splits exactly)
//     --> marching squares: the borders between dark and bright as
//         connected lines (closed loops, open only at the picture's edge)
//     --> simplified (Douglas-Peucker), tiny bits dropped
//   laser frame --> buildPath(): the lines in a short travel order, each one
//     reached by a dark jump, spread over a fixed number of points.
//
// Closed lines instead of a classic edge filter (Sobel/Canny): those give
// many short pieces, and every piece costs a dark jump of the scanners.

const GRID_W = 192;           // width of the analysed picture (height follows the aspect)
const MIN_LEN_PX = 10;        // shorter lines are noise
const SIMPLIFY_PX = 0.6;      // Douglas-Peucker tolerance
const MAX_LINES = 80;
const MOTION_W = 64;          // motion search: width of the small copy of the share
const MOTION_DIFF = 0.06;     // a change this big (0..1) counts as movement
const MOTION_KEEP_S = 6;      // how long movement keeps an area in the picture

// buildPath, in unit coordinates (-1..1 across the longer side)
const JUMP_STEP = 0.1;        // dark travel: at most this far per point
const JUMP_MIN = 4;           // ... and at least this many points
const SETTLE_DARK = 2;        // dark points at the target, scanners settle
const DWELL_LIT = 1;          // extra lit point at each end of a line (corners, blanking delay)
const SPACING = 0.02;         // lit points this far apart (same brightness everywhere)
const MAX_SPACING = 0.05;     // ... stretched up to this when the picture is busy, then small lines go

// --- picture -> lines ---------------------------------------------------------

// Otsu's threshold of values 0..1 (256 bins); null for a flat picture.
export function otsu(v) {
  const hist = new Float64Array(256);
  for (let i = 0; i < v.length; i++) hist[Math.min(255, Math.max(0, Math.round(v[i] * 255)))]++;
  const n = v.length;
  let sum = 0;
  for (let i = 0; i < 256; i++) sum += i * hist[i];
  let sumB = 0, wB = 0, best = -1, thr = null;
  for (let t = 0; t < 255; t++) {
    wB += hist[t];
    if (wB === 0) continue;
    const wF = n - wB;
    if (wF === 0) break;
    sumB += t * hist[t];
    const mB = sumB / wB, mF = (sum - sumB) / wF;
    const between = wB * wF * (mB - mF) * (mB - mF);
    if (between > best) { best = between; thr = (t + 0.5) / 255; }
  }
  // hardly any contrast: no lines (a fade, a flat colour)
  if (best / (n * n) < 0.0015) return null;
  return thr;
}

function blur3(v, w, h) {
  const t = new Float32Array(v.length), o = new Float32Array(v.length);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = y * w + x;
      t[i] = (v[x > 0 ? i - 1 : i] + 2 * v[i] + v[x < w - 1 ? i + 1 : i]) / 4;
    }
  }
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = y * w + x;
      o[i] = (t[y > 0 ? i - w : i] + 2 * t[i] + t[y < h - 1 ? i + w : i]) / 4;
    }
  }
  return o;
}

function simplify(pts, eps) {
  const n = pts.length / 2;
  if (n < 3) return pts;
  const keep = new Uint8Array(n);
  keep[0] = keep[n - 1] = 1;
  const stack = [[0, n - 1]];
  const e2 = eps * eps;
  while (stack.length) {
    const [a, b] = stack.pop();
    const ax = pts[2 * a], ay = pts[2 * a + 1], bx = pts[2 * b], by = pts[2 * b + 1];
    const dx = bx - ax, dy = by - ay, L2 = dx * dx + dy * dy;
    let far = -1, fd = e2;
    for (let i = a + 1; i < b; i++) {
      const px = pts[2 * i] - ax, py = pts[2 * i + 1] - ay;
      let d2;
      if (L2 === 0) d2 = px * px + py * py;
      else { const c = px * dy - py * dx; d2 = (c * c) / L2; }
      if (d2 > fd) { fd = d2; far = i; }
    }
    if (far >= 0) { keep[far] = 1; stack.push([a, far], [far, b]); }
  }
  const out = [];
  for (let i = 0; i < n; i++) if (keep[i]) out.push(pts[2 * i], pts[2 * i + 1]);
  return Float32Array.from(out);
}

function polyLength(p) {
  let L = 0;
  for (let i = 2; i < p.length; i += 2) L += Math.hypot(p[i] - p[i - 2], p[i + 1] - p[i - 1]);
  return L;
}

// Grey values (0..1, row by row) -> lines in unit coordinates:
// [{ pts: Float32Array [x, y, ...], closed, len }], longest first.
// prev: the threshold of the frame before; the new one follows it gently
// (a steady outline), except on a cut. The result carries .threshold.
export function traceContours(grey, w, h, { threshold = null, prev = null } = {}) {
  const v = blur3(grey, w, h);
  let T = threshold ?? otsu(v);
  if (T === null) return Object.assign([], { threshold: null });
  if (threshold === null && prev !== null && Math.abs(T - prev) < 0.15) T = prev + 0.2 * (T - prev);
  const H0 = h * (w - 1);                       // ids: horizontal grid edges, then vertical
  const nE = H0 + (h - 1) * w;
  const adj = new Int32Array(2 * nE).fill(-1);
  const hId = (x, y) => y * (w - 1) + x;
  const vId = (x, y) => H0 + y * w + x;
  const link = (a, b) => {
    adj[2 * a + (adj[2 * a] < 0 ? 0 : 1)] = b;
    adj[2 * b + (adj[2 * b] < 0 ? 0 : 1)] = a;
  };
  for (let y = 0; y < h - 1; y++) {
    for (let x = 0; x < w - 1; x++) {
      const tl = v[y * w + x], tr = v[y * w + x + 1], br = v[(y + 1) * w + x + 1], bl = v[(y + 1) * w + x];
      const c = (tl > T ? 8 : 0) | (tr > T ? 4 : 0) | (br > T ? 2 : 0) | (bl > T ? 1 : 0);
      if (c === 0 || c === 15) continue;
      const top = hId(x, y), bottom = hId(x, y + 1), left = vId(x, y), right = vId(x + 1, y);
      switch (c) {
        case 1: case 14: link(left, bottom); break;
        case 2: case 13: link(bottom, right); break;
        case 3: case 12: link(left, right); break;
        case 4: case 11: link(top, right); break;
        case 6: case 9: link(top, bottom); break;
        case 7: case 8: link(left, top); break;
        case 5: case 10: {
          const centre = (tl + tr + br + bl) / 4 > T;
          // the inside corners connect through the centre, or not
          if ((c === 5) === centre) { link(left, top); link(bottom, right); }
          else { link(top, right); link(left, bottom); }
          break;
        }
      }
    }
  }
  const pos = (e, out) => {
    let x, y, a, b;
    if (e < H0) { y = Math.floor(e / (w - 1)); x = e - y * (w - 1); a = v[y * w + x]; b = v[y * w + x + 1]; const t = (T - a) / (b - a); out.push(x + t, y); }
    else { const k = e - H0; y = Math.floor(k / w); x = k - y * w; a = v[y * w + x]; b = v[(y + 1) * w + x]; const t = (T - a) / (b - a); out.push(x, y + t); }
  };
  const seen = new Uint8Array(nE);
  const lines = [];
  const walk = (start) => {
    const raw = [];
    let prev = -1, cur = start;
    while (cur >= 0 && !seen[cur]) {
      seen[cur] = 1;
      pos(cur, raw);
      const a = adj[2 * cur], b = adj[2 * cur + 1];
      const next = a !== prev ? a : b;
      prev = cur;
      cur = next;
    }
    const closed = cur === start;
    if (closed) raw.push(raw[0], raw[1]);
    return { raw, closed };
  };
  // open lines first (they end at the picture's edge), then the loops
  for (let pass = 0; pass < 2; pass++) {
    for (let e = 0; e < nE; e++) {
      if (seen[e] || adj[2 * e] < 0) continue;
      if (pass === 0 && adj[2 * e + 1] >= 0) continue;
      const { raw, closed } = walk(e);
      if (raw.length < 6) continue;
      const lenPx = polyLength(raw);
      if (lenPx < MIN_LEN_PX) continue;
      const s = simplify(Float32Array.from(raw), SIMPLIFY_PX);
      // pixels -> unit coordinates, y up
      const k = 2 / (Math.max(w, h) - 1), cx = (w - 1) / 2, cy = (h - 1) / 2;
      const pts = new Float32Array(s.length);
      for (let i = 0; i < s.length; i += 2) { pts[i] = (s[i] - cx) * k; pts[i + 1] = -(s[i + 1] - cy) * k; }
      lines.push({ pts, closed, len: polyLength(pts) });
    }
  }
  lines.sort((a, b) => b.len - a.len);
  return Object.assign(lines.slice(0, MAX_LINES), { threshold: T });
}

// --- lines -> one laser frame -----------------------------------------------

function jumpPts(d) { return Math.max(JUMP_MIN, Math.ceil(d / JUMP_STEP)); }

// Greedy travel order from (x, y): always the nearest line next. A closed line
// may start at any of its points (rotated), an open one at either end.
function order(lines, x, y) {
  const left = lines.slice(), out = [];
  while (left.length) {
    let best = 0, bi = 0, bd = Infinity, rev = false;
    for (let j = 0; j < left.length; j++) {
      const p = left[j].pts, m = p.length / 2;
      if (left[j].closed) {
        for (let i = 0; i < m - 1; i++) {
          const d = (p[2 * i] - x) ** 2 + (p[2 * i + 1] - y) ** 2;
          if (d < bd) { bd = d; best = j; bi = i; rev = false; }
        }
      } else {
        const d0 = (p[0] - x) ** 2 + (p[1] - y) ** 2, d1 = (p[2 * m - 2] - x) ** 2 + (p[2 * m - 1] - y) ** 2;
        if (d0 < bd) { bd = d0; best = j; bi = 0; rev = false; }
        if (d1 < bd) { bd = d1; best = j; bi = 0; rev = true; }
      }
    }
    const l = left.splice(best, 1)[0];
    let p = l.pts;
    const m = p.length / 2;
    if (l.closed && bi > 0) {                     // rotate: start at point bi, end there again
      const r = new Float32Array(p.length);
      for (let i = 0; i < m - 1; i++) { const s = (bi + i) % (m - 1); r[2 * i] = p[2 * s]; r[2 * i + 1] = p[2 * s + 1]; }
      r[2 * m - 2] = r[0]; r[2 * m - 1] = r[1];
      p = r;
    } else if (rev) {
      const r = new Float32Array(p.length);
      for (let i = 0; i < m; i++) { r[2 * i] = p[2 * (m - 1 - i)]; r[2 * i + 1] = p[2 * (m - 1 - i) + 1]; }
      p = r;
    }
    out.push({ pts: p, len: l.len });
    x = p[p.length - 2]; y = p[p.length - 1];
  }
  return out;
}

// n points evenly along the polyline (first and last included)
function resample(p, n, len, xy, lit, o) {
  const m = p.length / 2;
  let seg = 0, segStart = 0, segLen = Math.hypot(p[2] - p[0], p[3] - p[1]);
  for (let k = 0; k < n; k++) {
    const target = n === 1 ? 0 : (len * k) / (n - 1);
    while (seg < m - 2 && segStart + segLen < target) {
      segStart += segLen; seg++;
      segLen = Math.hypot(p[2 * seg + 2] - p[2 * seg], p[2 * seg + 3] - p[2 * seg + 1]);
    }
    const t = segLen > 0 ? Math.min(1, Math.max(0, (target - segStart) / segLen)) : 0;
    xy[2 * o] = p[2 * seg] + (p[2 * seg + 2] - p[2 * seg]) * t;
    xy[2 * o + 1] = p[2 * seg + 1] + (p[2 * seg + 3] - p[2 * seg + 1]) * t;
    lit[o++] = 1;
  }
  return o;
}

// One cycle of the laser picture, at most maxPts points, drawn again and again
// until the next video frame brings new lines:
//   for every line a dark jump from the end of the one before (the first from
//   the end of the last: the cycle closes), a short dark settle, then the line
//   lit with a dwell point at each end. A line that starts where the one
//   before ended (a single closed outline) follows on without blanking.
// Lit points sit SPACING apart, so a line is equally bright whatever else is
// in the picture; a simple picture makes a short cycle, redrawn more often
// (less flicker). Only when the lines don't fit in maxPts the spacing grows,
// up to MAX_SPACING; then the smallest lines are dropped.
// Returns { xy, lit, n, lines, entry, x, y }: play xy/lit[0..n) in a loop;
// (x, y) is where line 0 starts, entry the index of its first settle point
// (to come in from elsewhere: jump there dark, then play from entry).
export function buildPath(lines, maxPts, x0 = 0, y0 = 0) {
  let use = lines.slice().sort((a, b) => b.len - a.len);
  let ord = [], n = [], over = [], total = 0;
  for (;;) {
    ord = order(use, x0, y0);
    // overhead per line (jump from the previous end, cyclic)
    over = ord.map((l, i) => {
      const prev = ord[(i + ord.length - 1) % ord.length].pts;
      const d = Math.hypot(l.pts[0] - prev[prev.length - 2], l.pts[1] - prev[prev.length - 1]);
      return d < 1e-4 ? 0 : jumpPts(d) + SETTLE_DARK + 2 * DWELL_LIT;
    });
    const O = over.reduce((a, b) => a + b, 0);
    const at = (sp) => ord.map((l) => Math.max(2, Math.ceil(l.len / sp) + 1));
    n = at(SPACING);
    total = O + n.reduce((a, b) => a + b, 0);
    if (total > maxPts) {
      const P = maxPts - O;
      const nMax = at(MAX_SPACING), need = nMax.reduce((a, b) => a + b, 0);
      if (P >= need || (use.length === 1 && P >= 2)) {
        // stretch: share P by length, at least what MAX_SPACING needs
        const L = ord.reduce((a, l) => a + l.len, 0);
        n = use.length === 1 ? [P] : nMax.slice();
        let spare = P - n.reduce((a, b) => a + b, 0);
        if (spare > 0 && L > 0) {
          ord.forEach((l, i) => { const g = Math.floor((spare * l.len) / L); n[i] += g; });
          spare = P - n.reduce((a, b) => a + b, 0);
          for (let i = 0; spare > 0; i = (i + 1) % n.length) { n[i]++; spare--; }
        }
        total = maxPts;
      } else if (use.length > 1) { use.pop(); continue; }
      else { ord = []; total = 0; }
    }
    break;
  }
  if (!ord.length) return { xy: new Float32Array(2).fill(0).map((_, i) => (i ? y0 : x0)), lit: new Uint8Array(1), n: 1, lines: 0, entry: 0, x: x0, y: y0 };
  const xy = new Float32Array(2 * total), lit = new Uint8Array(total);
  let o = 0, entry = 0;
  const last = ord[ord.length - 1].pts;
  let x = last[last.length - 2], y = last[last.length - 1];
  ord.forEach((l, i) => {
    const p = l.pts;
    if (over[i]) {
      const J = over[i] - SETTLE_DARK - 2 * DWELL_LIT;
      for (let k = 1; k <= J; k++) { xy[2 * o] = x + ((p[0] - x) * k) / J; xy[2 * o + 1] = y + ((p[1] - y) * k) / J; o++; }
      if (i === 0) entry = o;
      for (let k = 0; k < SETTLE_DARK; k++) { xy[2 * o] = p[0]; xy[2 * o + 1] = p[1]; o++; }
      xy[2 * o] = p[0]; xy[2 * o + 1] = p[1]; lit[o++] = 1;
    }
    o = resample(p, n[i], l.len, xy, lit, o);
    x = p[p.length - 2]; y = p[p.length - 1];
    if (over[(i + 1) % ord.length]) { xy[2 * o] = x; xy[2 * o + 1] = y; lit[o++] = 1; }
  });
  // the stretch case may leave a point or two for rounding: dark, standing
  for (; o < total; o++) { xy[2 * o] = x; xy[2 * o + 1] = y; }
  return { xy, lit, n: total, lines: ord.length, entry, x: ord[0].pts[0], y: ord[0].pts[1] };
}

// Dark jump from (x, y) to (tx, ty) plus settle: points for coming into a new
// picture from wherever the beam is.
export function jumpIn(x, y, tx, ty) {
  const d = Math.hypot(tx - x, ty - y);
  if (d < 1e-4) return new Float32Array(0);
  const J = jumpPts(d), out = new Float32Array(2 * J);
  for (let k = 1; k <= J; k++) { out[2 * k - 2] = x + ((tx - x) * k) / J; out[2 * k - 1] = y + ((ty - y) * k) / J; }
  return out;
}

// --- screen capture -> lines (browser) -----------------------------------------

// Reads the video track of the screen/tab share. With MediaStreamTrackProcessor
// (Chrome/Edge) frames keep coming while this tab is in the background, when
// timers are throttled; else a video element read on a timer.
export class EdgeTracer {
  constructor({ preview = null } = {}) {
    this.preview = preview;    // <canvas>: what is traced
    this.lines = null;
    this.track = null;
    this.active = false;
    this.stats = { frames: 0, lines: 0, ms: 0 };
    this.lastAt = 0;
    this.previewAt = 0;
  }

  attach(track) {
    this.detach();
    if (!track) return;
    this.track = track;
    if (typeof MediaStreamTrackProcessor === "function") {
      const reader = new MediaStreamTrackProcessor({ track }).readable.getReader();
      this.reader = reader;
      (async () => {
        try {
          for (;;) {
            const { value: frame, done } = await reader.read();
            if (done) break;
            try { if (this.active) this.process(frame, frame.displayWidth, frame.displayHeight); } finally { frame.close(); }
          }
        } catch { /* track ended */ }
      })();
    } else {
      const video = document.createElement("video");
      video.muted = true; video.playsInline = true;
      video.srcObject = new MediaStream([track]);
      video.play().catch(() => {});
      this.video = video;
      this.timer = setInterval(() => { if (this.active && video.videoWidth) this.process(video, video.videoWidth, video.videoHeight); }, 33);
    }
    this.setActive(this.active);
  }

  detach() {
    try { this.reader?.cancel(); } catch { /* gone */ }
    this.reader = null;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    if (this.video) { this.video.srcObject = null; this.video = null; }
    if (this.track && this.active) this.track.applyConstraints({ frameRate: 2 }).catch(() => {});
    this.track = null;
    this.lines = null;
  }

  // Only while the laser draws contours: then the share runs at 30 fps.
  setActive(on) {
    this.active = on;
    if (!on) this.lines = null;
    this.track?.applyConstraints({ frameRate: on ? 30 : 2 }).catch(() => {});
  }

  process(src, vw, vh) {
    const now = performance.now();
    if (now - this.lastAt < 25 || !vw || !vh) return;
    const dt = this.lastAt ? Math.min(1, (now - this.lastAt) / 1000) : 0;
    this.lastAt = now;
    const crop = this.motion(src, vw, vh, dt);
    if (!crop) { this.lines = Object.assign([], { threshold: null }); this.stats.frames++; this.stats.lines = 0; this.stats.crop = null; return; }
    const cw = crop.w * vw, ch = crop.h * vh;
    const w = GRID_W, h = Math.max(8, Math.min(GRID_W * 2, Math.round((GRID_W * ch) / cw)));
    if (!this.canvas || this.canvas.width !== w || this.canvas.height !== h) {
      this.canvas = typeof OffscreenCanvas === "function" ? new OffscreenCanvas(w, h) : Object.assign(document.createElement("canvas"), { width: w, height: h });
      this.ctx = this.canvas.getContext("2d", { willReadFrequently: true });
    }
    this.ctx.drawImage(src, crop.x * vw, crop.y * vh, cw, ch, 0, 0, w, h);
    const d = this.ctx.getImageData(0, 0, w, h).data;
    const grey = new Float32Array(w * h);
    for (let i = 0, j = 0; i < grey.length; i++, j += 4) grey[i] = (0.299 * d[j] + 0.587 * d[j + 1] + 0.114 * d[j + 2]) / 255;
    this.lines = traceContours(grey, w, h, { prev: this.lines?.threshold ?? null });
    this.stats.crop = crop;
    this.stats.frames++;
    this.stats.lines = this.lines.length;
    this.stats.ms = performance.now() - now;
    if (this.preview && now - this.previewAt > 100) { this.previewAt = now; this.drawPreview(w, h); }
  }

  // Where the picture moves: a small copy of the whole share, compared with
  // the frame before. Only that part (the video) is traced, zoomed to fill the
  // laser picture; everything around it (player, page, black bars) never
  // moves and so is never drawn. Movement is remembered for MOTION_KEEP_S, so
  // a still scene stays; nothing has moved yet -> nothing to draw.
  motion(src, vw, vh, dt) {
    const w = MOTION_W, h = Math.max(4, Math.round((MOTION_W * vh) / vw));
    if (!this.mCanvas || this.mCanvas.width !== w || this.mCanvas.height !== h) {
      this.mCanvas = typeof OffscreenCanvas === "function" ? new OffscreenCanvas(w, h) : Object.assign(document.createElement("canvas"), { width: w, height: h });
      this.mCtx = this.mCanvas.getContext("2d", { willReadFrequently: true });
      this.mPrev = null;
      this.act = new Float32Array(w * h);
    }
    this.mCtx.drawImage(src, 0, 0, w, h);
    const d = this.mCtx.getImageData(0, 0, w, h).data;
    const g = new Float32Array(w * h);
    for (let i = 0, j = 0; i < g.length; i++, j += 4) g[i] = (d[j] + d[j + 1] + d[j + 2]) / 765;
    const decay = Math.exp(-dt / MOTION_KEEP_S);
    let x0 = w, y0 = h, x1 = -1, y1 = -1;
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const i = y * w + x;
        let a = this.act[i] * decay;
        if (this.mPrev && Math.abs(g[i] - this.mPrev[i]) > MOTION_DIFF) a = 1;
        this.act[i] = a;
        if (a > 0.05) { if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y; }
      }
    }
    this.mPrev = g;
    if (x1 < 0 || (x1 - x0 + 1) * (y1 - y0 + 1) < 6) return null;
    // a cell inwards on each side: the edge of the moving area itself is
    // where the video meets the still page, not part of the picture
    const ix = (x1 - x0 > 4 ? 0.6 : 0), iy = (y1 - y0 > 4 ? 0.6 : 0);
    return { x: (x0 + ix) / w, y: (y0 + iy) / h, w: (x1 - x0 + 1 - 2 * ix) / w, h: (y1 - y0 + 1 - 2 * iy) / h };
  }

  drawPreview(w, h) {
    const p = this.preview;
    if (!p || p.offsetParent === null) return;    // hidden
    if (p.width !== w * 2 || p.height !== h * 2) { p.width = w * 2; p.height = h * 2; }
    const c = p.getContext("2d");
    c.fillStyle = "#000";
    c.fillRect(0, 0, p.width, p.height);
    c.strokeStyle = "#3f6";
    c.lineWidth = 1.5;
    const k = (Math.max(w, h) - 1) / 2 * 2;
    for (const l of this.lines || []) {
      c.beginPath();
      for (let i = 0; i < l.pts.length; i += 2) {
        const x = p.width / 2 + l.pts[i] * k, y = p.height / 2 - l.pts[i + 1] * k;
        if (i) c.lineTo(x, y); else c.moveTo(x, y);
      }
      c.stroke();
    }
  }
}
