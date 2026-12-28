// Copyright (c) 2026 Sonografica. All rights reserved.
// Smooth ceiling line for 8-16 kHz (2026-12-02, user: 「この出てるとこだけ、線引いたみたいにきれないの？」「滑らかになるように線引いてほしい」,
// approved on 3 songs against the notch bells: 「めちゃめちゃ良くなってるからこの方針でいきたい」).
// A line is drawn over the song's long-FFT spectrum (85th percentile over ±300 Hz, smoothed, + a margin) and only
// what stands above the line is taken down to it, with a linear-phase FIR at ~1.3 Hz bins: the floor between the
// tones stays untouched. First the whole song (loudest 30 % of frames), then 20 s windows (tones that stand out in
// part of the song only). Runs on the source before the chain, so the live preview and the export hear the same.
// Since 2026-12-28 the same steps as the stand-alone tool otokanna (github.com/bito999p-ctrl/otokanna); change both together:
//   default  of the tones above the line, only those on the 50 Hz grid (Suno's own) are cut, by the same signal on both
//            sides, so the stereo difference stays as it was
//   more     everything above the line, each side on its own (what this module did before)
//   both     keepQuiet() takes back what the long filter smears into gaps and in front of hits

const N = 32768, TAPS = 65537, CONV = 262144;
export const LINE_LO = 7800, LINE_HI = 16400, WHOLE_MARGIN = 0.3, SEC_MARGIN = 2.0, MAX_CUT = 24;

// In-place complex FFT without a reordering pass: fwd() leaves the bins in digit-reversed order (bin k sits at
// order(n)[k]), bwd() takes that order back to natural time order (inverse = swap re / im, unscaled). Radix-4,
// recursive down to blocks that fit the CPU cache: ~3x faster than the plain radix-2 on the long convolutions.
const twiddles = new Map(), orders = new Map();
function tw(n) {
  let t = twiddles.get(n);
  if (!t) {
    const q = n >> 2;
    t = new Float64Array(6 * q);
    for (let j = 0; j < q; j++) for (let m = 1; m <= 3; m++) { const a = -2 * Math.PI * j * m / n; t[6 * j + 2 * m - 2] = Math.cos(a); t[6 * j + 2 * m - 1] = Math.sin(a); }
    twiddles.set(n, t);
  }
  return t;
}
function order(n) {
  let o = orders.get(n);
  if (!o) {
    o = new Uint32Array(n);
    for (let k = 0; k < n; k++) { let p = 0, m = n, v = k; while (m >= 4) { m >>= 2; p += (v & 3) * m; v >>= 2; } o[k] = p + v; }
    orders.set(n, o);
  }
  return o;
}
function pairs(re, im, s, n) {
  for (let i = s; i < s + n; i += 2) { const a = re[i], b = re[i + 1], c = im[i], d = im[i + 1]; re[i] = a + b; re[i + 1] = a - b; im[i] = c + d; im[i + 1] = c - d; }
}
function fstage(re, im, s, n) {
  const q = n >> 2, t = tw(n);
  for (let j = 0, k = 0; j < q; j++, k += 6) {
    const a = s + j, b = a + q, c = b + q, d = c + q;
    const p = re[a] + re[c], pi = im[a] + im[c], m = re[a] - re[c], mi = im[a] - im[c];
    const u = re[b] + re[d], ui = im[b] + im[d], v = re[b] - re[d], vi = im[b] - im[d];
    re[a] = p + u; im[a] = pi + ui;
    const x = m + vi, xi = mi - v, y = p - u, yi = pi - ui, z = m - vi, zi = mi + v;
    re[b] = x * t[k] - xi * t[k + 1]; im[b] = x * t[k + 1] + xi * t[k];
    re[c] = y * t[k + 2] - yi * t[k + 3]; im[c] = y * t[k + 3] + yi * t[k + 2];
    re[d] = z * t[k + 4] - zi * t[k + 5]; im[d] = z * t[k + 5] + zi * t[k + 4];
  }
}
function bstage(re, im, s, n) {
  const q = n >> 2, t = tw(n);
  for (let j = 0, k = 0; j < q; j++, k += 6) {
    const a = s + j, b = a + q, c = b + q, d = c + q;
    const br = re[b] * t[k] - im[b] * t[k + 1], bi = re[b] * t[k + 1] + im[b] * t[k];
    const cr = re[c] * t[k + 2] - im[c] * t[k + 3], ci = re[c] * t[k + 3] + im[c] * t[k + 2];
    const dr = re[d] * t[k + 4] - im[d] * t[k + 5], di = re[d] * t[k + 5] + im[d] * t[k + 4];
    const p = re[a] + cr, pi = im[a] + ci, m = re[a] - cr, mi = im[a] - ci, u = br + dr, ui = bi + di, v = br - dr, vi = bi - di;
    re[a] = p + u; im[a] = pi + ui; re[b] = m + vi; im[b] = mi - v;
    re[c] = p - u; im[c] = pi - ui; re[d] = m - vi; im[d] = mi + v;
  }
}
function fwd(re, im, s = 0, n = re.length) {
  if (n > 4096) { fstage(re, im, s, n); const q = n >> 2; for (let i = 0; i < 4; i++) fwd(re, im, s + i * q, q); return; }
  let m = n;
  for (; m >= 4; m >>= 2) for (let i = s; i < s + n; i += m) fstage(re, im, i, m);
  if (m === 2) pairs(re, im, s, n);
}
function bwd(re, im, s = 0, n = re.length) {
  if (n > 4096) { const q = n >> 2; for (let i = 0; i < 4; i++) bwd(re, im, s + i * q, q); bstage(re, im, s, n); return; }
  let m = 4;
  if (Math.log2(n) & 1) { pairs(re, im, s, n); m = 8; }
  for (; m <= n; m <<= 2) for (let i = s; i < s + n; i += m) bstage(re, im, i, m);
}

let WIN = null;
// power spectrum (bins k0..k1) of x, two real frames per FFT; loud = mean of the loudest 30 % of frames only
function spectrum(x, k0, k1, loud) {
  WIN ||= Float64Array.from({ length: N }, (_, i) => 0.5 - 0.5 * Math.cos(2 * Math.PI * i / N));
  const hop = N / 2, nf = Math.floor((x.length - N) / hop) + 1, K = k1 - k0, re = new Float64Array(N), im = new Float64Array(N), ord = order(N);
  const frames = loud ? [] : null, tot = new Float64Array(Math.max(0, nf)), out = new Float64Array(K);
  for (let f = 0; f < nf; f += 2) {
    const a = f * hop, b = a + hop, two = f + 1 < nf;
    for (let i = 0; i < N; i++) { re[i] = x[a + i] * WIN[i]; im[i] = two ? x[b + i] * WIN[i] : 0; }
    fwd(re, im);
    const pa = loud ? new Float32Array(K) : out, pb = loud ? new Float32Array(K) : out;
    const lo = loud ? 1 : k0, hi = loud ? N / 2 : k1;
    let ta = 0, tb = 0;
    for (let k = lo; k < hi; k++) {
      const u = ord[k], m = ord[N - k], ar = 0.5 * (re[u] + re[m]), ai = 0.5 * (im[u] - im[m]), br = 0.5 * (im[u] + im[m]), bi = 0.5 * (re[m] - re[u]);
      const A = ar * ar + ai * ai, B = br * br + bi * bi;
      ta += A; tb += B;
      if (k >= k0 && k < k1) { pa[k - k0] += A; if (two) pb[k - k0] += B; }
    }
    tot[f] = ta; if (two) tot[f + 1] = tb;
    if (loud) { frames.push(pa); if (two) frames.push(pb); }
  }
  if (!loud) { for (let k = 0; k < K; k++) out[k] /= Math.max(1, nf); return out; }
  const thr = Float64Array.from(tot).sort()[Math.floor(0.7 * nf)];
  let c = 0;
  frames.forEach((F, i) => { if (tot[i] >= thr) { c++; for (let k = 0; k < K; k++) out[k] += F[k]; } });
  for (let k = 0; k < K; k++) out[k] /= Math.max(1, c);
  return out;
}

// the smooth line (dB) over the band spectrum d
function drawLine(d, df, margin) {
  const K = d.length, h = Math.floor(300 / df), size = 2 * h + 1, rank = Math.floor(size * 0.85), p = new Float64Array(K);
  const refl = (i) => (i < 0 ? -1 - i : i >= K ? 2 * K - 1 - i : i), arr = [];
  const at = (v) => { let a = 0, b = arr.length; while (a < b) { const m = (a + b) >> 1; if (arr[m] < v) a = m + 1; else b = m; } return a; };
  for (let i = -h; i <= h; i++) { const v = d[refl(i)]; arr.splice(at(v), 0, v); }
  for (let k = 0; k < K; k++) {
    p[k] = arr[rank];
    arr.splice(at(d[refl(k - h)]), 1);
    const v = d[refl(k + h + 1)]; arr.splice(at(v), 0, v);
  }
  const sg = 250 / df, r = Math.round(4 * sg), w = new Float64Array(2 * r + 1);
  let sum = 0; for (let i = -r; i <= r; i++) sum += w[i + r] = Math.exp(-0.5 * (i / sg) ** 2);
  const out = new Float64Array(K);
  for (let k = 0; k < K; k++) { let a = 0; for (let i = -r; i <= r; i++) a += w[i + r] * p[refl(k + i)]; out[k] = a / sum + margin; }
  return out;
}

// spectrum (real, length CONV) of the centred linear-phase FIR with gain g (dB, bins k0.. of N), 0 dB elsewhere
let FIRWIN = null;
function firSpectrum(g, k0) {
  const M = 131072, r = M / N, re = new Float64Array(M), im = new Float64Array(M), ord = order(M);
  const lin = (k) => (k < k0 || k >= k0 + g.length ? 1 : 10 ** (g[k - k0] / 20));
  for (let k = 0; k < N / 2; k++) { const a = lin(k), b = lin(k + 1); for (let j = 0; j < r; j++) re[k * r + j] = a + (b - a) * j / r; }
  re[M / 2] = 1;
  for (let i = 1; i < M / 2; i++) re[M - i] = re[i];
  fwd(re, im); // real and even: forward = inverse
  const h = (TAPS - 1) / 2, hr = new Float64Array(CONV), hi = new Float64Array(CONV);
  FIRWIN ||= Float64Array.from({ length: h + 1 }, (_, i) => 0.5 + 0.5 * Math.cos(Math.PI * i / h));
  for (let i = -h; i <= h; i++) hr[(i + CONV) % CONV] = re[ord[(i + M) % M]] / M * FIRWIN[Math.abs(i)]; // zero delay
  fwd(hr, hi);
  return hr; // in fwd() order, like the signal it multiplies
}
const CBUF = [new Float64Array(CONV), new Float64Array(CONV)];
// filter two real signals at once (a in re, b in im); returns Float32Arrays, zero delay
function filterPair(a, b, H) {
  const h = (TAPS - 1) / 2, step = CONV - 2 * h, n = a.length, oa = new Float32Array(n), ob = new Float32Array(n);
  const re = CBUF[0], im = CBUF[1];
  for (let s = 0; s < n; s += step) {
    for (let i = 0; i < CONV; i++) { const k = s - h + i, ok = k >= 0 && k < n; re[i] = ok ? a[k] : 0; im[i] = ok ? b[k] : 0; }
    fwd(re, im);
    for (let i = 0; i < CONV; i++) { re[i] *= H[i]; im[i] *= H[i]; }
    bwd(im, re); // inverse
    const e = Math.min(step, n - s);
    for (let i = 0; i < e; i++) { oa[s + i] = re[i + h] / CONV; ob[s + i] = im[i + h] / CONV; }
  }
  return [oa, ob];
}
// one mono signal: its two halves run together (half the FFT work)
function filterMono(x, H) {
  const n = x.length, half = n >> 1, pad = TAPS >> 1, b0 = Math.max(0, half - pad), len = Math.max(half + pad, n - b0);
  const a = new Float32Array(len), b = new Float32Array(len);
  a.set(x.subarray(0, Math.min(n, half + pad))); b.set(x.subarray(b0));
  const [oa, ob] = filterPair(a, b, H), out = new Float32Array(n);
  out.set(oa.subarray(0, half)); out.set(ob.subarray(half - b0, n - b0), half);
  return out;
}

// bins of the tones above the line c that sit on the 50 Hz grid (peak ±3 bins; within 1 Hz, peak place by parabola)
function gridBins(d, c, df, k0) {
  const on = new Uint8Array(d.length);
  for (let i = 3; i < d.length - 3; i++) {
    if (!(d[i] > c[i] && d[i] >= d[i - 1] && d[i] > d[i + 1])) continue;
    const a = d[i - 1], b = d[i], e = d[i + 1], hz = df * (i + k0 + 0.5 * (a - e) / (a - 2 * b + e));
    if (Math.abs(hz - 50 * Math.round(hz / 50)) <= 1) on.fill(1, i - 3, i + 4);
  }
  return on;
}
// gain (dB per bin) that brings the spectrum down to its line; iterated because the FFT window leaks
function solveGain(M, fs, margin, loud, its, more) {
  const df = fs / N, k0 = Math.floor(6000 / df), k1 = Math.min(N / 2, Math.ceil(18200 / df)), K = k1 - k0;
  const db = (P) => Float64Array.from(P, (p) => 10 * Math.log10(p + 1e-20));
  const d0 = db(spectrum(M, k0, k1, loud)), c = drawLine(d0, df, margin), g = new Float64Array(K), on = more ? null : gridBins(d0, c, df, k0);
  let d = d0, any = false;
  for (let it = 0; it < its; it++) {
    if (it) d = db(spectrum(filterMono(M, firSpectrum(g, k0)), k0, k1, loud));
    for (let k = 0; k < K; k++) {
      const f = (k + k0) * df, w = Math.max(0, Math.min(1, (f - LINE_LO) / 300, (LINE_HI - f) / 300));
      if (!(d0[k] > c[k]) || !w || (on && !on[k])) continue;
      any = true;
      g[k] = Math.max(-MAX_CUT, Math.min(0, g[k] - (d[k] - c[k]) * w));
    }
    if (!any) return null;
  }
  return { g, k0 };
}
const scaled = (g, amount) => (amount >= 1 ? g : g.map((v) => v * amount)); // amount: share (0-1) of the cut
const mono = (L, R) => { const m = new Float32Array(L.length); for (let i = 0; i < m.length; i++) m[i] = 0.5 * (L[i] + R[i]); return m; };

// The FIR is 1.5 s long, so what it takes out of a loud moment also leaks into the quiet around it. Short frames: where the
// removed part is not smaller than the source itself, it is not removed there. y (what is left) is updated in place.
function keepQuiet(x, y, fs) {
  const w = 512 * Math.max(1, Math.round(fs / 48000)), hop = w / 4, H = w / 2, n = x[0].length, ord = order(w), tiny = 1e-20 * H * H;
  const win = Float64Array.from({ length: w }, (_, i) => 0.5 - 0.5 * Math.cos(2 * Math.PI * i / w));
  const f64 = (k) => new Float64Array(k), sr = f64(w), si = f64(w), dr = f64(w), di = f64(w), er = f64(w), ei = f64(w);
  const ps = [f64(H + 1), f64(H + 1)], pd = [f64(H + 1), f64(H + 1)], g = [f64(H + 1), f64(H + 1)], acc = [f64(w), f64(w)];
  const power = (re, im, P) => { // of the two real signals in re and im
    for (let k = 0; k <= H; k++) {
      const u = ord[k], m = ord[(w - k) % w], ar = re[u] + re[m], ai = im[u] - im[m], br = im[u] + im[m], bi = re[m] - re[u];
      P[0][k] = 0.25 * (ar * ar + ai * ai); P[1][k] = 0.25 * (br * br + bi * bi);
    }
  };
  const near = (P, k) => { let s = 0; for (let j = Math.max(0, k - 2); j <= Math.min(H, k + 2); j++) s += P[j]; return s / 5; };
  for (let s = -3 * hop; s < n; s += hop) {
    for (let i = 0; i < w; i++) {
      const k = s + i, ok = k >= 0 && k < n;
      sr[i] = ok ? x[0][k] * win[i] : 0; si[i] = ok ? x[1][k] * win[i] : 0;
      dr[i] = ok ? (x[0][k] - y[0][k]) * win[i] : 0; di[i] = ok ? (x[1][k] - y[1][k]) * win[i] : 0;
    }
    fwd(sr, si); fwd(dr, di);
    power(sr, si, ps); power(dr, di, pd);
    for (let c = 0; c < 2; c++) for (let k = 0; k <= H; k++) g[c][k] = Math.max(0, Math.min(1, (near(ps[c], k) / (near(pd[c], k) + tiny) - 1) / 3));
    for (let k = 0; k < w; k++) { // left * its gain + i * right * its gain
      const u = ord[k], m = ord[(w - k) % w], q = k <= H ? k : w - k, a = 0.5 * g[0][q], b = 0.5 * g[1][q];
      const ar = a * (dr[u] + dr[m]), ai = a * (di[u] - di[m]), br = b * (di[u] + di[m]), bi = b * (dr[m] - dr[u]);
      er[u] = ar - bi; ei[u] = ai + br;
    }
    bwd(ei, er); // inverse
    for (let i = 0; i < w; i++) { acc[0][i] += er[i] * win[i]; acc[1][i] += ei[i] * win[i]; }
    for (let i = 0; i < hop; i++) { // done with these samples (sum of the squared windows = 1.5)
      const k = s + i;
      if (k >= 0 && k < n) for (let c = 0; c < 2; c++) y[c][k] = x[c][k] - acc[c][i] / (1.5 * w);
    }
    for (const a of acc) { a.copyWithin(0, hop); a.fill(0, w - hop); }
  }
}

// { L, R } with the tones above the line taken down to it.
//   lineDb: moves the line (dB; < 0 lower = cuts more, > 0 higher = cuts less), amount: 0-1 share of the cut
//   more: false = only the 50 Hz grid tones, stereo difference kept; true = everything above the line
export function lineCeiling(L, R, fs, { lineDb = 0, amount = 1, more = false } = {}, onProgress = () => {}) {
  const n = L.length;
  if (!(amount > 0) || n < 4 * N || fs / 2 < LINE_HI) return { L, R };
  let y = [L, R];
  const s1 = solveGain(mono(L, R), fs, WHOLE_MARGIN + lineDb, true, 4, more);
  onProgress(0.4);
  if (s1) y = filterPair(L, R, firSpectrum(scaled(s1.g, amount), s1.k0));
  onProgress(0.5);
  const W = 20 * fs, hop = W / 2, pad = 2 * fs, oL = new Float32Array(n), oR = new Float32Array(n), ww = new Float32Array(n);
  for (let a = -hop; a < n; a += hop) {
    const i0 = Math.max(a, 0), i1 = Math.min(a + W, n);
    if (i1 - i0 < fs) continue;
    const p0 = Math.max(i0 - pad, 0), p1 = Math.min(i1 + pad, n), sL = y[0].subarray(p0, p1), sR = y[1].subarray(p0, p1);
    let pk = 0; for (let i = i0; i < i1; i++) pk = Math.max(pk, Math.abs(y[0][i]), Math.abs(y[1][i]));
    let z = [sL, sR].map((x) => ({ x, off: p0 }));
    if (i1 - i0 > 8 * fs && pk > 0.01) {
      const s = solveGain(mono(sL, sR), fs, SEC_MARGIN + lineDb, false, 2, more);
      if (s) { // only the 20 s plus the FIR's reach
        const e0 = Math.max(p0, i0 - TAPS), e1 = Math.min(p1, i1 + TAPS), o = filterPair(y[0].subarray(e0, e1), y[1].subarray(e0, e1), firSpectrum(scaled(s.g, amount), s.k0));
        z = o.map((x) => ({ x, off: e0 }));
      }
    }
    for (let i = i0; i < i1; i++) {
      const w = 0.5 - 0.5 * Math.cos(2 * Math.PI * (i - a) / W);
      oL[i] += z[0].x[i - z[0].off] * w; oR[i] += z[1].x[i - z[1].off] * w; ww[i] += w;
    }
    onProgress(0.5 + 0.5 * Math.min(1, i1 / n));
  }
  for (let i = 0; i < n; i++) {
    if (ww[i] > 1e-6) { oL[i] /= ww[i]; oR[i] /= ww[i]; } else { oL[i] = y[0][i]; oR[i] = y[1][i]; }
  }
  keepQuiet([L, R], [oL, oR], fs);
  if (!more) for (let i = 0; i < n; i++) { const m = 0.5 * (oL[i] - L[i] + oR[i] - R[i]); oL[i] = L[i] + m; oR[i] = R[i] + m; }
  return { L: oL, R: oR };
}
