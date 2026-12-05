// Copyright (c) 2026 Sonografica. All rights reserved.
// Low bands that grow late in a song (2026-12-02, user: 「後半2分以降あたりから低音が大きくなって、最後ぱっつぱつになる」;
// prototype 2 approved by ear on the 2-mix). Runs on the source before the chain, like lineceil.js, so the limiter
// gets an even low end. Level is never ridden (user 2026-12-02 「音量は調整しないで、明らかに低音だけが大きくなってるときは低音を補正」):
// a rise counts only as far as the lows outgrow 500-4k. Clear cases are on by default (Session.auto), the rest only suggested.
// Reference = first-half 5 s windows with a similar 500-4k level (±2 dB), absolute level, not share of the mix.
// peak = p95 of the 40 ms band envelope, body = p40 (what fills the gaps between kicks). Cut only, zero phase.
// Port of D:/AIDAWData/mastering/low_drift.py.

export const DRIFT_BANDS = [[30, 60], [60, 125], [125, 250], [250, 500]];
export const DRIFT_SEVERE = 250; // sum of |cut| x seconds: below this nothing is suggested (provisional, from 3 songs)
const WIN = 5, HOP = 1, MATCH = 2, THR = 2, MARGIN = 1.5, CAP = 4, CAP_NEW = 6, NEW_DB = 10, MIN_S = 15, SHORT_S = 4, SHORT_DB = 4, EARLIEST = 0.35, KEEP_ATTACK = 0.6;
// amount 1 (UI 100 %) = 1.5 x the measured cut (user's ears, headphones, 2026-12-03); 250-500 Hz (voice / guitar body) never above 1 x;
// no second is cut by more than it rose, so the lows never end up below the first half
const STD = 1.5;
const scaleOf = (v, amount) => (v.lo >= 250 ? Math.min(1, amount) : amount * STD);
const dB = (v) => 10 * Math.log10(v + 1e-12);

function pct(a, p) { // numpy percentile (linear)
  const s = Float64Array.from(a).sort(), k = (s.length - 1) * p / 100, i = Math.floor(k);
  return i + 1 < s.length ? s[i] + (s[i + 1] - s[i]) * (k - i) : s[i];
}
const median = (a) => pct(a, 50);

// 2nd-order Butterworth band-pass (= scipy butter(2, [lo, hi], 'band')) as two biquads.
function bandpass(lo, hi, fs) {
  const w1 = 2 * fs * Math.tan(Math.PI * lo / fs), w2 = 2 * fs * Math.tan(Math.PI * hi / fs), bw = w2 - w1, w0 = w1 * w2;
  // low-pass prototype pole p -> the two roots of s^2 - p bw s + w0 = 0; the other two poles are their conjugates
  const pr = -Math.SQRT1_2 * bw, pi = Math.SQRT1_2 * bw;
  const dr = pr * pr - pi * pi - 4 * w0, di = 2 * pr * pi, m = Math.hypot(dr, di);
  const sr = Math.sqrt((m + dr) / 2), si = Math.sign(di || 1) * Math.sqrt((m - dr) / 2);
  const out = [];
  for (const g of [1, -1]) {
    const a = (pr + g * sr) / 2, b = (pi + g * si) / 2; // analog pole
    const K = 2 * fs, d = (K - a) ** 2 + b * b, zr = ((K + a) * (K - a) - b * b) / d, zi = 2 * K * b / d;
    const a1 = -2 * zr, a2 = zr * zr + zi * zi;
    out.push({ b0: 1, b1: 0, b2: -1, a1, a2 });
  }
  // unity gain at the centre
  const wc = 2 * Math.atan(Math.sqrt(w0) / (2 * fs)), c1 = Math.cos(wc), s1 = Math.sin(wc), c2 = Math.cos(2 * wc), s2 = Math.sin(2 * wc);
  for (const f of out) {
    const n = Math.hypot(1 - c2, s2), d = Math.hypot(1 + f.a1 * c1 + f.a2 * c2, f.a1 * s1 + f.a2 * s2);
    f.g = d / n;
  }
  return out;
}
export function zeroPhaseBand(x, lo, hi, fs) {
  const y = Float64Array.from(x), n = y.length;
  for (const f of bandpass(lo, hi, fs)) {
    for (const dir of [1, -1]) {
      let z1 = 0, z2 = 0;
      for (let k = 0, i = dir > 0 ? 0 : n - 1; k < n; k++, i += dir) {
        const v = y[i] * f.g, o = v + z1;
        z1 = z2 - f.a1 * o;
        z2 = -v - f.a2 * o;
        y[i] = o;
      }
    }
  }
  return y;
}
function frameDb(w, h) {
  const n = Math.floor(w.length / h), e = new Float64Array(n);
  for (let i = 0; i < n; i++) { let s = 0; for (let k = i * h, z = k + h; k < z; k++) s += w[k] * w[k]; e[i] = dB(s / h); }
  return e;
}
const mono = (L, R) => { const m = new Float64Array(L.length); for (let i = 0; i < m.length; i++) m[i] = 0.5 * (L[i] + R[i]); return m; };

// -> { moves: [{ lo, hi, t0, t1, peak, body, kind: 'new' | 'gap' | 'level', cut }], severity }
// probe: moves of another render -> only their body rise on this audio (before / after readout)
export function lowDrift(L, R, fs, onProgress = () => {}, probe = null) {
  // 5 s windows centred on every second (2026-12-02: the old 5 s grid, 45 % start and 15 s minimum missed a rise at 2:00)
  const m = mono(L, R), T = Math.floor(m.length / fs / HOP), moves = [], fr = 25, hw = Math.floor(WIN * fr / 2);
  if (T * HOP < 40) return { moves, severity: 0 };
  const md = zeroPhaseBand(m, 500, 4000, fs), mid = [];
  for (let i = 0; i < T; i++) {
    const c = (i + 0.5) * HOP, a = Math.max(0, Math.floor((c - WIN / 2) * fs)), z = Math.min(m.length, Math.floor((c + WIN / 2) * fs));
    let s = 0; for (let j = a; j < z; j++) s += md[j] * md[j];
    mid.push(dB(s / (z - a)));
  }
  const mm = median(mid), live = mid.map((v) => v > mm - 8), ref = [];
  for (let i = 0; i < T; i++) if (live[i] && i / T > 0.05 && i / T < 0.5) ref.push(i);
  if (!ref.length) return { moves, severity: 0 };
  DRIFT_BANDS.forEach(([lo, hi], b) => {
    onProgress((b + 1) / (DRIFT_BANDS.length + 1));
    const e = frameDb(zeroPhaseBand(m, lo, hi, fs), Math.floor(fs * 0.04));
    const P = [], B = [], rp = new Float64Array(T), rb = new Float64Array(T), up = new Float64Array(T);
    for (let i = 0; i < T; i++) { const c = Math.round((i + 0.5) * HOP * fr), w = e.subarray(Math.max(0, c - hw), c + hw); P.push(w.length ? pct(w, 95) : -120); B.push(w.length ? pct(w, 40) : -120); }
    for (let i = 0; i < T; i++) {
      if (!live[i] || i / T < EARLIEST) continue;
      // before 45 % only what came earlier counts as the reference
      const base = i / T < 0.45 ? ref.filter((j) => (i - j) * HOP >= WIN) : ref;
      if (base.length * HOP < 20) continue;
      let r = base.filter((j) => Math.abs(mid[j] - mid[i]) < MATCH);
      if (r.length * HOP < 15) r = [...base].sort((u, v) => Math.abs(mid[u] - mid[i]) - Math.abs(mid[v] - mid[i]))
        .slice(0, 20 / HOP);
      rp[i] = P[i] - median(r.map((j) => P[j])); rb[i] = B[i] - median(r.map((j) => B[j]));
      // what 500-4k grew by is the arrangement getting bigger, not the lows: taken off the low-band rise
      up[i] = Math.max(0, mid[i] - median(r.map((j) => mid[j])));
      rp[i] -= up[i]; rb[i] -= up[i];
    }
    const raw = Array.from(rb, (v, i) => Math.min(v, Math.max(rp[i], 0) + 3));
    const rise = raw.map((v, i) => median(raw.slice(Math.max(0, i - 2), i + 3)));
    if (probe) {
      for (const v of probe) if (v.lo === lo && v.hi === hi) moves.push({ ...v, body: +median(rb.subarray(v.t0 / HOP, v.t1 / HOP)).toFixed(1) });
      return;
    }
    const fl = rise.map((v, i) => v > THR && live[i]);
    for (let i = 1, q = -1; i < T; i++) { // dips of up to 6 s stay inside one move
      if (!fl[i]) continue;
      if (q >= 0 && i - q > 1 && (i - q - 1) * HOP <= 6) for (let k = q + 1; k < i; k++) fl[k] = live[k];
      q = i;
    }
    for (let i = 0; i < T;) {
      if (!fl[i]) { i++; continue; }
      let j = i; while (j < T && fl[j]) j++;
      const len = (j - i) * HOP;
      if (len >= MIN_S || (len >= SHORT_S && median(rise.slice(i, j)) >= SHORT_DB)) {
        const a = median(rp.subarray(i, j)), c = median(rb.subarray(i, j)), r = median(rise.slice(i, j)), isNew = a > NEW_DB;
        // the cut follows the rise second by second (a flat median left the +6 dB peaks of a move nearly untouched)
        const top = isNew ? CAP_NEW : CAP, env = Array.from(gauss(Float64Array.from(rise.slice(i, j), (v) => -Math.min(Math.max(v - MARGIN, 0), top)), 1.5));
        const cap = Array.from(gauss(Float64Array.from(rise.slice(i, j), (v) => -Math.max(v, 0)), 1.5));
        moves.push({ lo, hi, env, cap, t0: i * HOP, t1: j * HOP, peak: +a.toFixed(1), body: +c.toFixed(1),
          kind: isNew ? 'new' : c - a > 1 ? 'gap' : 'level', cut: +(-Math.min(r - MARGIN, top)).toFixed(1) });
      }
      i = j;
    }
  });
  return { moves, severity: Math.round(moves.reduce((s, v) => s - v.cut * (v.t1 - v.t0), 0)) };
}

function fftR2(re, im) {
  const n = re.length;
  for (let i = 1, j = 0; i < n; i++) {
    let b = n >> 1; for (; j & b; b >>= 1) j ^= b; j ^= b;
    if (i < j) { let t = re[i]; re[i] = re[j]; re[j] = t; t = im[i]; im[i] = im[j]; im[j] = t; }
  }
  for (let len = 2; len <= n; len <<= 1) {
    const h = len >> 1, st = -2 * Math.PI / len;
    const cs = new Float64Array(h), sn = new Float64Array(h); for (let k = 0; k < h; k++) { cs[k] = Math.cos(st * k); sn[k] = Math.sin(st * k); }
    for (let i = 0; i < n; i += len) for (let k = 0; k < h; k++) {
      const a = i + k, b = a + h, x = re[b] * cs[k] - im[b] * sn[k], y = re[b] * sn[k] + im[b] * cs[k];
      re[b] = re[a] - x; im[b] = im[a] - y; re[a] += x; im[a] += y;
    }
  }
}
// Display only: 1/3-octave power (dB) per 2 s, 25 Hz .. 12.5 kHz -> { fc, db: rows by band }
export function bandMap(L, R, fs, step = 2, bands = 28) {
  const N = 16384, win = Float64Array.from({ length: N }, (_, i) => 0.5 - 0.5 * Math.cos(2 * Math.PI * i / N));
  const fc = Array.from({ length: bands }, (_, i) => 25 * 2 ** (i / 3)), T = Math.floor(L.length / fs / step), db = fc.map(() => new Float32Array(T));
  const edge = fc.map((f) => [Math.ceil(f * 2 ** (-1 / 6) * N / fs), Math.max(Math.ceil(f * 2 ** (-1 / 6) * N / fs), Math.ceil(f * 2 ** (1 / 6) * N / fs) - 1)]);
  const re = new Float64Array(N), im = new Float64Array(N), e = new Float64Array(fc.length), hops = Math.max(1, Math.floor(step * fs / N));
  for (let t = 0; t < T; t++) {
    e.fill(0);
    for (let q = 0; q < hops; q++) {
      const s = Math.floor(t * step * fs + q * N);
      for (let i = 0; i < N; i++) { re[i] = s + i < L.length ? 0.5 * (L[s + i] + R[s + i]) * win[i] : 0; im[i] = 0; }
      fftR2(re, im);
      edge.forEach(([a, z], b) => { for (let k = a; k <= z; k++) e[b] += re[k] * re[k] + im[k] * im[k]; });
    }
    for (let b = 0; b < fc.length; b++) db[b][t] = 10 * Math.log10(e[b] / hops + 1e-6);
  }
  return { fc, db, step };
}

function gauss(x, sigma) {
  const r = Math.ceil(4 * sigma), n = x.length, w = [], y = new Float64Array(n);
  let s = 0;
  for (let i = -r; i <= r; i++) { const v = Math.exp(-0.5 * (i / sigma) ** 2); w.push(v); s += v; }
  for (let i = 0; i < n; i++) { let a = 0; for (let k = -r; k <= r; k++) a += w[k + r] * x[reflect(i + k, n)]; y[i] = a / s; }
  return y;
}
const reflect = (i, n) => { const m = 2 * n; i = ((i % m) + m) % m; return i < n ? i : m - 1 - i; };
function rank(x, size, f) { const h = size >> 1; return Float64Array.from(x, (_, i) => { let v = x[i]; for (let k = -h; k <= h; k++) v = f(v, x[reflect(i + k, x.length)]); return v; }); }
function ramp(t, v) { // section gate: 1 s in (catches the onset), 2.5 s out
  if (t <= v.t0 - 0.5 || t >= v.t1 + 2) return 0;
  return Math.min(1, t - (v.t0 - 0.5), (v.t1 + 2 - t) / 2.5);
}

// Cut the detected band rises. Kick attacks keep most of their level (all kinds but new layers).
export function fixDrift(L, R, fs, moves, amount = 1, onProgress = () => {}) {
  const oL = Float32Array.from(L), oR = Float32Array.from(R);
  moves.forEach((v, q) => {
    const sc = scaleOf(v, amount), env = v.env ? v.env.map((u, n) => Math.max(v.cap[n], u * sc)) : [v.cut * sc];
    const a = Math.max(0, Math.floor((v.t0 - 4) * fs)), z = Math.min(L.length, Math.ceil((v.t1 + 4) * fs)); // 2 s filter settling outside the ramps
    const wl = zeroPhaseBand(L.subarray(a, z), v.lo, v.hi, fs), wr = zeroPhaseBand(R.subarray(a, z), v.lo, v.hi, fs);
    let atk = null; const h = Math.floor(fs / 100);
    if (v.kind !== 'new') {
      const n = Math.floor(wl.length / h), p = new Float64Array(n);
      for (let i = 0; i < n; i++) { let s = 0; for (let k = i * h; k < (i + 1) * h; k++) { const u = 0.5 * (wl[k] + wr[k]); s += u * u; } p[i] = s / h; }
      const slow = gauss(p, 20);
      atk = gauss(rank(p.map((u, i) => (dB(u) - dB(slow[i]) > 4 ? 1 : 0)), 7, Math.max), 1.5);
    }
    for (let i = 0; i < wl.length; i++) {
      let g = ramp((a + i) / fs, v);
      if (g <= 0) continue;
      if (atk) { const x = Math.max(0, Math.min(atk.length - 1, i / h - 0.5)), k = Math.floor(x), u = atk[k] + ((atk[k + 1] ?? atk[k]) - atk[k]) * (x - k); g *= 1 - KEEP_ATTACK * u; }
      const x = Math.max(0, Math.min(env.length - 1, (a + i) / fs - v.t0 - 0.5)), k = Math.floor(x), cut = env[k] + ((env[k + 1] ?? env[k]) - env[k]) * (x - k);
      const d = 10 ** (cut * g / 20) - 1;
      oL[a + i] += d * wl[i]; oR[a + i] += d * wr[i];
    }
    onProgress((q + 1) / moves.length);
  });
  return { L: oL, R: oR };
}
