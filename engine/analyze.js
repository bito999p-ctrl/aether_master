// Copyright (c) 2026 Sonografica. All rights reserved.
// 2-mix diagnosis (port of aidaw_mastering.analyze without stems) and
// calibration helpers for the dynamic processors.
import { Biquad, coef } from './filters.js';
import { Punch } from './dynamics.js';
import { kPower100ms, integratedFromPowers, shortTermFromPowers, lra, truePeakDb } from './loudness.js';

// ---------------------------------------------------------------- FFT
class FFT {
  constructor(n) {
    this.n = n;
    this.rev = new Uint32Array(n);
    const bits = Math.log2(n);
    for (let i = 0; i < n; i++) {
      let r = 0;
      for (let b = 0; b < bits; b++) r |= ((i >> b) & 1) << (bits - 1 - b);
      this.rev[i] = r;
    }
    this.cos = new Float64Array(n / 2); this.sin = new Float64Array(n / 2);
    for (let i = 0; i < n / 2; i++) { this.cos[i] = Math.cos(2 * Math.PI * i / n); this.sin[i] = -Math.sin(2 * Math.PI * i / n); }
    this.re = new Float64Array(n); this.im = new Float64Array(n);
    this.win = new Float64Array(n);
    for (let i = 0; i < n; i++) this.win[i] = 0.5 - 0.5 * Math.cos(2 * Math.PI * i / n);
  }
  // power spectrum (bins 0..n/2) of x[off..off+n) with a Hann window
  power(x, off, out) {
    const n = this.n, re = this.re, im = this.im, rev = this.rev, w = this.win;
    for (let i = 0; i < n; i++) { const v = x[off + i] || 0; re[rev[i]] = v * w[i]; im[rev[i]] = 0; }
    for (let size = 2; size <= n; size <<= 1) {
      const half = size >> 1, step = n / size;
      for (let s = 0; s < n; s += size)
        for (let j = 0, k = 0; j < half; j++, k += step) {
          const a = s + j, b = a + half;
          const tr = re[b] * this.cos[k] - im[b] * this.sin[k];
          const ti = re[b] * this.sin[k] + im[b] * this.cos[k];
          re[b] = re[a] - tr; im[b] = im[a] - ti; re[a] += tr; im[a] += ti;
        }
    }
    for (let i = 0; i <= n / 2; i++) out[i] = re[i] * re[i] + im[i] * im[i];
    return out;
  }
}

const pct = (arr, p) => {
  const a = Float64Array.from(arr).sort();
  return a[Math.min(a.length - 1, Math.max(0, Math.round(p / 100 * (a.length - 1))))];
};
const median = (a) => pct(a, 50);
const db = (p) => 10 * Math.log10(p + 1e-20);

// loud-only high bands: [id, search lo, search hi, fixed centre used before 2026-12-05]
// (fizz before high: the broad cymbal band keeps 1/4 octave away from the fizz centre, so the two loud-only cuts
// don't land on one spot; Bullet Line put both at ~10 kHz, 3 + 2.3 dB, 2026-12-05). high starts at 7 kHz: below it the
// loud-part growth is often the chorus vocal, not cymbals (Bullet Line moved a 3 dB cut to 6.45 kHz)
export const BAND_RANGES = [['fizz', 8500, 10500, 9500], ['high', 7000, 11000, 8000], ['deess', 5000, 9000, 7000],
  ['top', 10500, 12500, 11300], ['hat', 7500, 13000, 10000]];
function smooth(a, w) { // centred moving average (odd w)
  const h = w >> 1, n = a.length, out = new Float64Array(n), cs = new Float64Array(n + 1);
  for (let i = 0; i < n; i++) cs[i + 1] = cs[i] + a[i];
  for (let i = 0; i < n; i++) {
    const lo = Math.max(0, i - h), hi = Math.min(n - 1, i + h);
    out[i] = (cs[hi + 1] - cs[lo]) / (hi - lo + 1);
  }
  return out;
}

// top-n local maxima of score in [lo,hi) at least minOct apart
function pickPeaks(freqs, score, lo, hi, n, minOct, minScore) {
  const idx = [];
  for (let k = 0; k < freqs.length; k++) if (freqs[k] >= lo && freqs[k] < hi) idx.push(k);
  idx.sort((a, b) => score[b] - score[a]);
  const picked = [];
  for (const k of idx) {
    if (score[k] < minScore || picked.length >= n) break;
    if (picked.every((j) => Math.abs(Math.log2(freqs[k] / freqs[j])) >= minOct)) picked.push(k);
  }
  return picked.sort((a, b) => a - b).map((k) => ({ hz: freqs[k], score: score[k] }));
}

export function foldBpm(bpm, lo = 70, hi = 180) {
  while (bpm > hi) bpm /= 2;
  while (bpm > 0 && bpm < lo) bpm *= 2;
  return bpm;
}

// ---------------------------------------------------------------- diagnosis
// Long-term average spectrum of the mid (for the analyser overlay): dB per bin of an 8192 FFT,
// scaled like a Web Audio AnalyserNode (magnitude / N) so it sits on the same axis.
export const LTAS_N = 8192;
export function ltas(L, R, fs) {
  const n = LTAS_N, fft = new FFT(n), nb = n / 2 + 1, buf = new Float64Array(nb), acc = new Float64Array(nb);
  const M = new Float32Array(L.length);
  for (let i = 0; i < L.length; i++) M[i] = 0.5 * (L[i] + R[i]);
  let frames = 0;
  for (let off = 0; off + n <= M.length; off += n / 2, frames++) {
    fft.power(M, off, buf);
    for (let k = 0; k < nb; k++) acc[k] += buf[k];
  }
  const out = new Float32Array(nb), norm = 1 / (Math.max(1, frames) * n * n);
  // -1.2 dB: Hann here vs Blackman in the AnalyserNode (noise-like content)
  for (let k = 0; k < nb; k++) out[k] = 10 * Math.log10(acc[k] * norm + 1e-20) - 1.2;
  return out;
}

export function diagnose(L, R, fs, onProgress = () => {}) {
  const N = L.length;
  const M = new Float32Array(N), S = new Float32Array(N);
  let peak = 0, sq = 0;
  for (let i = 0; i < N; i++) {
    M[i] = 0.5 * (L[i] + R[i]); S[i] = 0.5 * (L[i] - R[i]);
    peak = Math.max(peak, Math.abs(L[i]), Math.abs(R[i]));
    sq += L[i] * L[i] + R[i] * R[i];
  }
  const rms = Math.sqrt(sq / (2 * N));
  onProgress(0.05, 'loudness');
  const P100 = kPower100ms(L, R, fs);
  const lufs = integratedFromPowers(P100);
  const sections = [];
  for (let i = 0; i + 100 <= P100.length; i += 100) sections.push(integratedFromPowers(P100.subarray(i, i + 100)));
  const st = shortTermFromPowers(P100);
  const out = {
    fs, duration: N / fs, lufs, truePeakDb: truePeakDb(L, R), samplePeakDb: 20 * Math.log10(peak + 1e-20),
    crestDb: 20 * Math.log10(peak / (rms + 1e-20)), lra: lra(P100), sectionLufs: sections,
    shortTermMax: Math.max(...st),
  };
  onProgress(0.2, 'spectrum');

  // STFT of the mid (and side, for stereo checks)
  const nfft = 4096, hop = 2048, fft = new FFT(nfft), nb = nfft / 2 + 1;
  const freqs = Float64Array.from({ length: nb }, (_, k) => k * fs / nfft);
  const maxBin = Math.min(nb - 1, Math.ceil(16000 / (fs / nfft)));
  const frames = Math.max(1, Math.floor((N - nfft) / hop));
  const spec = new Float32Array(frames * (maxBin + 1));
  const tot = new Float64Array(frames);
  const avgM = new Float64Array(nb), avgS = new Float64Array(nb), onset = new Float64Array(frames);
  const buf = new Float64Array(nb), prev = new Float64Array(nb);
  for (let t = 0; t < frames; t++) {
    fft.power(M, t * hop, buf);
    let s = 0, flux = 0;
    for (let k = 0; k <= maxBin; k++) {
      spec[t * (maxBin + 1) + k] = buf[k];
      s += buf[k];
      const d = Math.log(buf[k] + 1e-12) - Math.log(prev[k] + 1e-12);
      if (d > 0 && k > 2) flux += d;
      prev[k] = buf[k];
    }
    for (let k = 0; k < nb; k++) avgM[k] += buf[k];
    onset[t] = flux;
    tot[t] = db(s);
    if (t % 4 === 0) { fft.power(S, t * hop, buf); for (let k = 0; k < nb; k++) avgS[k] += buf[k]; }
    if (t % 200 === 0) onProgress(0.2 + 0.5 * t / frames, 'spectrum');
  }
  for (let k = 0; k < nb; k++) { avgM[k] /= frames; avgS[k] /= Math.ceil(frames / 4); }
  const band = (P, lo, hi) => { let s = 0; for (let k = 0; k < nb; k++) if (freqs[k] >= lo && freqs[k] < hi) s += P[k]; return s; };
  const allP = band(avgM, 20, 20000);
  const BANDS = [[20, 40], [40, 80], [80, 160], [160, 320], [320, 640], [640, 1250], [1250, 2500], [2500, 5000], [5000, 10000], [10000, 16000], [16000, 22050]];
  out.bandBalance = Object.fromEntries(BANDS.map(([a, b]) => [`${a}-${b}`, db(band(avgM, a, b) / allP)]));
  out.lowHighRatioDb = db(band(avgM, 20, 250) / band(avgM, 4000, 16000));
  out.lowSideDb = db(band(avgS, 30, 150) / band(avgM, 30, 150)); // side energy in the lows
  out.highSideDb = db(band(avgS, 4500, 14000) / band(avgM, 4500, 14000));
  out.midSideDb = db(band(avgS, 500, 2000) / band(avgM, 500, 2000));
  out.presSideDb = db(band(avgS, 2000, 4500) / band(avgM, 2000, 4500));
  // mono safety: 5th percentile of the L/R correlation over 400 ms windows (silence skipped)
  {
    const W = Math.round(0.4 * fs), cs = [];
    for (let s = 0; s + W <= N; s += W) {
      let a = 0, b = 0, c = 0;
      for (let i = s; i < s + W; i++) { a += L[i] * L[i]; b += R[i] * R[i]; c += L[i] * R[i]; }
      if (a + b > 1e-4 * W) cs.push(c / Math.sqrt(a * b + 1e-30));
    }
    cs.sort((x, y) => x - y);
    out.corrP5 = cs.length ? cs[Math.floor(cs.length * 0.05)] : 1;
  }

  // low-end body peak (kick / bass core)
  let best = 0, bestHz = 60;
  for (let k = 0; k < nb; k++) if (freqs[k] >= 40 && freqs[k] < 120 && avgM[k] > best) { best = avgM[k]; bestHz = freqs[k]; }
  out.lowPeakHz = bestHz;

  // persistent resonances 2-6 kHz: bins peaky vs their neighbourhood in >30% of frames
  const share = new Float64Array(maxBin + 1);
  const row = new Float64Array(maxBin + 1);
  for (let t = 0; t < frames; t++) {
    for (let k = 0; k <= maxBin; k++) row[k] = db(spec[t * (maxBin + 1) + k]);
    const sm = smooth(row, 31);
    for (let k = 0; k <= maxBin; k++) if (row[k] - sm[k] > 5) share[k]++;
  }
  for (let k = 0; k <= maxBin; k++) share[k] /= frames;
  out.resonances = pickPeaks(freqs.subarray(0, maxBin + 1), share, 2000, 6000, 3, 1 / 12, 0.30)
    .map((r) => ({ hz: Math.round(r.hz), share: +r.score.toFixed(3) }));
  onProgress(0.8, 'dynamics');

  // loud-growth: bands / bins that jump in the loudest 15% of frames
  const loudThr = pct(tot, 85), t20 = pct(tot, 20), t70 = pct(tot, 70);
  const loud = [], typ = [];
  for (let t = 0; t < frames; t++) { if (tot[t] > loudThr) loud.push(t); else if (tot[t] > t20 && tot[t] < t70) typ.push(t); }
  const HB = [[1000, 2000], [2000, 3000], [3000, 4500], [4500, 6500], [6500, 8500], [8500, 11000], [11000, 14000]];
  const bandRel = (t, a, b) => {
    let s = 0;
    for (let k = 0; k <= maxBin; k++) if (freqs[k] >= a && freqs[k] < b) s += spec[t * (maxBin + 1) + k];
    return db(s) - tot[t];
  };
  out.growth = {};
  for (const [a, b] of HB) {
    const l = median(loud.map((t) => bandRel(t, a, b))), y = median(typ.map((t) => bandRel(t, a, b)));
    out.growth[`${a}-${b}`] = +(l - y).toFixed(2);
  }
  const Pl = new Float64Array(maxBin + 1), Pt = new Float64Array(maxBin + 1);
  for (const t of loud) for (let k = 0; k <= maxBin; k++) Pl[k] += spec[t * (maxBin + 1) + k];
  for (const t of typ) for (let k = 0; k <= maxBin; k++) Pt[k] += spec[t * (maxBin + 1) + k];
  let g = new Float64Array(maxBin + 1), gm = 0, gc = 0;
  for (let k = 0; k <= maxBin; k++) {
    g[k] = db(Pl[k] / Math.max(1, loud.length)) - db(Pt[k] / Math.max(1, typ.length));
    if (freqs[k] >= 1500 && freqs[k] < 14000) { gm += g[k]; gc++; }
  }
  for (let k = 0; k <= maxBin; k++) g[k] -= gm / gc;
  g = smooth(g, 5);
  out.harshBins = pickPeaks(freqs.subarray(0, maxBin + 1), g, 4500, 14000, 3, 1 / 3, 2.0)
    .map((r) => ({ hz: Math.round(r.hz), relGrowthDb: +r.score.toFixed(1) }));

  // Where each loud-only high band actually grows on this song (2026-12-05, "cut where it sticks out", not at a
  // fixed frequency): the bin of the largest loud-vs-typical growth inside the band's own range; the old fixed centre
  // when nothing in the range grows 0.5 dB more than the range's median.
  out.bandHz = {};
  for (const [id, lo, hi, def] of BAND_RANGES) {
    // a real peak: a local maximum (over +-3 bins) at least 1/12 octave inside the range. A slope across the range
    // used to land on its edge (first test: 6250 / 10750 / 12850 Hz), which is not something sticking out.
    let kb = -1;
    const vals = [], a = lo * 2 ** (1 / 12), b = hi * 2 ** (-1 / 12);
    for (let k = 3; k <= maxBin - 3; k++) {
      if (freqs[k] < lo || freqs[k] >= hi) continue;
      vals.push(g[k]);
      if (freqs[k] < a || freqs[k] >= b) continue;
      if (id === 'high' && Math.abs(Math.log2(freqs[k] / out.bandHz.fizz)) < 1 / 4) continue;
      let top = true;
      for (let j = 1; j <= 3; j++) if (g[k - j] > g[k] || g[k + j] > g[k]) top = false;
      if (top && (kb < 0 || g[k] > g[kb])) kb = k;
    }
    vals.sort((a, b) => a - b);
    const med = vals.length ? vals[vals.length >> 1] : 0;
    out.bandHz[id] = kb >= 0 && g[kb] - med >= 0.5 ? Math.round(freqs[kb] / 50) * 50 : def;
  }
  out.fixedPeaks = fixedPeaks(spec, tot, loud, freqs, maxBin);
  out.hfLoud = hfLoud(M, fs);
  out.clarShares = bandShares(M, fs, CLAR_BANDS);
  // loud-frame spectrum in 1/6-octave bands (each frame normalised), to predict what a tone move does
  out.loudSpec = { hz: [], db: [] };
  for (let c = 25; c < 16000; c *= 2 ** (1 / 6)) {
    const k0 = Math.ceil(c * 2 ** (-1 / 12) / freqs[1]), k1 = Math.min(maxBin, Math.ceil(c * 2 ** (1 / 12) / freqs[1]) - 1);
    let s = 0;
    for (const t of loud) { let e = 0; for (let k = k0; k <= k1; k++) e += spec[t * (maxBin + 1) + k]; s += e / 10 ** (tot[t] / 10); }
    out.loudSpec.hz.push(Math.round(c)); out.loudSpec.db.push(+db(s / Math.max(1, loud.length)).toFixed(2));
  }

  // tempo from spectral-flux autocorrelation (70-180 BPM)
  const fr = fs / hop;
  const on = onset.map((v, i) => Math.max(0, v - (i > 0 ? onset[i - 1] : 0)));
  let bestLag = 0, bestAc = -1;
  for (let bpm = 70; bpm <= 180; bpm += 0.5) {
    const lag = 60 * fr / bpm, l0 = Math.floor(lag), fracL = lag - l0;
    let ac = 0;
    for (let i = 0; i + l0 + 1 < on.length; i++) ac += on[i] * (on[i + l0] * (1 - fracL) + on[i + l0 + 1] * fracL);
    if (ac > bestAc) { bestAc = ac; bestLag = bpm; }
  }
  out.bpm = foldBpm(bestLag);

  // sub-bass profile: per-frame dominant pitch 30-120 Hz on a decimated mid
  out.bassProfile = bassProfile(M, fs);
  // onset density in the low band (sparse drums -> gentle punch)
  out.lowOnsetRate = lowOnsetRate(M, fs);
  // band shares vs the majors, the song's scale and per-section low bands (cut only what sticks out)
  out.excess = excessProfile(M, fs);
  onProgress(1, 'done');
  return out;
}

// "Cut only what sticks out" (AIDAW excess_cuts.py, 2026-11-29: 「帯域で決め打ちで下げるんじゃなくて、出ているところを削る」).
// Hann 8192 / hop 4096 on the mid, loud 30 % of frames (40-16k power):
// - bands: share (dB of 20-16k) per major band; prescribe cuts above the reference p90 (+1 dB margin) and lifts
//   lows only under the median (-2 dB);
// - scale: the 8 strongest pitch classes (chroma 100 Hz-5 kHz), so resonance detection can keep the song's notes;
// - sections: low-band share per 5 s window minus the song's own median over live windows (RMS >= median - 8 dB).
//   A whole-song average hides a band that grows only in part of the song (指跡: 60-125 Hz from 2:50 on).
// [lo, hi, median, p90]: 35 reference songs across 9 genres, measured with this function (2026-11-30,
// D:\AIDAWData\mastering\major_refs\aether_diag_2026-11.json). Was a 6-song median + 2 dB.
export const MAJOR_BANDS = [[20, 60, -6.6, -4.4], [60, 125, -5.8, -3.5], [125, 250, -8.8, -6.8], [250, 500, -11.0, -8.5],
  [500, 1000, -10.6, -6.4], [1000, 2000, -11.4, -7.8], [2000, 4000, -14.2, -10.8], [4000, 8000, -18.2, -15.2], [8000, 16000, -21.8, -19.1]];
// p10 of the same 35 per low band: a section cut never pushes a band below it
export const MAJOR_MIN = [[20, 60, -12.5], [60, 125, -7.6], [125, 250, -11.0], [250, 500, -14.4]];
export const SEC_WIN_S = 5;
export function excessProfile(M, fs) {
  const n = 8192, hop = 4096, fft = new FFT(n), nb = n / 2 + 1, buf = new Float64Array(nb), df = fs / n;
  const frames = Math.max(0, Math.floor((M.length - n) / hop));
  const bin = (hz) => Math.ceil(hz / df); // first bin >= hz
  const sum = (a, b) => { let s = 0; for (let k = bin(a); k < Math.min(nb, bin(b)); k++) s += buf[k]; return s; };
  const NB = MAJOR_BANDS.length, NL = MAJOR_MIN.length;
  const tot40 = new Float64Array(frames), tot20 = new Float64Array(frames), bands = new Float64Array(frames * NB);
  const chroma = new Float64Array(frames * 12), pc = new Int8Array(nb).fill(-1);
  for (let k = bin(100); k < nb && k * df <= 5000; k++) pc[k] = (((Math.round(69 + 12 * Math.log2(k * df / 440)) % 12) + 12) % 12);
  for (let t = 0; t < frames; t++) {
    fft.power(M, t * hop, buf);
    tot40[t] = sum(40, 16000); tot20[t] = sum(20, 16000);
    for (let j = 0; j < NB; j++) bands[t * NB + j] = sum(MAJOR_BANDS[j][0], MAJOR_BANDS[j][1]);
    for (let k = 0; k < nb; k++) if (pc[k] >= 0) chroma[t * 12 + pc[k]] += buf[k];
  }
  if (!frames) return null;
  // loud 30 %: like np.quantile(tot, 0.7) (linear interpolation)
  const s = Float64Array.from(tot40).sort(), qi = 0.7 * (frames - 1), q0 = Math.floor(qi);
  const thr = s[q0] + (s[Math.min(frames - 1, q0 + 1)] - s[q0]) * (qi - q0);
  const bp = new Float64Array(NB), ch = new Float64Array(12);
  let all = 0;
  for (let t = 0; t < frames; t++) {
    if (tot40[t] < thr) continue;
    all += tot20[t];
    for (let j = 0; j < NB; j++) bp[j] += bands[t * NB + j];
    for (let c = 0; c < 12; c++) ch[c] += chroma[t * 12 + c];
  }
  const out = {
    bands: MAJOR_BANDS.map(([lo, hi, med, p90], j) => ({ lo, hi, shareDb: +db(bp[j] / all).toFixed(2), medianDb: med, p90Db: p90 })),
    scale: Array.from({ length: 12 }, (_, c) => c).sort((a, b) => ch[b] - ch[a]).slice(0, 8).sort((a, b) => a - b),
    sections: [],
  };
  // per 5 s window: mean power of the frames that start inside it
  const L = Math.round(SEC_WIN_S * fs), nw = Math.floor(M.length / L);
  if (nw >= 4) {
    const wp = new Float64Array(nw * NL), wt = new Float64Array(nw), wn = new Float64Array(nw), rms = new Float64Array(nw);
    for (let t = 0; t < frames; t++) {
      const w = Math.floor(t * hop / L);
      if (w >= nw || t * hop + n > (w + 1) * L) continue;
      wt[w] += tot20[t]; wn[w]++;
      for (let j = 0; j < NL; j++) wp[w * NL + j] += bands[t * NB + j]; // MAJOR_MIN bands = first 4 major bands
    }
    for (let w = 0; w < nw; w++) { let e = 0; for (let i = w * L; i < (w + 1) * L; i++) e += M[i] * M[i]; rms[w] = 10 * Math.log10(e / L + 1e-24); }
    const rmsMed = median(rms);
    out.sections = MAJOR_MIN.map(([lo, hi, min], j) => ({
      lo, hi, minDb: min,
      share: Array.from({ length: nw }, (_, w) => wn[w] && rms[w] >= rmsMed - 8 ? +db(wp[w * NL + j] / wt[w]).toFixed(2) : null),
    }));
  }
  return out;
}

// Fixed narrow peaks 2-5 kHz in the loud-frame long-term spectrum (each frame normalised to
// its own total). Suno 2-mixes carry the same peaks (~2.10 / 2.23 / 2.36 / 2.50 kHz, 4-11 dB)
// across unrelated songs and keys; the reference masters measured 2026-09-28 do not.
// promDb: peak over the median of its +-1/6 octave; persist: share of loud frames where the
// bin stands >= 6 dB over its neighbourhood.
function fixedPeaks(spec, tot, loud, freqs, maxBin) {
  const w = maxBin + 1, df = freqs[1];
  const k0 = Math.ceil(2000 / df), k1 = Math.floor(5000 / df);
  const lo = (k) => Math.ceil(k * 2 ** (-1 / 6)), hi = (k) => Math.min(maxBin, Math.floor(k * 2 ** (1 / 6)));
  const lt = new Float64Array(w);
  for (const t of loud) { const p = 10 ** (tot[t] / 10); for (let k = lo(k0 - 5); k <= hi(k1 + 5); k++) lt[k] += spec[t * w + k] / p; }
  const ltd = Array.from(lt, (v) => db(v / Math.max(1, loud.length)));
  const nbhd = (row, k) => { const a = []; for (let j = lo(k); j <= hi(k); j++) a.push(row[j]); return median(a); };
  const prom = new Float64Array(w);
  for (let k = k0 - 1; k <= k1 + 1; k++) prom[k] = ltd[k] - nbhd(ltd, k);
  const peaks = [];
  for (let k = k0; k <= k1; k++) if (prom[k] >= 3 && prom[k] >= prom[k - 1] && prom[k] > prom[k + 1]) peaks.push(k);
  peaks.sort((a, b) => prom[b] - prom[a]);
  const row = new Float64Array(w);
  return peaks.slice(0, 4).map((k) => {
    let c = 0;
    for (const t of loud) {
      for (let j = lo(k); j <= hi(k); j++) row[j] = db(spec[t * w + j]);
      if (row[k] - nbhd(row, k) >= 6) c++;
    }
    // parabolic peak (log power) for the exact pitch: a 10.8 Hz bin is ~9 cents at 2 kHz, too coarse to tell a note
    const a = ltd[k - 1], b = ltd[k], e = ltd[k + 1], den = a - 2 * b + e;
    const hzExact = freqs[k] + (den !== 0 ? Math.max(-0.5, Math.min(0.5, 0.5 * (a - e) / den)) : 0) * df;
    return { hz: Math.round(freqs[k]), hzExact: +hzExact.toFixed(1), promDb: +prom[k].toFixed(1), persist: +(c / Math.max(1, loud.length)).toFixed(2) };
  });
}

// High-frequency level in the loud 30% of 400 ms blocks, dB re the block's full-band energy:
// band9kDb = 8.5-10.5 kHz (4th-order band), above5kDb = > 5 kHz (RBJ HPF). Suno 2-mixes sit
// 3-8 dB above finished masters here, and their 9-10 kHz is a steady wash rather than spikes.
// above12kDb (RBJ HPF): the top octave where Suno's codec swirl (シュワシュワ) lives.
// Band shares measured the way the 35 majors were (band_profile.py / the YouTube capture): Hann 8192, hop 4096,
// 5-frame blocks, loudest 30 % of blocks by 20 Hz-16 kHz power, band power / total power (dB). For the clarity lift.
export const CLAR_BANDS = [[250, 16000], [1000, 2000], [2000, 4000], [4000, 8000]];
export function bandShares(M, fs, bands, loud = 0.3) {
  const n = 8192, hop = 4096, fft = new FFT(n), nb = n / 2 + 1, buf = new Float64Array(nb), df = fs / n;
  const k20 = Math.ceil(20 / df), k16 = Math.ceil(16000 / df) - 1;
  const ks = bands.map(([lo, hi]) => [Math.ceil(lo / df), Math.ceil(hi / df) - 1]);
  const blocks = []; let cur = null, c = 0;
  for (let off = 0; off + n <= M.length; off += hop) {
    fft.power(M, off, buf);
    if (!cur) cur = { tot: 0, b: new Float64Array(bands.length) };
    for (let k = k20; k <= k16; k++) cur.tot += buf[k];
    ks.forEach(([a, b], j) => { for (let k = a; k <= b; k++) cur.b[j] += buf[k]; });
    if (++c === 5) { blocks.push(cur); cur = null; c = 0; }
  }
  if (!blocks.length) return null;
  const thr = pct(blocks.map((x) => x.tot), 100 * (1 - loud));
  let tot = 0; const acc = new Float64Array(bands.length);
  for (const x of blocks) if (x.tot >= thr) { tot += x.tot; x.b.forEach((v, j) => { acc[j] += v; }); }
  const o = {}; bands.forEach(([lo, hi], j) => { o[`${lo}-${hi}`] = +db(acc[j] / tot).toFixed(2); }); return o;
}

export function hfLoud(M, fs) {
  const bp = [new Biquad(1).set('highpass', fs, 8500, 0.707), new Biquad(1).set('lowpass', fs, 10500, 0.707),
    new Biquad(1).set('highpass', fs, 8500, 0.707), new Biquad(1).set('lowpass', fs, 10500, 0.707)];
  const hp = new Biquad(1).set('highpass', fs, 5000, 0.707), hp12 = new Biquad(1).set('highpass', fs, 12000, 0.707);
  const B = Math.round(fs * 0.4), nb = Math.floor(M.length / B);
  const eb = new Float64Array(nb), eh = new Float64Array(nb), et = new Float64Array(nb), ef = new Float64Array(nb);
  for (let i = 0; i < nb * B; i++) {
    const x = M[i];
    let y = x; for (const f of bp) y = f.tick(y, 0);
    const h = hp.tick(x, 0), t = hp12.tick(x, 0), b = (i / B) | 0;
    eb[b] += y * y; eh[b] += h * h; et[b] += t * t; ef[b] += x * x;
  }
  const thr = pct(ef, 70), s9 = [], s5 = [], s12 = [];
  for (let b = 0; b < nb; b++) if (ef[b] >= thr && ef[b] > 0) { s9.push(db(eb[b] / ef[b])); s5.push(db(eh[b] / ef[b])); s12.push(db(et[b] / ef[b])); }
  return { band9kDb: +median(s9).toFixed(2), above5kDb: +median(s5).toFixed(2), above12kDb: +median(s12).toFixed(2) };
}

// Whole-song 20-250 Hz over 4-16 kHz energy (dB), diagnose's 4096-point STFT (hop 4096 here):
// the master-side twin of out.lowHighRatioDb.
export function lowHigh(M, fs) {
  const nfft = 4096, hop = 4096, fft = new FFT(nfft), nb = nfft / 2 + 1, df = fs / nfft, buf = new Float64Array(nb);
  const frames = Math.floor((M.length - nfft) / hop);
  if (frames < 1) return null;
  let lo = 0, hi = 0;
  for (let t = 0; t < frames; t++) {
    fft.power(M, t * hop, buf);
    for (let k = 0; k < nb; k++) { const f = k * df; if (f >= 20 && f < 250) lo += buf[k]; else if (f >= 4000 && f < 16000) hi += buf[k]; }
  }
  return +db(lo / hi).toFixed(2);
}

function bassProfile(M, fs) {
  const D = 8, lp = [new Biquad(1).set('lowpass', fs, 400, 0.54), new Biquad(1).set('lowpass', fs, 400, 1.31)];
  const n = Math.floor(M.length / D), x = new Float64Array(n);
  for (let i = 0, j = 0; i < M.length; i++) {
    const v = lp[1].tick(lp[0].tick(M[i], 0), 0);
    if (i % D === 0 && j < n) x[j++] = v;
  }
  const f2 = fs / D, nfft = 4096, fft = new FFT(nfft), buf = new Float64Array(nfft / 2 + 1);
  const f0 = [], en = [];
  for (let off = 0; off + nfft < n; off += 1024) {
    fft.power(x, off, buf);
    // 2-mix: the loudest bin is often a kick or a bass harmonic, so take the
    // lowest local peak within 6 dB of the maximum as the bass fundamental.
    let bv = 0, e = 0;
    const k0 = Math.ceil(25 * nfft / f2), k1 = Math.floor(120 * nfft / f2);
    for (let k = k0; k <= k1; k++) { e += buf[k]; if (buf[k] > bv) bv = buf[k]; }
    let bk = 0;
    for (let k = k0 + 1; k < k1; k++) {
      if (buf[k] >= bv / 4 && buf[k] >= buf[k - 1] && buf[k] >= buf[k + 1]) { bk = k * f2 / nfft; break; }
    }
    f0.push(bk); en.push(e);
  }
  if (!f0.length) return { f0p10: 60, f0p50: 60, f0p90: 60, rangeOct: 0, subShare: 0 };
  const thr = pct(en, 40);
  const voiced = f0.filter((_, i) => en[i] > thr);
  const p10 = pct(voiced, 10), p50 = pct(voiced, 50), p90 = pct(voiced, 90);
  return { f0p10: +p10.toFixed(1), f0p50: +p50.toFixed(1), f0p90: +p90.toFixed(1), rangeOct: +Math.log2(p90 / p10).toFixed(2) };
}

function lowOnsetRate(M, fs) {
  // kicks per second: peaks of the fast/slow envelope ratio in the 40-150 Hz band
  const bp = [new Biquad(1).set('lowpass', fs, 150, 0.7071), new Biquad(1).set('highpass', fs, 40, 0.7071)];
  const fa = coef(1, fs), fr = coef(40, fs), sa = coef(60, fs);
  let fast = 0, slow = 0, count = 0, armed = true;
  for (let i = 0; i < M.length; i++) {
    const v = bp[1].tick(bp[0].tick(M[i], 0), 0), d = v * v;
    fast += (d > fast ? fa : fr) * (d - fast);
    slow += sa * (d - slow);
    const r = fast / (slow + 1e-12);
    if (armed && r > 4 && fast > 1e-5) { count++; armed = false; }
    else if (!armed && r < 1.5) armed = true;
  }
  return count / (M.length / fs);
}

// Loud-part 9-10 kHz share of a render: energy through 2x (HP 8.5 kHz + LP 10.5 kHz, Q 0.707) re
// full band, median over the loud 30% of 400 ms blocks — exactly the metric the reference tracks
// were measured with (2026-09-28: -26.6 .. -35.4 dB, median -29.4). A brick-wall FFT band reads
// 4-6 dB higher, so it must not be used against these numbers (2026-09-28).
// crest: 9-10 kHz spikes — per loud block, the loudest 2 ms of the band over its median 2 ms
// (median over blocks; reference tracks 7.9 .. 11.1 dB). 夜響 had 11.8 at a normal share (-28.6).
export function airShare(L, R, fs) {
  const bq = [];
  for (let i = 0; i < 2; i++) bq.push(new Biquad(1).set('highpass', fs, 8500, 0.707), new Biquad(1).set('lowpass', fs, 10500, 0.707));
  const C = Math.round(0.002 * fs), K = 200, G = C * K, blocks = Math.floor(L.length / G), eb = [], s9 = [], cr = [];
  const ch = new Float64Array(K);
  for (let b = 0; b < blocks; b++) {
    let t = 0, e9 = 0;
    for (let c = 0; c < K; c++) {
      let e = 0;
      for (let i = b * G + c * C, z = i + C; i < z; i++) {
        const m = 0.5 * (L[i] + R[i]);
        let y = m;
        for (const f of bq) y = f.tick(y, 0);
        t += m * m; e += y * y;
      }
      ch[c] = e; e9 += e;
    }
    if (t > 0) { eb.push(t); s9.push(db(e9 / t)); cr.push(db(Math.max(...ch) / (median(Array.from(ch)) + 1e-30))); }
  }
  if (!eb.length) return null;
  const thr = pct(eb, 70), loud = (_, i) => eb[i] >= thr;
  return { share: median(s9.filter(loud)), crest: median(cr.filter(loud)) };
}

// Loud-part 10.5-12.5 kHz surges (E1 A/B 2026-09-29: a loud-only -3 dB bell at 11.3 kHz fixed the
// "painful" top that a -3 treble step only fixed by dulling it): per 100 ms block, band energy
// through 2x (HP 10.5 kHz + LP 12.5 kHz); over the loud 15% of blocks, 95th percentile over the
// median in dB. Smooth tops stay low (NS 4.1 .. N2 4.7 on FFT frames), E1 5.9, YK 6.0.
export function topSurge(L, R, fs) {
  const bq = [];
  for (let i = 0; i < 2; i++) bq.push(new Biquad(1).set('highpass', fs, 10500, 0.707), new Biquad(1).set('lowpass', fs, 12500, 0.707));
  const G = Math.round(0.1 * fs), blocks = Math.floor(L.length / G), t = [], e = [];
  for (let b = 0; b < blocks; b++) {
    let tt = 0, ee = 0;
    for (let i = b * G, z = i + G; i < z; i++) {
      const m = 0.5 * (L[i] + R[i]);
      let y = m;
      for (const f of bq) y = f.tick(y, 0);
      tt += m * m; ee += y * y;
    }
    t.push(tt); e.push(ee);
  }
  if (!blocks) return 0;
  const thr = pct(t, 85), el = e.filter((_, i) => t[i] >= thr);
  return db(pct(el, 95) / (median(el) + 1e-30));
}

// Cymbal / hi-hat peaks of a render (2026-11-29), dB re full band, on the loud 30% of blocks:
// crash = 95th percentile of the 6-11 kHz share per 100 ms block (crash / ride wash at its loudest);
// hat = 90th percentile over 400 ms blocks of the loudest 5 ms of 7.5-13 kHz re the block's mean 5 ms energy.
// Approved masters (33): crash -25.5 .. -15.6, hat -24 .. -7.6 (prescribe.CRASH_CAP / HAT_CAP).
export function hfPeaks(L, R, fs) {
  const mk = (lo, hi) => { const f = []; for (let i = 0; i < 2; i++) f.push(new Biquad(1).set('highpass', fs, lo, 0.707), new Biquad(1).set('lowpass', fs, hi, 0.707)); return f; };
  const cf = mk(6000, 11000), hf = mk(7500, 13000);
  const C = Math.round(0.005 * fs), K = 80, G = C * K, nb = Math.floor(L.length / G), S = 4, B = Math.floor(G / S);
  if (!nb) return null;
  const tb = [], cs = [], ht = [], hp = [];
  for (let b = 0; b < nb; b++) {
    let tt = 0, mx = 0, ce = 0, cte = 0, he = 0;
    for (let c = 0; c < K; c++) {
      he = 0;
      for (let i = b * G + c * C, z = i + C; i < z; i++) {
        const m = 0.5 * (L[i] + R[i]);
        let y = m; for (const f of cf) y = f.tick(y, 0);
        let h = m; for (const f of hf) h = f.tick(h, 0);
        const m2 = m * m; tt += m2; cte += m2; ce += y * y; he += h * h;
        if ((i - b * G + 1) % B === 0) { if (cte > 0) cs.push([cte, db(ce / cte)]); cte = 0; ce = 0; }
      }
      if (he > mx) mx = he;
    }
    if (tt > 0) { ht.push(tt); hp.push(db(mx / (tt / K))); }
  }
  const tc = pct(cs.map((v) => v[0]), 70), th = pct(ht, 70);
  return { crash: pct(cs.filter((v) => v[0] >= tc).map((v) => v[1]), 95), hat: pct(hp.filter((_, i) => ht[i] >= th), 90) };
}

// ---------------------------------------------------------------- calibration
// Envelope (dB, every 8 samples) of a dynamic bell's detector on the mono mid,
// exactly as DynBand computes it, plus the 100 ms band loudness for "loud" frames.
export function bandEnvelope(M, fs, { hz, q, att, rel }) {
  const bp = new Biquad(1).set('bandpass', fs, hz, q);
  const ca = coef(att, fs), cr = coef(rel, fs);
  const n = Math.floor(M.length / 8), env = new Float32Array(n);
  const step = Math.round(fs * 0.1), frames = Math.floor(M.length / step), fpow = new Float64Array(frames);
  let e = 0;
  for (let i = 0; i < M.length; i++) {
    const b = bp.tick(M[i], 0), d = b * b;
    e += (d > e ? ca : cr) * (d - e);
    if ((i & 7) === 0 && (i >> 3) < n) env[i >> 3] = 10 * Math.log10(e + 1e-20);
    const f = Math.floor(i / step);
    if (f < frames) fpow[f] += d;
  }
  const loudThr = pct(fpow, 85);
  const loud = new Uint8Array(n);
  for (let j = 0; j < n; j++) { const f = Math.floor(j * 8 / step); loud[j] = f < frames && fpow[f] > loudThr ? 1 : 0; }
  return { env, loud };
}

// Threshold so the loud 15% of the track gets on average `depth` dB reduction.
export function calibrateThreshold(be, depth, ratio, range) {
  const slope = 1 - 1 / Math.max(1, ratio);
  // only loud frames count: gather them once (same order, so the sums are unchanged)
  const el = be.loudEnv ||= Float32Array.from(be.env.filter((_, j) => be.loud[j]));
  const meanGr = (thr) => {
    let s = 0;
    for (let j = 0; j < el.length; j++) { const o = el[j] - thr; s += o > 0 ? Math.min(range, o * slope) : 0; }
    return s / Math.max(1, el.length);
  };
  let lo = -100, hi = 0;
  for (let it = 0; it < 30; it++) {
    const mid = (lo + hi) / 2;
    if (meanGr(mid) > depth) lo = mid; else hi = mid;
  }
  return +((lo + hi) / 2).toFixed(2);
}

// Glue detector level (dB, every 8 samples) exactly as Glue computes it (RMS body, peaks 6 dB down),
// on the source trimmed by gainDb, plus the loud-frame mask (loudest 15% of 100 ms frames).
// It does not depend on threshold, ratio or attack, so it is computed once per release setting.
export function glueLevels(L, R, fs, { releasePeak, releaseRms, scHz = 100 }, gainDb = 0) {
  const hp = new Biquad(2).set('highpass', fs, scHz, 0.7071), g = 10 ** (gainDb / 20);
  const cRms = coef(releaseRms, fs), cPkA = coef(0.5, fs), cPkR = coef(releasePeak, fs);
  const n = Math.floor(L.length / 8), lv = new Float32Array(n);
  const step = Math.round(fs * 0.1), frames = Math.floor(L.length / step), fpow = new Float64Array(frames);
  let rms = 0, pk = 0;
  for (let i = 0; i < L.length; i++) {
    const sl = hp.tick(L[i] * g, 0), sr = hp.tick(R[i] * g, 1), d = Math.max(sl * sl, sr * sr);
    rms += cRms * (d - rms);
    pk += (d > pk ? cPkA : cPkR) * (d - pk);
    if ((i & 7) === 0 && (i >> 3) < n) lv[i >> 3] = Math.max(10 * Math.log10(rms * 2 + 1e-20), 10 * Math.log10(pk + 1e-20) - 6);
    const f = Math.floor(i / step);
    if (f < frames) fpow[f] += d;
  }
  const loudThr = pct(fpow, 85), loud = new Uint8Array(n);
  for (let j = 0; j < n; j++) { const f = Math.floor(j * 8 / step); loud[j] = f < frames && fpow[f] > loudThr ? 1 : 0; }
  return { lv, loud };
}

// Glue threshold so the loud 15% gets on average `depth` dB of reduction, with the same soft knee
// and attack/release smoothing as Glue (a mastering engineer sets the amount, not the threshold).
export function calibrateGlue({ lv, loud }, depth, { ratio, attack, releasePeak, knee = 6 }, fs) {
  const s = 1 - 1 / Math.max(1, ratio), cAtt = coef(attack / 8, fs), cRel = coef(releasePeak / 8, fs);
  const meanGr = (thr) => {
    let gdb = 0, sum = 0, c = 0;
    for (let j = 0; j < lv.length; j++) {
      const o = lv[j] - thr;
      const want = o <= -knee / 2 ? 0 : o >= knee / 2 ? o * s : s * (o + knee / 2) ** 2 / (2 * knee);
      gdb += (want > gdb ? cAtt : cRel) * (want - gdb);
      if (loud[j]) { sum += gdb; c++; }
    }
    return sum / Math.max(1, c);
  };
  let lo = -60, hi = 0;
  for (let it = 0; it < 20; it++) {
    const mid = (lo + hi) / 2;
    if (meanGr(mid) > depth) lo = mid; else hi = mid;
  }
  return +((lo + hi) / 2).toFixed(2);
}

// Level compensation for the punch shaper on the low band (power-weighted mean gain).
export function punchMakeup(M, fs, attackDb, sustainDb, splitHz = 150) {
  if (Math.abs(attackDb) < 0.01 && Math.abs(sustainDb) < 0.01) return 0;
  const lp = new Biquad(1).set('lowpass', fs, splitHz, 0.7071);
  const fa = coef(0.8, fs), fr = coef(40, fs), sa = coef(25, fs), sr = coef(40, fs);
  let fast = 0, slow = 0, num = 0, den = 0;
  for (let i = 0; i < M.length; i += 1) {
    const v = lp.tick(M[i], 0), d = v * v;
    fast += (d > fast ? fa : fr) * (d - fast);
    slow += (d > slow ? sa : sr) * (d - slow);
    if ((i & 3) === 0) {
      const g = Math.pow(10, Punch.shape(10 * Math.log10((fast + 1e-20) / (slow + 1e-20)), attackDb, sustainDb) / 10);
      num += g * d; den += d;
    }
  }
  return +(-10 * Math.log10(num / (den + 1e-20))).toFixed(2);
}

// Kick-band punch: median peak/RMS (dB) of the <150 Hz band over the louder half of 0.4 s blocks.
// Level-independent, so source and master compare directly (鳴動 E 「キックが痛い」, クリームソーダ E
// 「パンチ強い」: approved masters sit at or under the source, 7.1 -> 6.7 linear).
export function kickCrest(M, fs) {
  const lp = [new Biquad(1).set('lowpass', fs, 150, 0.5412), new Biquad(1).set('lowpass', fs, 150, 1.3066)];
  const B = Math.round(fs * 0.4), nb = Math.floor(M.length / B);
  if (nb < 4) return null;
  const pk = new Float64Array(nb), e = new Float64Array(nb);
  for (let i = 0; i < nb * B; i++) {
    let y = M[i]; for (const f of lp) y = f.tick(y, 0);
    const b = (i / B) | 0, a = Math.abs(y);
    if (a > pk[b]) pk[b] = a;
    e[b] += y * y;
  }
  const thr = pct(e, 50), c = [];
  for (let b = 0; b < nb; b++) if (e[b] >= thr && e[b] > 0) c.push(20 * Math.log10(pk[b] / Math.sqrt(e[b] / B)));
  return c.length ? +pct(c, 50).toFixed(2) : null;
}

// Micro-crest: median peak/RMS (dB) of 50 ms mid windows inside the loud parts (400 ms blocks within 6 dB
// of the p95 block). How spiky the waveform is at the scale tape saturation acts on; level-independent.
// Reference masters (34): p10 8.73 / p50 9.24 / p90 9.78 dB.
export function microCrest(M, fs) {
  const W = Math.round(0.4 * fs), nw = Math.floor(M.length / W);
  if (nw < 4) return null;
  const wr = new Float64Array(nw);
  for (let i = 0; i < nw * W; i++) wr[(i / W) | 0] += M[i] * M[i];
  const thr = pct(wr, 95) / 4, C = Math.round(0.05 * fs), cr = [];
  for (let s = 0; s + C <= nw * W; s += C) {
    if (wr[(s / W) | 0] < thr) continue;
    let pk = 0, e = 0;
    for (let i = s; i < s + C; i++) { const a = Math.abs(M[i]); if (a > pk) pk = a; e += M[i] * M[i]; }
    if (e > 0) cr.push(20 * Math.log10(pk / Math.sqrt(e / C)));
  }
  return cr.length ? +pct(cr, 50).toFixed(2) : null;
}

// Abrupt ending (Suno cut-offs): the last 0.1 s is still within 12 dB of the song's average level
// and not digital silence. A faded or naturally decayed ending reads far lower.
export function abruptEnd(M, fs) {
  const n = M.length, w = Math.round(0.1 * fs);
  if (n < 10 * fs) return false;
  let all = 0, end = 0;
  for (let i = 0; i < n; i++) all += M[i] * M[i];
  for (let i = n - w; i < n; i++) end += M[i] * M[i];
  const db = (x, k) => 10 * Math.log10(x / k + 1e-20);
  return db(end, w) > -70 && db(end, w) >= db(all, n) - 12;
}
