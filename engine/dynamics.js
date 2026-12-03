// Copyright (c) 2026 Sonografica. All rights reserved.
// Dynamic processors: Nova-style dynamic bell, low-band punch shaper, glue compressor.
import { Biquad, coef, dbToLin } from './filters.js';

// ---------------------------------------------------------------------------
// Dynamic bell (TDR Nova "dyn" band with gain 0): y = x + (g - 1) * BP(x).
// With a constant-0dB bandpass this is an exact bell whose centre gain is g,
// so the gain can move every sample without recomputing coefficients.
// Detection = linked mid of the band signal, power envelope.
// `thr` is absolute (dB, power of the band); calibrate() in analyze.js sets it
// so that the loudest 15% of the track gets `depth` dB of reduction.
// Optional second detector (`fast` > 0, the 10 kHz "hat" band): keyed on jumps, not level.
// A fast envelope (0.2 / 5 ms) over the band's own running average (15 / 120 ms); each hit that
// jumps `sens` dB gets (jump - sens) * (1 - 1/fratio), at most `fast` dB, released in `frel` ms,
// so quiet hats are caught as well as loud ones. The cut is the larger of the two, at most `cap` dB.
export class DynBand {
  constructor(fs) {
    this.fs = fs;
    this.bp = new Biquad(2);
    this.cf = coef(0.2, fs); this.cfr = coef(5, fs); this.cs = coef(15, fs); this.csr = coef(120, fs);
    this.env = 0; this.fe = 0; this.se = 0; this.hg = 0;
    this.gr = 0; // last gain reduction in dB (for metering)
    this.set({ hz: 1000, q: 2, thr: 0, ratio: 3, att: 5, rel: 80, range: 12, fast: 0, sens: 1, fratio: 4, frel: 40, cap: 8, on: false });
  }
  set(p) {
    this.p = { ...this.p, ...p };
    const { hz, q, att, rel } = this.p;
    this.bp.set('bandpass', this.fs, hz, q);
    this.ca = coef(att, this.fs);
    this.cr = coef(rel, this.fs);
    this.cfrel = coef(this.p.frel, this.fs);
    this.slope = 1 - 1 / Math.max(1, this.p.ratio);
    this.fslope = 1 - 1 / Math.max(1, this.p.fratio);
  }
  process(L, R, n) {
    if (!this.p.on) { this.gr = 0; return; }
    const { thr, range, fast, sens, cap } = this.p, slope = this.slope, bp = this.bp, ca = this.ca, cr = this.cr;
    const hat = fast > 0, fslope = this.fslope, cf = this.cf, cfr = this.cfr, cs = this.cs, csr = this.csr, crel = this.cfrel * 8;
    let env = this.env, fe = this.fe, se = this.se, hg = this.hg, gr = this.gr, g = dbToLin(-gr);
    for (let i = 0; i < n; i++) {
      const bl = bp.tick(L[i], 0), br = bp.tick(R[i], 1);
      const m = 0.5 * (bl + br), d = m * m;
      env += (d > env ? ca : cr) * (d - env);
      if (hat) { fe += (d > fe ? cf : cfr) * (d - fe); se += (fe > se ? cs : csr) * (fe - se); }
      // update the gain every 8 samples (envelopes are already smooth)
      if ((i & 7) === 0) {
        const lv = 10 * Math.log10(env + 1e-20);
        gr = lv > thr ? Math.min(range, (lv - thr) * slope) : 0;
        if (hat) {
          const x = 10 * Math.log10((fe + 1e-20) / (se + 1e-20)) - sens;
          const t = x > 0 ? Math.min(fast, x * fslope) : 0;
          hg = t > hg ? t : hg + crel * (t - hg);
          gr = Math.min(cap, Math.max(gr, hg));
        }
        g = gr > 0 ? dbToLin(-gr) : 1;
      }
      L[i] += (g - 1) * bl;
      R[i] += (g - 1) * br;
    }
    this.env = env; this.fe = fe; this.se = se; this.hg = hg;
    this.gr = gr;
  }
  reset() { this.env = this.fe = this.se = this.hg = this.gr = 0; this.bp.reset(); }
}

// ---------------------------------------------------------------------------
// Low-band punch: complementary split (low = LP2(x), high = x - low, so the
// sum is always exactly the input), transient shaping on the low band only
// (kick reads, snare/cymbals untouched), then a low-band gain.
// makeup (dB) is measured offline so shaping does not change the band level.
export class Punch {
  constructor(fs) {
    this.fs = fs;
    this.lp = new Biquad(2);
    this.fast = 0; this.slow = 0;
    this.set({ splitHz: 150, attackDb: 0, sustainDb: 0, lowGainDb: 0, makeupDb: 0 });
  }
  set(p) {
    this.p = { ...this.p, ...p };
    this.lp.set('lowpass', this.fs, this.p.splitHz, 0.7071);
    this.fa = coef(0.8, this.fs); this.fr = coef(40, this.fs);
    this.sa = coef(25, this.fs); this.sr = coef(40, this.fs);
    this.on = Math.abs(this.p.attackDb) > 0.01 || Math.abs(this.p.sustainDb) > 0.01 || Math.abs(this.p.lowGainDb) > 0.01;
  }
  // gain (dB) from the fast/slow envelope difference; shared with the analyzer
  static shape(diffDb, attackDb, sustainDb) {
    // attacks: fast env above slow env; ~8 dB difference = full effect
    if (diffDb > 0) return attackDb * Math.min(1, diffDb / 8);
    return sustainDb * Math.min(1, -diffDb / 8);
  }
  process(L, R, n) {
    if (!this.on) return;
    const { attackDb, sustainDb, lowGainDb, makeupDb } = this.p;
    const lp = this.lp;
    let fast = this.fast, slow = this.slow, g = 1;
    for (let i = 0; i < n; i++) {
      const ll = lp.tick(L[i], 0), lr = lp.tick(R[i], 1);
      const d = 0.5 * (ll * ll + lr * lr);
      fast += (d > fast ? this.fa : this.fr) * (d - fast);
      slow += (d > slow ? this.sa : this.sr) * (d - slow);
      if ((i & 3) === 0) {
        const diff = 10 * Math.log10((fast + 1e-20) / (slow + 1e-20));
        g = dbToLin(Punch.shape(diff, attackDb, sustainDb) + makeupDb + lowGainDb);
      }
      L[i] += (g - 1) * ll;
      R[i] += (g - 1) * lr;
    }
    this.fast = fast; this.slow = slow;
  }
  reset() { this.fast = this.slow = 0; this.lp.reset(); }
}

// ---------------------------------------------------------------------------
// Kick control (2026-12-03, user: 「キックなんかたまに強すぎる時があって、それを抑えたい」「常時調整できるように」): hits of the
// low band (below splitHz, low + rest = input) that stand above a line are taken down, body and all. The line sits on
// the song's own typical hit (kickHits on the source), so a low amount touches only the hits that stick out and 100 %
// presses every kick. Opens on a jump of the fast envelope and closes by itself: a held bass note is left alone.
export const KICK_SPLIT = 150, KICK_RANGE_DB = 6;
const KICK_SLOPE = 0.9, KICK_HOLD = 0.16;
export const kickLine = (ref, mix) => ref + 3 - 7 * mix / 100;
class HitDetector {
  constructor(fs) { this.lp = new Biquad(1); this.lp.set('lowpass', fs, KICK_SPLIT, 0.7071); this.c = [coef(0.6, fs), coef(45, fs), coef(90, fs), coef(60, fs)]; this.fs = fs; this.reset(); }
  reset() { this.lp.reset(); this.f = this.s = 0; this.hold = 0; this.up = false; this.gap = 0; }
  tick(m) { // -> level (dB) of the fast envelope; this.hold > 0 while a hit is open
    const y = this.lp.tick(m, 0), d = y * y, c = this.c;
    this.f += (d > this.f ? c[0] : c[1]) * (d - this.f);
    this.s += (this.f > this.s ? c[2] : c[3]) * (this.f - this.s);
    const jump = this.f > this.s * 1.995 && this.f > 1e-7;
    this.hit = jump && !this.up && this.gap <= 0; this.up = jump; // a new hit starts (at most one per 100 ms)
    if (this.hit) this.gap = 0.1 * this.fs; else if (this.gap > 0) this.gap--;
    if (jump) this.hold = KICK_HOLD * this.fs; // a 3 dB jump
    else if (this.hold > 0) this.hold--;
  }
}
export class KickTame {
  constructor(fs) {
    this.fs = fs; this.lp = new Biquad(2); this.lp.set('lowpass', fs, KICK_SPLIT, 0.7071); this.det = new HitDetector(fs);
    this.ca = Math.min(1, coef(0.5, fs) * 8); this.cr = coef(80, fs) * 8; this.gr = this.pk = 0; this.thr = null;
  }
  takePeak() { const v = this.pk; this.pk = this.gr; return v; }
  set({ thr }) { this.thr = thr; if (thr == null) this.gr = this.pk = 0; }
  process(L, R, n) {
    if (this.thr == null) return;
    const { lp, det, thr } = this; let gr = this.gr, g = gr > 0 ? dbToLin(-gr) : 1;
    for (let i = 0; i < n; i++) {
      det.tick(0.5 * (L[i] + R[i]));
      const ll = lp.tick(L[i], 0), lr = lp.tick(R[i], 1);
      if ((i & 7) === 0) {
        const o = det.hold > 0 ? 10 * Math.log10(det.f + 1e-20) - thr : 0, t = o > 0 ? Math.min(KICK_RANGE_DB, o * KICK_SLOPE) : 0;
        gr += (t > gr ? this.ca : this.cr) * (t - gr);
        g = gr > 0.001 ? dbToLin(-gr) : 1;
        if (gr > this.pk) this.pk = gr; // metering: the deepest cut since the last reading
      }
      L[i] += (g - 1) * ll; R[i] += (g - 1) * lr;
    }
    this.gr = gr;
  }
  reset() { this.gr = 0; this.lp.reset(); this.det.reset(); }
}
// Peak of every hit on the source -> typical hit (median of those within 12 dB of the strong ones) and the list.
export function kickHits(M, fs) {
  const det = new HitDetector(fs), H = []; let h = null;
  for (let i = 0; i < M.length; i++) {
    det.tick(M[i]);
    if (det.hit) { if (h) H.push(h); h = { t: i / fs, p: 0 }; }
    if (h) { if (det.hold > 0) { if (det.f > h.p) h.p = det.f; } else { H.push(h); h = null; } }
  }
  if (h) H.push(h);
  let v = H.map(({ t, p }) => ({ t: +t.toFixed(2), db: 10 * Math.log10(p + 1e-20) }));
  if (v.length < 8) return null;
  const q = (a, p) => a.map((x) => x.db).sort((x, y) => x - y)[Math.floor((a.length - 1) * p)];
  const top = q(v, 0.9); v = v.filter((x) => x.db > top - 12);
  const ref = q(v, 0.5);
  return { ref: +ref.toFixed(2), hits: v.map(({ t, db }) => [t, +(db - ref).toFixed(1)]) };
}

// ---------------------------------------------------------------------------
// Cymbal-attack softener (2026-12-01, 愚者愚者ハッピーエンド 0:54 「金物の音が尖ってる」): complementary split
// (low = LP2(x) at splitHz, high = x - low, sum exact), and only the first few ms of each jump in the high band
// come down. Fast env 0.3 / 8 ms over a slow follower of it (15 / 120 ms); each hit that jumps more than `sens` dB
// gets (jump - sens) * 0.75 dB, at most `amountDb`, held and let go in `rel` ms. Keyed on jumps, not level, so
// quiet passages are caught too; ringing cymbals and the tone of the band are left alone. User chose 4 dB.
// sens 1 -> 3 (user picked 「控えめ」): sens 1 moved 8-12k with every beat on Awaken Revolution 2:20-2:50
// (wobble 0.19 -> 0.73, swish risk); sens 3 = 0.41 and still takes ~2 dB of 5-10k crest off 愚者 0:50-0:56.
export class HfSoft {
  constructor(fs) {
    this.fs = fs;
    this.lp = new Biquad(2);
    this.fe = 0; this.se = 0; this.h = 0; this.g = 1; this.gr = 0;
    this.set({ splitHz: 5000, amountDb: 0, sens: 3, rel: 60 });
  }
  set(p) {
    this.p = { ...this.p, ...p };
    const fs = this.fs;
    this.lp.set('lowpass', fs, this.p.splitHz, 0.7071);
    this.fa = coef(0.3, fs); this.fr = coef(8, fs); this.sa = coef(15, fs); this.sr = coef(120, fs);
    this.cr = 1 - Math.pow(1 - coef(this.p.rel, fs), 8);
    this.on = this.p.amountDb > 0.01;
  }
  process(L, R, n) {
    if (!this.on) { this.gr = 0; return; }
    const { amountDb, sens } = this.p, lp = this.lp, fa = this.fa, fr = this.fr, sa = this.sa, sr = this.sr, cr = this.cr;
    let fe = this.fe, se = this.se, h = this.h, g = this.g;
    for (let i = 0; i < n; i++) {
      const xl = L[i], xr = R[i];
      const hl = xl - lp.tick(xl, 0), hr = xr - lp.tick(xr, 1);
      const m = 0.5 * (hl + hr), d = m * m;
      fe += (d > fe ? fa : fr) * (d - fe);
      se += (fe > se ? sa : sr) * (fe - se);
      if ((i & 7) === 0) {
        const x = 10 * Math.log10((fe + 1e-20) / (se + 1e-20)) - sens;
        const t = x > 0 ? Math.min(amountDb, x * 0.75) : 0;
        h = t > h ? t : h + cr * (t - h);
        g = dbToLin(-h);
      }
      L[i] += (g - 1) * hl;
      R[i] += (g - 1) * hr;
    }
    this.fe = fe; this.se = se; this.h = h; this.g = g; this.gr = h;
  }
  reset() { this.fe = this.se = this.h = this.gr = 0; this.g = 1; this.lp.reset(); }
}

// Share (%) of 10 ms blocks in which HfSoft at 4 dB takes more than 2 dB off: how often the song has
// sharp cymbal attacks. Prescription uses it to size hfSoftDb per song.
export function hfHitShare(M, fs) {
  const h = new HfSoft(fs); h.set({ amountDb: 4 });
  const B = Math.round(fs / 100), l = new Float32Array(B), r = new Float32Array(B);
  let n = 0, hit = 0;
  for (let i = 0; i + B <= M.length; i += B) {
    l.set(M.subarray(i, i + B)); r.set(l);
    h.process(l, r, B); n++; if (h.gr > 2) hit++;
  }
  return n ? 100 * hit / n : 0;
}

// ---------------------------------------------------------------------------
// Glue compressor (Kotelnikov-like): feed-forward, stereo-linked, sidechain
// high-passed, dual detection (RMS body + peak), soft knee, program release.
export class Glue {
  constructor(fs) {
    this.fs = fs;
    this.hp = new Biquad(2);
    this.rms = 0; this.pk = 0; this.gdb = 0; this.gr = 0;
    this.set({ thr: -22, ratio: 1.25, knee: 6, attack: 30, releasePeak: 125, releaseRms: 250, scHz: 100, on: true });
  }
  set(p) {
    this.p = { ...this.p, ...p };
    const fs = this.fs;
    this.hp.set('highpass', fs, this.p.scHz, 0.7071);
    this.cRms = coef(this.p.releaseRms, fs);
    this.cPkA = coef(0.5, fs); this.cPkR = coef(this.p.releasePeak, fs);
    // gain is smoothed once per 8 samples
    this.cAtt = coef(this.p.attack / 8, fs); this.cRel = coef(this.p.releasePeak / 8, fs);
    this.slope = 1 - 1 / Math.max(1, this.p.ratio);
  }
  gain(lv) {
    const { thr, knee } = this.p, s = this.slope;
    const o = lv - thr;
    if (o <= -knee / 2) return 0;
    if (o >= knee / 2) return o * s;
    const t = o + knee / 2;
    return s * t * t / (2 * knee);
  }
  process(L, R, n) {
    if (!this.p.on || this.p.ratio <= 1.0001) { this.gr = 0; return; }
    const hp = this.hp;
    let rms = this.rms, pk = this.pk, gdb = this.gdb, g = dbToLin(-gdb);
    for (let i = 0; i < n; i++) {
      const sl = hp.tick(L[i], 0), sr = hp.tick(R[i], 1);
      const d = Math.max(sl * sl, sr * sr);
      rms += this.cRms * (d - rms);
      pk += (d > pk ? this.cPkA : this.cPkR) * (d - pk);
      if ((i & 7) === 0) {
        // RMS carries the body; peaks (6 dB down) only take over on hard hits
        const lv = Math.max(10 * Math.log10(rms * 2 + 1e-20), 10 * Math.log10(pk + 1e-20) - 6);
        const want = this.gain(lv);
        gdb += (want > gdb ? this.cAtt : this.cRel) * (want - gdb);
        g = dbToLin(-gdb);
      }
      L[i] *= g; R[i] *= g;
    }
    this.rms = rms; this.pk = pk; this.gdb = gdb; this.gr = gdb;
  }
  reset() { this.rms = this.pk = this.gdb = 0; this.hp.reset(); }
}
