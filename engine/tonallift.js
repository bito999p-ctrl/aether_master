// Copyright (c) 2026 Sonografica. All rights reserved.
// Tonal clarity lift (2026-12-07): the clarity lift (prescribe clarityLift: clarLoDb at CLAR_LO_HZ, clarHiDb at CLAR_HI_HZ)
// applied only to what is tonal. User on クリームソーダ with the plain static bells: 「オープンハイハットの音がペラい感じ、
// 元々ペラかったんだけど、強くなった」 — the bells lifted the hats' noise wash with the vocal / guitar outline.
// STFT (N 4096 / H 1024, Hann in and out). Per frame, on the mid: each bin's level over the log-mean of its +-1/6-octave
// neighbourhood. Noise (hat wash, Suno grain) scatters around that mean; notes and their partials stand above it. The
// lift curve (the two bells' response, dB) is scaled per bin by t = clamp((excess - T0) / TW, 0, 1): a bin 9 dB or more
// over its neighbourhood gets the full lift, one at or under 3 dB none. The same gains go to L and R (image kept).
// 2026-12-07 (v2, user on プリン v1: 「0:50〜声が割れてるような機械的な音」「ハイハットも全体的に機械音、サビのオープンハイハットで
// 機械っぽい異音」): judged per single frame, noise bins crossed the threshold at random (synthetic noise / hats got ~35 % of
// the lift, flickering frame to frame = musical noise). Now each bin's mid power is smoothed over time first (symmetric
// exponential, tau 3 frames ~70 ms, +-L frames of look-ahead via a ring buffer): noise settles to its mean and gets ~2 %,
// steady and vibrato tones still get 100 %, the mask no longer flickers.
// Runs on the source after gloss / line / drift (session.ensureLine), before the chain, so the de-ess, resonance and
// bright bells see what it brings up.
import { design } from './filters.js';
import { magDb, CLAR_LO_HZ, CLAR_HI_HZ } from './chain.js';

const N = 4096, H = 1024, NB = N / 2 + 1, T0 = 3, TW = 6, OLA = 1.5; // sum of Hann^2 at 75 % overlap
// time smoothing of the power the mask is judged on: exp(-|j| / ST) over j = -SL..SL frames
// Share of the lift every bin gets (noise included); tonal bins rise to 100 %. Per song from the noise-like share of the
// source's 3-8 kHz (bins < 3 dB over the 1/6-oct log-mean), against the 35 majors (major_noise.py 2026-12-07: P50 0.22,
// P90 0.24): at or under the majors' median the noise rises with the notes (TMIN 0.6: プリン 0.22 -> outline reached,
// noise still under the majors' P10); at P90 and over only the notes do (TMIN 0.2: クリームソーダ 0.25, its noise wash is
// the 「ペラい」 hats and Suno grain). Version 2026-12-07.4 = 0 (notes only) read as 「全体薄い」 on プリン.
// 2026-12-07 (user on プリン A, TMIN 0.54: 「0:49〜 ボーカルが強い所とオープンハイハットが機械音」): a partial floor leaves a
// comb of gains across the bins (notes +6, the rest +3), heard on dense loud highs. A song whose noise share is at the
// majors' median has nothing to keep down, so it gets the plain lift (TMIN 1, no comb); the floor falls to 0.2 at 0.25.
const NF_MED = 0.22, NF_HI = 0.25, TMIN_HI = 1, TMIN_LO = 0.2, TONAL_PLAIN = 0.8;
// noise-like share of 3-8 kHz in the mid, every 4th frame (the scorecard's measure)
export function noiseShare(L, R, fs) {
  const n = L.length, re = new Float64Array(N), im = new Float64Array(N), d = new Float64Array(NB), c = new Float64Array(NB + 1);
  const b0 = Math.ceil((3000 * N) / fs), b1 = Math.floor((8000 * N) / fs);
  let nz = 0, tot = 0;
  for (let off = 0; off + N <= n; off += 4 * N) {
    for (let i = 0; i < N; i++) { re[i] = 0.5 * (L[off + i] + R[off + i]) * WIN[i]; im[i] = 0; }
    fft(re, im, false);
    for (let k = 0; k < NB; k++) d[k] = 10 * Math.log10(re[k] * re[k] + im[k] * im[k] + 1e-20);
    c[0] = 0; for (let k = 0; k < NB; k++) c[k + 1] = c[k] + d[k];
    for (let k = b0; k <= b1; k++) {
      const lo = Math.max(1, Math.floor(k * 2 ** (-1 / 6))), hi = Math.min(NB - 1, Math.ceil(k * 2 ** (1 / 6)));
      const p = 10 ** (d[k] / 10); tot += p;
      if (d[k] - (c[hi + 1] - c[lo]) / (hi - lo + 1) < 3) nz += p;
    }
  }
  return tot > 0 ? nz / tot : NF_MED;
}
export function tminFor(share) {
  const u = Math.min(1, Math.max(0, (share - NF_MED) / (NF_HI - NF_MED)));
  return TMIN_HI + (TMIN_LO - TMIN_HI) * u;
}
const ST = 3, SL = 8, SW = Float64Array.from({ length: 2 * SL + 1 }, (_, i) => Math.exp(-Math.abs(i - SL) / ST));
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
  if (inv) for (let i = 0; i < N; i++) { re[i] /= N; im[i] /= N; }
}

// lift curve (dB) of the two clarity bells at bin k
export function clarCurve(lo, hi, fs) {
  const c = new Float64Array(NB), bl = lo ? design('peaking', fs, CLAR_LO_HZ, 0.8, lo) : null, bh = hi ? design('peaking', fs, CLAR_HI_HZ, 0.9, hi) : null;
  for (let k = 1; k < NB; k++) { const f = (k * fs) / N; c[k] = (bl ? magDb(bl, f, fs) : 0) + (bh ? magDb(bh, f, fs) : 0); }
  return c;
}

// TONAL.mode (test switch, 2026-12-07): 'floor' = the per-song TMIN above; 'denoise' (user's idea: take the noise down at
// the line stage, before any EQ, then lift plainly) = the lift goes on every bin (TMIN 1) and the noise-like bins of
// 3-10 kHz are first taken down by D dB so the 3-8k noise share of this input meets the majors' median (cap 4 dB).
export const TONAL = { mode: 'floor' };
const DN_LO = 3000, DN_HI = 10000, DN_CAP = 4;
// srcShare: the noise share of the song as given (session passes it: gloss / line raise it, プリン 0.225 -> 0.249)
export function tonalLift(L, R, fs, lo, hi, onProgress = () => {}, srcShare = null) {
  const n = L.length, curve = clarCurve(lo, hi, fs), here = noiseShare(L, R, fs);
  const den = TONAL.mode === 'denoise', t0 = den ? 1 : tminFor(srcShare ?? here);
  // 2026-12-08.1 (local chain J): near the majors' median (floor >= TONAL_PLAIN) the lift is plain. A floor of ~0.9 left a
  // comb of gains (notes vs the rest) that flickered: local G vs G0 flicker 0.2, J (plain) passes and was approved.
  const TMIN = t0 >= TONAL_PLAIN ? 1 : t0;
  // noise reduction depth: nz * r / (nz * r + rest) = NF_MED  ->  r = NF_MED (1 - s) / (s (1 - NF_MED))
  const D = den && here > NF_MED ? Math.min(DN_CAP, -10 * Math.log10((NF_MED * (1 - here)) / (here * (1 - NF_MED)))) : 0;
  const dLo = Math.floor((DN_LO * N) / fs), dHi = Math.ceil((DN_HI * N) / fs);
  const kLo = Math.max(1, Math.floor((600 * N) / fs)), kHi = Math.min(NB - 1, Math.ceil((14000 * N) / fs)); // the curve is ~0 outside
  // +-1/6 octave neighbourhood per bin
  const a0 = new Int32Array(NB), a1 = new Int32Array(NB);
  for (let k = 0; k < NB; k++) { a0[k] = Math.max(1, Math.floor(k * 2 ** (-1 / 6))); a1[k] = Math.min(NB - 1, Math.ceil(k * 2 ** (1 / 6))); }
  const oL = new Float32Array(n), oR = new Float32Array(n);
  // ring of 2*SL+1 analysed frames: spectra (bins 0..NB-1) and mid power, so frame o is smoothed with o-SL..o+SL
  const RS = 2 * SL + 1, ring = [];
  for (let i = 0; i < RS; i++) ring.push({ rl: new Float64Array(NB), il: new Float64Array(NB), rr: new Float64Array(NB), ir: new Float64Array(NB), pw: new Float64Array(NB) });
  const reL = new Float64Array(N), imL = new Float64Array(N), reR = new Float64Array(N), imR = new Float64Array(N);
  const dbm = new Float64Array(NB), cum = new Float64Array(NB + 1), g = new Float64Array(NB), S = new Float64Array(NB);
  const frames = Math.ceil((n + N) / H);
  for (let fr = 0; fr < frames + SL; fr++) {
    if (fr < frames) {
      const off = fr * H - N, sl = ring[fr % RS]; // frames start N before the song so the first samples get full overlap
      for (let i = 0; i < N; i++) {
        const j = off + i, w = WIN[i];
        reL[i] = j >= 0 && j < n ? L[j] * w : 0; reR[i] = j >= 0 && j < n ? R[j] * w : 0; imL[i] = 0; imR[i] = 0;
      }
      fft(reL, imL, false); fft(reR, imR, false);
      for (let k = 0; k < NB; k++) {
        sl.rl[k] = reL[k]; sl.il[k] = imL[k]; sl.rr[k] = reR[k]; sl.ir[k] = imR[k];
        const mr = 0.5 * (reL[k] + reR[k]), mi = 0.5 * (imL[k] + imR[k]);
        sl.pw[k] = mr * mr + mi * mi;
      }
    }
    const o = fr - SL;
    if (o < 0) continue;
    // time-smoothed mid power of frame o
    S.fill(0); let ws = 0;
    for (let j = -SL; j <= SL; j++) {
      const q = o + j;
      if (q < 0 || q >= frames) continue;
      const w = SW[j + SL], pw = ring[q % RS].pw; ws += w;
      for (let k = 0; k < NB; k++) S[k] += w * pw[k];
    }
    for (let k = 0; k < NB; k++) dbm[k] = 10 * Math.log10(S[k] / ws + 1e-20);
    cum[0] = 0; for (let k = 0; k < NB; k++) cum[k + 1] = cum[k] + dbm[k];
    for (let k = 0; k < NB; k++) {
      const inDn = D > 0 && k >= dLo && k <= dHi;
      if (!inDn && (k < kLo || k > kHi || Math.abs(curve[k]) < 0.01)) { g[k] = 1; continue; }
      const floor = (cum[a1[k] + 1] - cum[a0[k]]) / (a1[k] - a0[k] + 1);
      const tt = Math.min(1, Math.max(0, (dbm[k] - floor - T0) / TW)), t = TMIN + (1 - TMIN) * tt;
      g[k] = 10 ** ((curve[k] * t - (inDn ? D * (1 - tt) : 0)) / 20);
    }
    const sl = ring[o % RS];
    for (let k = 0; k < NB; k++) { reL[k] = sl.rl[k] * g[k]; imL[k] = sl.il[k] * g[k]; reR[k] = sl.rr[k] * g[k]; imR[k] = sl.ir[k] * g[k]; }
    for (let k = 1; k < N / 2; k++) { const m = N - k; reL[m] = reL[k]; imL[m] = -imL[k]; reR[m] = reR[k]; imR[m] = -imR[k]; }
    fft(reL, imL, true); fft(reR, imR, true);
    const off = o * H - N;
    for (let i = 0; i < N; i++) {
      const j = off + i;
      if (j < 0 || j >= n) continue;
      const w = WIN[i] / OLA;
      oL[j] += reL[i] * w; oR[j] += reR[i] * w;
    }
    if ((o & 255) === 0) onProgress(o / frames);
  }
  onProgress(1);
  return { L: oL, R: oR, tmin: TMIN, share: here, denoiseDb: D };
}
