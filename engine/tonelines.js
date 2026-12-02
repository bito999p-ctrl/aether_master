// Copyright (c) 2026 Sonografica. All rights reserved.
// Steady codec tone lines in Suno sources: pure, 3-10 Hz wide lines at round frequencies (10368, 12200,
// 12400 Hz ...) standing +8-13 dB over their ±150 Hz neighbourhood in most loud frames. Long FFT
// (32768 points, ~1.3 Hz bins) over the loud 30 % of frames, so a 1/6-octave view cannot see them.

function power(n) {
  const rev = new Uint32Array(n), bits = Math.log2(n), cs = new Float64Array(n / 2), sn = new Float64Array(n / 2), win = new Float64Array(n);
  for (let i = 0; i < n; i++) { let r = 0; for (let b = 0; b < bits; b++) r |= ((i >> b) & 1) << (bits - 1 - b); rev[i] = r; win[i] = 0.5 - 0.5 * Math.cos(2 * Math.PI * i / n); }
  for (let i = 0; i < n / 2; i++) { cs[i] = Math.cos(2 * Math.PI * i / n); sn[i] = -Math.sin(2 * Math.PI * i / n); }
  const re = new Float64Array(n), im = new Float64Array(n);
  return (x, off, k0, k1) => {
    for (let i = 0; i < n; i++) { re[rev[i]] = (x[off + i] || 0) * win[i]; im[rev[i]] = 0; }
    for (let size = 2; size <= n; size <<= 1) {
      const half = size >> 1, step = n / size;
      for (let s = 0; s < n; s += size) for (let j = 0, k = 0; j < half; j++, k += step) {
        const a = s + j, b = a + half, tr = re[b] * cs[k] - im[b] * sn[k], ti = re[b] * sn[k] + im[b] * cs[k];
        re[b] = re[a] - tr; im[b] = im[a] - ti; re[a] += tr; im[a] += ti;
      }
    }
    const out = new Float64Array(k1 - k0);
    for (let k = k0; k < k1; k++) out[k - k0] = re[k] * re[k] + im[k] * im[k];
    let tot = 0; for (let k = 1; k < n / 2; k++) tot += re[k] * re[k] + im[k] * im[k];
    return { band: out, tot };
  };
}
const db = (p) => 10 * Math.log10(p + 1e-30);
const med = (a) => { const s = Float64Array.from(a).sort(); return s[s.length >> 1]; };

// Lines in a set of frames: local max >= 6 dB (ROUND_PROM at a multiple of 200 Hz) over the ±150 Hz median of the
// mean spectrum, and >= 6 dB over its
// ±28-bin median in at least `minPersist` of the frames.
function detect(F, k0, df, half, lo, hi, minPersist) {
  const K = F[0].length, mean = new Float64Array(K);
  for (const f of F) for (let k = 0; k < K; k++) mean[k] += f[k] / F.length;
  const d = Array.from(mean, db), out = [];
  for (let k = half + 30; k < K - half - 30; k++) {
    const hz = (k + k0) * df; if (hz < lo || hz >= hi) continue;
    if (!(d[k] >= d[k - 1] && d[k] > d[k + 1])) continue;
    const prom = d[k] - med(d.slice(k - half, k + half + 1));
    if (!(prom >= (Math.abs(hz - 200 * Math.round(hz / 200)) <= 4 ? ROUND_PROM : 6))) continue;
    let hit = 0;
    for (const f of F) {
      const pk = Math.max(f[k - 2], f[k - 1], f[k], f[k + 1], f[k + 2]);
      const nb = []; for (let j = k - 28; j < k + 28; j++) nb.push(db(f[j]));
      if (db(pk) - med(nb) >= 6) hit++;
    }
    if (hit / F.length >= minPersist) out.push({ hz: Math.round(hz), promDb: +prom.toFixed(1), persist: +(hit / F.length).toFixed(2) });
  }
  return out;
}

// 2026-12-02.7 (おんなじ, 「2分20秒ぐらいのあたりが一番きつく…シャリシャリ」): some lines only stand out in part of the
// song (11616 Hz at 2:10-2:30, +8 dB there, persist 0.4; 12800 Hz near threshold over the whole song), so the
// whole-song view misses them. Section lines: the same test per 20 s window (hop 10 s, all frames of the window
// except silence 20 dB under the song's median), persist >= 0.4; a line counts when it shows in >= 2 windows
// (within 8 Hz) and reaches >= 8 dB in one of them. On 13 test songs this adds 0-4 lines (creamsoda, gusha: none).
// 2026-12-02.8 (「シャリシャリ系徹底的になくしたい」, checked on おんなじ 8-20 kHz): codec lines also sit outside 9-13k
// (14400 Hz +9 dB over the whole song, 14600 / 14800 / 15400 / 13600 / 8800), and 10368 Hz (+7 dB, persist 0.50) fell
// just under the whole-song test. Nearly every line cut on 13 test songs sits exactly on a multiple of 200 Hz
// (9200, 10600, 12400, 14400 ...), where a song note rarely stays within 4 Hz, so those count from 5 dB; whole-song
// persist 0.5 -> 0.45; the scan runs over prescribe.js PIN_LO-PIN_HI (8-16 kHz).
export const WHOLE_PERSIST = 0.45, ROUND_PROM = 5;
export const SEC_WIN_S = 20, SEC_PERSIST = 0.4, SEC_MIN_WINDOWS = 2, SEC_MIN_PROM = 8;

// { lines: whole-song lines sorted by prominence, section: part-song lines { hz, promDb (max over windows), windows } }
export function toneScan(M, fs, lo = 9500, hi = 13000, n = 32768) {
  const df = fs / n, half = Math.round(150 / df), k0 = Math.floor(lo / df) - half - 30, k1 = Math.ceil(hi / df) + half + 30;
  const fft = power(n), hop = n / 2, nf = Math.floor((M.length - n) / hop);
  if (nf < 4) return { lines: [], section: [] };
  const fr = [], tot = [];
  for (let i = 0; i < nf; i++) { const r = fft(M, i * hop, k0, k1); fr.push(r.band); tot.push(r.tot); }
  const sorted = Float64Array.from(tot).sort(), thr = sorted[Math.floor(0.7 * nf)];
  const lines = detect(fr.filter((_, i) => tot[i] >= thr), k0, df, half, lo, hi, WHOLE_PERSIST).sort((a, b) => b.promDb - a.promDb);
  const quiet = sorted[nf >> 1] * 1e-2, W = Math.round(SEC_WIN_S * fs / hop), S = W >> 1, sec = [];
  for (let a = 0; a < Math.max(1, nf - W + 1); a += S) {
    const F = []; for (let i = a; i < Math.min(nf, a + W); i++) if (!(tot[i] < quiet)) F.push(fr[i]);
    if (F.length < (W >> 1)) continue;
    for (const l of detect(F, k0, df, half, lo, hi, SEC_PERSIST)) {
      const s = sec.find((x) => Math.abs(x.hz - l.hz) <= 8);
      if (s) { s.windows++; s.promDb = Math.max(s.promDb, l.promDb); } else sec.push({ hz: l.hz, promDb: l.promDb, windows: 1 });
    }
  }
  const section = sec.filter((s) => s.windows >= SEC_MIN_WINDOWS && s.promDb >= SEC_MIN_PROM).sort((a, b) => b.promDb - a.promDb);
  return { lines, section };
}

// Whole-song lines between lo and hi Hz: { hz, promDb, persist } sorted by prominence.
export function toneLines(M, fs, lo = 9500, hi = 13000, n = 32768) { return toneScan(M, fs, lo, hi, n).lines; }
