// Copyright (c) 2026 Sonografica. All rights reserved.
// Polish (磨き上げ; internal name gloss, param glossMix): smooths the grainy, chirpy top of codec / AI-generated audio (2026-12-05).
// Own design built from three plain rules in an STFT (N 1024 / H 256, Mid and Side), all applied as per-bin gains:
//  1. valley fill: bins sunk more than 6 dB under the upper envelope across frequency are lifted toward it (max 6 dB),
//     above ~1.5-3 kHz and only where the envelope is above an absolute floor
//  2. high-band dynamics: the 4-16 kHz band is pulled down about 1 dB on each hit, back within ~20-30 ms, and the tail
//     lifted a little; louder passages get a little more than quiet ones (fast/slow followers of the band level)
//  3. per-bin evening: a bin that stands above its neighbours, or jumps above its own recent level, is taken down a
//     little; one that sits below is lifted (causal, no extra latency)
// The rules were picked by looking at how such cleaners move the spectrum around attacks and between bins; the
// user's ears could not tell the variants apart, the time x frequency gain maps could. No static high lift here: the
// tone / high-lift auto pass sets the overall brightness.
// Runs on the source before the chain (session.ensureLine), so preview and export hear the same.
//   amount: 0-1.5, scales every gain (dB).

const N = 1024, H = 256, F = N / 2 + 1, WSUM = N / 2; // periodic Hann; WSUM = sum(window) (scipy 'spectrum' scale)
const FILL = { thr: 6, maxlift: 6, w: 5, floor: -85, lo: 1500 };
const COMP = { k: 0.3, tauF: 0.005, tauS: 0.03, lev: 0.1, tauL: 1.0, gmax: 3, lo: 2000, full: 6000 };
const PB = { a: 0.1, b: 0.1, nf: 9, nt: 9, gmax: 6, floor: -85, lo: 1500 };

const WIN = new Float64Array(N);
for (let k = 0; k < N; k++) WIN[k] = 0.5 - 0.5 * Math.cos((2 * Math.PI * k) / N);
const BITS = Math.log2(N), REV = new Uint32Array(N), COS = new Float64Array(N / 2), SIN = new Float64Array(N / 2);
for (let i = 0; i < N; i++) { let r = 0; for (let b = 0; b < BITS; b++) r |= ((i >> b) & 1) << (BITS - 1 - b); REV[i] = r; }
for (let i = 0; i < N / 2; i++) { COS[i] = Math.cos((2 * Math.PI * i) / N); SIN[i] = -Math.sin((2 * Math.PI * i) / N); }
function fft(re, im, inv) {
  for (let i = 0; i < N; i++) { const j = REV[i]; if (j > i) { let t = re[i]; re[i] = re[j]; re[j] = t; t = im[i]; im[i] = im[j]; im[j] = t; } }
  const sg = inv ? -1 : 1;
  for (let size = 2; size <= N; size <<= 1) {
    const half = size >> 1, step = N / size;
    for (let st = 0; st < N; st += size) {
      for (let k = 0; k < half; k++) {
        const c = COS[k * step], s = sg * SIN[k * step], a = st + k, b = a + half;
        const tr = re[b] * c - im[b] * s, ti = re[b] * s + im[b] * c;
        re[b] = re[a] - tr; im[b] = im[a] - ti; re[a] += tr; im[a] += ti;
      }
    }
  }
}

// STFT with N/2 zero padding at both ends (scipy boundary='zeros'): T frames, bins stored [t * F + k]
function stft(x) {
  const n = x.length, T = Math.floor((n + N) / H) + 1, re = new Float32Array(T * F), im = new Float32Array(T * F);
  const fr = new Float64Array(N), fi = new Float64Array(N);
  for (let t = 0; t < T; t++) {
    const base = t * H - N / 2;
    for (let k = 0; k < N; k++) { const j = base + k; fr[k] = j >= 0 && j < n ? x[j] * WIN[k] : 0; fi[k] = 0; }
    fft(fr, fi, false);
    for (let k = 0; k < F; k++) { re[t * F + k] = fr[k] / WSUM; im[t * F + k] = fi[k] / WSUM; }
  }
  return { re, im, T };
}
function istft(re, im, T, n) {
  const out = new Float64Array(n), norm = new Float64Array(n), fr = new Float64Array(N), fi = new Float64Array(N);
  for (let t = 0; t < T; t++) {
    for (let k = 0; k < F; k++) { fr[k] = re[t * F + k] * WSUM; fi[k] = im[t * F + k] * WSUM; }
    for (let k = 1; k < N / 2; k++) { fr[N - k] = fr[k]; fi[N - k] = -fi[k]; }
    fi[0] = 0; fi[N / 2] = 0;
    fft(fr, fi, true);
    const base = t * H - N / 2;
    for (let k = 0; k < N; k++) { const j = base + k; if (j >= 0 && j < n) { out[j] += (fr[k] / N) * WIN[k]; norm[j] += WIN[k] * WIN[k]; } }
  }
  for (let j = 0; j < n; j++) out[j] = norm[j] > 1e-10 ? out[j] / norm[j] : 0;
  return out;
}

// scipy.ndimage 'reflect' index (d c b a | a b c d | d c b a)
const refl = (i, n) => (i < 0 ? -i - 1 : i >= n ? 2 * n - i - 1 : i);
const ramp = (f, lo, hi) => Math.min(1, Math.max(0, Math.log2(Math.max(f, 1) / lo) / Math.log2(hi / lo)));

// per-channel gains (dB, [t * F + k]) of rule 1 (valley fill) and rule 3 (per-bin evening), from this channel's own spectrum
function binGains(P, T, fs) {
  const G = new Float32Array(T * F), fill = new Float32Array(T * F), f = (k) => (k * fs) / N;
  const wF = Float64Array.from({ length: F }, (_, k) => ramp(f(k), FILL.lo, 2 * FILL.lo));
  const wP = Float64Array.from({ length: F }, (_, k) => ramp(f(k), PB.lo, 2 * PB.lo));
  const mx = new Float64Array(F), env = new Float64Array(F), win = new Float64Array(PB.nf);
  const hw = FILL.w >> 1, hn = PB.nf >> 1, al = Math.exp(-1 / PB.nt), A = new Float64Array(F);
  for (let k = 0; k < F; k++) A[k] = P[k]; // causal recent level of each bin, starts at frame 0
  for (let t = 0; t < T; t++) {
    const o = t * F;
    for (let k = 0; k < F; k++) { let m = -Infinity; for (let d = -hw; d <= hw; d++) m = Math.max(m, P[o + refl(k + d, F)]); mx[k] = m; }
    for (let k = 0; k < F; k++) { let s = 0; for (let d = -hw; d <= hw; d++) s += mx[refl(k + d, F)]; env[k] = s / FILL.w; }
    for (let k = 0; k < F; k++) {
      const p = P[o + k];
      fill[o + k] = Math.min(FILL.maxlift, Math.max(0, env[k] - p - FILL.thr)) * wF[k] * Math.min(1, Math.max(0, (env[k] - FILL.floor) / 10));
      for (let d = -hn; d <= hn; d++) win[d + hn] = P[o + refl(k + d, F)];
      win.sort();
      const g = Math.min(PB.gmax, Math.max(-PB.gmax, -PB.a * (p - win[hn]) - PB.b * (p - A[k])));
      G[o + k] = g * wP[k] * Math.min(1, Math.max(0, (p - PB.floor) / 10));
      A[k] = al * A[k] + (1 - al) * p;
    }
  }
  // the fill is smoothed over 3 frames (scipy uniform_filter1d, reflect) against musical noise
  for (let t = 0; t < T; t++) for (let k = 0; k < F; k++)
    G[t * F + k] += (fill[refl(t - 1, T) * F + k] + fill[t * F + k] + fill[refl(t + 1, T) * F + k]) / 3;
  return G;
}

// rule 2: one gain per frame (dB) for the high band, from the Mid spectrum
function bandGains(re, im, T, fs) {
  const k0 = Math.ceil((4000 * N) / fs), k1 = Math.min(F - 1, Math.floor((16000 * N) / fs)), E = new Float64Array(T);
  for (let t = 0; t < T; t++) { let s = 0; for (let k = k0; k <= k1; k++) { const a = re[t * F + k], b = im[t * F + k]; s += a * a + b * b; } E[t] = 10 * Math.log10(s + 1e-12); }
  const follow = (tau) => { const a = Math.exp(-H / fs / tau), y = new Float64Array(T); let s = E[0]; for (let t = 0; t < T; t++) { s = a * s + (1 - a) * E[t]; y[t] = s; } return y; };
  const fa = follow(COMP.tauF), sl = follow(COMP.tauS), lg = follow(COMP.tauL), g = new Float32Array(T);
  for (let t = 0; t < T; t++) g[t] = Math.min(COMP.gmax, Math.max(-COMP.gmax, -COMP.k * (fa[t] - sl[t]) + COMP.lev * (fa[t] - lg[t])));
  return g;
}

function glossWhole(L, R, fs, amount, onProgress) {
  const n = L.length, M = new Float64Array(n), S = new Float64Array(n);
  for (let i = 0; i < n; i++) { M[i] = 0.5 * (L[i] + R[i]); S[i] = 0.5 * (L[i] - R[i]); }
  const out = [];
  let gb = null;
  const wB = Float64Array.from({ length: F }, (_, k) => ramp((k * fs) / N, COMP.lo, COMP.full));
  [M, S].forEach((x, c) => {
    const { re, im, T } = stft(x);
    onProgress(c * 0.5 + 0.15);
    if (!gb) gb = bandGains(re, im, T, fs);
    const P = new Float32Array(T * F);
    for (let i = 0; i < P.length; i++) P[i] = 10 * Math.log10(re[i] * re[i] + im[i] * im[i] + 1e-24);
    const G = binGains(P, T, fs);
    onProgress(c * 0.5 + 0.35);
    for (let t = 0; t < T; t++) for (let k = 0; k < F; k++) {
      const i = t * F + k, g = 10 ** ((amount * (G[i] + gb[t] * wB[k])) / 20);
      re[i] *= g; im[i] *= g;
    }
    out.push(istft(re, im, T, n));
    onProgress(c * 0.5 + 0.5);
  });
  const oL = new Float32Array(n), oR = new Float32Array(n);
  for (let i = 0; i < n; i++) { oL[i] = out[0][i] + out[1][i]; oR[i] = out[0][i] - out[1][i]; }
  return { L: oL, R: oR };
}

// The whole-song STFT needs about 40 bytes a sample at once (~500 MB for 4 minutes), which made iPhone Safari reload
// the page (2026-12-05). So the song is done in 20 s blocks, each with 6 s of lead-in (every running level has
// settled, the slowest is 1 s) and a short tail; frames stay on the same hop grid, so the result matches the
// whole-song pass to well under 0.01 dB.
const BLOCK = H * Math.round(20 * 44100 / H), LEAD = H * Math.round(6 * 44100 / H), TAIL = 4 * N;
export function gloss(L, R, fs, amount = 1, onProgress = () => {}) {
  const n = L.length;
  if (n <= BLOCK + LEAD + TAIL) return glossWhole(L, R, fs, amount, onProgress);
  const oL = new Float32Array(n), oR = new Float32Array(n), nb = Math.ceil(n / BLOCK);
  for (let b = 0, i = 0; b < n; b += BLOCK, i++) {
    const s0 = Math.max(0, b - LEAD), s1 = Math.min(n, b + BLOCK + TAIL), e = Math.min(n, b + BLOCK);
    const o = glossWhole(L.subarray(s0, s1), R.subarray(s0, s1), fs, amount, (f) => onProgress((i + f) / nb));
    oL.set(o.L.subarray(b - s0, e - s0), b); oR.set(o.R.subarray(b - s0, e - s0), b);
  }
  onProgress(1);
  return { L: oL, R: oR };
}
