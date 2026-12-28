// Copyright (c) 2026 Sonografica. All rights reserved.
// The mastering chain (2-mix port of the AIDAW "J" chain):
// input trim -> HPF -> tone EQ -> dynamic bells -> cymbal-attack softener -> low punch
// -> M/S presence -> glue comp -> colour -> space -> stereo -> true-peak limiter.
import { Biquad, design, dbToLin } from './filters.js';
import { DynBand, Punch, Glue, HfSoft, KickTame, kickLine } from './dynamics.js';
import { Color, Space, Stereo } from './color.js';
import { Limiter, PeakSource } from './limiter.js';

export const MAX_DYN = 14;
export const MAX_SECTIONS = 8;
export const MAX_NOTCH = 10;
export const CLAR_LO_HZ = 2800, CLAR_HI_HZ = 5500;

export const DEFAULTS = {
  inputDb: 0,
  hpfHz: 30,
  lowHz: 60, lowDb: 0,
  mudHz: 280, mudDb: -1,
  lowMidDb: 0,         // 160 Hz bell (Q1.2): low-mid build-up below the mud band
  outlineDb: 0,        // 1.3 kHz bell (Q0.9): round outline (organic preset / round spice)
  pointDb: 0,          // 3.8 kHz bell (Q0.8): Suno's pointy upper presence
  // clarity lift (prescribe clarityLift, 2026-12-07 プリン 「フィルターがかかってる感じ」): 2.8 kHz bell Q0.8 and
  // 5.5 kHz bell Q0.9, lift only, toward the 35 majors' presence share. Applied before the chain on tonal bins only
  // (tonallift.js, 2026-12-07.3); not part of the static EQ or boostAt, so the dyn bells act on what it brings up.
  clarLoDb: 0, clarHiDb: 0,
  bassDb: 0, bassHz: 90, // low shelf (corner chosen by the auto pass from where the lows deviate)
  highHz: 7000, highShelfDb: 0, // broad high shelf (Q 0.45)
  airDb: 0,
  top12Db: 0,          // 12 kHz shelf: set only by the auto top-octave guard (codec swirl)
  // manual parametric EQ (user only, flat by default)
  eq1Hz: 100, eq1Db: 0, eq1Q: 1.4,
  eq2Hz: 400, eq2Db: 0, eq2Q: 1.4,
  eq3Hz: 2500, eq3Db: 0, eq3Q: 1.4,
  eq4Hz: 8000, eq4Db: 0, eq4Q: 1.4,
  // static sharp cuts set by the auto pass (steady codec tone lines): [{hz, q}], up to MAX_NOTCH, each cut by notchDb
  notches: [], notchDb: 8,
  // smooth ceiling line at 8-16 kHz, run on the source before the chain (lineceil.js): height offset (dB), amount (%),
  // lineMore 0 = only the 50 Hz grid tones (Suno), 1 = everything above the line
  lineDb: 0, lineMix: 100, lineMore: 0,
  // gloss (gloss.js): valley fill + high-band hit dynamics + per-bin evening, run on the source first: amount (%), 0 = off
  glossMix: 100,
  // late low-end growth, cut on the source before the chain (lowdrift.js): amount (%), 0 = off
  driftMix: 0,
  // dynamic bells: {id, label, hz, q, depth (dB on loud 15%), ratio, att, rel, thr (calibrated), on,
  //   optional transient detector: fast (max dB), sens, fratio, frel, cap}
  dyn: [],
  punchDb: 0, tightDb: 0, lowGainDb: 0, punchMakeupDb: 0,
  kickMix: 0, kickRef: null, // kick control: amount (%), 0 = off; kickRef = the song's typical hit (Session.calibrate)
  hfSoftDb: 0, // cymbal-attack softener above 5 kHz (max dB per hit); 0 = off
  presenceDb: 0,
  // glueDepth (dB on the loud 15%): when set, Session.calibrate solves glueThr for it; null = manual glueThr
  glueDepth: null, glueThr: -22, glueRatio: 1.25, glueAttack: 30, glueRelPeak: 125, glueRelRms: 250,
  colorDrive: 0,
  spaceMix: 0, spaceDecay: 1.2, spacePredelay: 30,
  endTail: 0,          // export only: seconds of room tail added after an abrupt (cut-off) ending; 0 = off
  monoHz: 100, width: 0,
  targetLufs: -10.8, ceilingDb: -1.0, limRelease: 60,
  driveDb: 0, // solved by the loudness lock
  // section-only band cuts on the timeline (prescribe: low band rising in part of the song):
  //   [{loHz, hiHz, ranges: [[t0, t1] s], gainDb, fadeS}] — full gain inside [t0, t1], fadeS ramps outside it
  sections: [],
  off: {}, // modules switched off by the user: { tone, eq, dyn, punch, glue, color, stereo }
};

// Switched-off modules run with neutral values (their own settings are kept in p).
function effective(p) {
  const o = p.off;
  // a section cut that overlaps a lowdrift.js move (band and time) is dropped: never both
  if (p.driftMix > 0 && !(o && o.drift)) p = { ...p, sections: (p.sections || []).filter((s) => !(p.driftMoves || []).some((v) =>
    v.lo < s.hiHz && v.hi > s.loHz && s.ranges.some(([a, b]) => v.t0 < b && v.t1 > a))) };
  if (!o) return p;
  const e = { ...p };
  if (o.tone) Object.assign(e, { sections: [], notches: [], hpfHz: 10, bassDb: 0, lowDb: 0, mudDb: 0, lowMidDb: 0, outlineDb: 0, pointDb: 0, clarLoDb: 0, clarHiDb: 0, highShelfDb: 0, airDb: 0, top12Db: 0 });
  if (o.eq) Object.assign(e, { eq1Db: 0, eq2Db: 0, eq3Db: 0, eq4Db: 0 });
  if (o.dyn) Object.assign(e, { dyn: [], hfSoftDb: 0 });
  if (o.kick) e.kickMix = 0;
  if (o.punch) Object.assign(e, { punchDb: 0, tightDb: 0, lowGainDb: 0, punchMakeupDb: 0 });
  if (o.glue) e.glueRatio = 1;
  if (o.color) Object.assign(e, { colorDrive: 0, spaceMix: 0 });
  if (o.stereo) Object.assign(e, { monoHz: 0, width: 0, presenceDb: 0 });
  return e;
}

// magnitude (dB) of a biquad at frequency f
export function magDb(c, f, fs) {
  const w = 2 * Math.PI * f / fs;
  const cr = (a0, a1, a2) => [a0 + a1 * Math.cos(w) + a2 * Math.cos(2 * w), -(a1 * Math.sin(w) + a2 * Math.sin(2 * w))];
  const [nr, ni] = cr(c.b0, c.b1, c.b2), [dr, di] = cr(1, c.a1, c.a2);
  return 10 * Math.log10((nr * nr + ni * ni) / (dr * dr + di * di));
}

// Static boost at f from everything that lifts the dyn bells' band: tone EQ, manual EQ and the
// M/S presence bell (mid). Calibration adds it to the bell depth so the net cut on loud moments
// is the prescribed depth, not depth minus whatever the EQ put back. Keep in sync with setParams.
export function boostAt(params, f, fs) {
  const p = effective({ ...DEFAULTS, ...params });
  let g = 0;
  const add = (type, hz, q, db) => { if (Math.abs(db) >= 1e-3) g += magDb(design(type, fs, hz, q, db), f, fs); };
  add('lowshelf', p.bassHz || 90, 0.7071, p.bassDb);
  add('peaking', p.lowHz, 1.2, p.lowDb);
  add('peaking', p.mudHz, 1.0, p.mudDb);
  add('peaking', 160, 1.2, p.lowMidDb || 0);
  add('peaking', 1300, 0.9, p.outlineDb || 0);
  add('peaking', 3800, 0.8, p.pointDb || 0);
  add('highshelf', p.highHz, 0.45, p.highShelfDb);
  add('highshelf', 16000, 0.7071, p.airDb);
  add('highshelf', 12000, 0.7071, p.top12Db || 0);
  for (let k = 1; k <= 4; k++) add('peaking', p[`eq${k}Hz`], p[`eq${k}Q`], p[`eq${k}Db`]);
  for (const nt of (p.notches || []).slice(0, MAX_NOTCH)) add('peaking', nt.hz, nt.q, -(p.notchDb ?? 8));
  add('peaking', 3000, 0.7, p.presenceDb);
  return g;
}

export class MasterChain {
  constructor(fs) {
    this.fs = fs;
    this.hpf = [new Biquad(2), new Biquad(2)];
    this.eq = { bass: new Biquad(2), low: new Biquad(2), mud: new Biquad(2), lowMid: new Biquad(2), outline: new Biquad(2), point: new Biquad(2), clarLo: new Biquad(2), clarHi: new Biquad(2), high: new Biquad(2), air: new Biquad(2), top: new Biquad(2),
      u1: new Biquad(2), u2: new Biquad(2), u3: new Biquad(2), u4: new Biquad(2) };
    for (let i = 0; i < MAX_NOTCH; i++) this.eq['n' + i] = new Biquad(2);
    this.dyn = Array.from({ length: MAX_DYN }, () => new DynBand(fs));
    this.sec = Array.from({ length: MAX_SECTIONS }, () => new SectionBand(fs));
    this.pos = 0; // input sample position on the song timeline (section automation)
    this.punch = new Punch(fs);
    this.kick = new KickTame(fs);
    this.hfsoft = new HfSoft(fs);
    this.stereo = new Stereo(fs);
    this.glue = new Glue(fs);
    this.color = new Color(fs);
    this.space = new Space(fs);
    this.limiter = new Limiter(fs);
    this.p = null;
    this.setParams(DEFAULTS);
  }
  get latency() { return Math.round(this.color.latency) + this.limiter.latency; }

  // static tone EQ response at f (used to offset calibrated dyn thresholds)
  staticGainAt(f) {
    let g = 0;
    for (const b of [...this.hpf, ...Object.values(this.eq)]) if (!b.bypass) g += magDb(b.c, f, this.fs);
    return g;
  }

  setParams(np) {
    const raw = { ...(this.p || DEFAULTS), ...np }, p = effective(raw);
    const fs = this.fs;
    this.inGain = dbToLin(p.inputDb);
    this.hpf[0].set('highpass', fs, p.hpfHz, 0.5412); this.hpf[0].bypass = p.hpfHz <= 10;
    this.hpf[1].set('highpass', fs, p.hpfHz, 1.3066); this.hpf[1].bypass = p.hpfHz <= 10;
    this.eq.bass.set('lowshelf', fs, p.bassHz || 90, 0.7071, p.bassDb);
    this.eq.low.set('peaking', fs, p.lowHz, 1.2, p.lowDb);
    this.eq.mud.set('peaking', fs, p.mudHz, 1.0, p.mudDb);
    this.eq.lowMid.set('peaking', fs, 160, 1.2, p.lowMidDb || 0);
    this.eq.outline.set('peaking', fs, 1300, 0.9, p.outlineDb || 0);
    this.eq.point.set('peaking', fs, 3800, 0.8, p.pointDb || 0);
    // the clarity lift runs before the chain on the tonal bins only (tonallift.js, session.ensureLine): no static bell here
    this.eq.clarLo.set('peaking', fs, CLAR_LO_HZ, 0.8, 0);
    this.eq.clarHi.set('peaking', fs, CLAR_HI_HZ, 0.9, 0);
    this.eq.high.set('highshelf', fs, p.highHz, 0.45, p.highShelfDb);
    this.eq.air.set('highshelf', fs, 16000, 0.7071, p.airDb);
    this.eq.top.set('highshelf', fs, 12000, 0.7071, p.top12Db || 0);
    for (let k = 1; k <= 4; k++) this.eq['u' + k].set('peaking', fs, p[`eq${k}Hz`], p[`eq${k}Q`], p[`eq${k}Db`]);
    for (let i = 0; i < MAX_NOTCH; i++) { const nt = (p.notches || [])[i]; this.eq['n' + i].set('peaking', fs, nt ? nt.hz : 1000, nt ? nt.q : 10, nt ? -(p.notchDb ?? 8) : 0); }
    for (let i = 0; i < MAX_DYN; i++) {
      const d = p.dyn[i];
      const fast = d && d.fast > 0 ? d.fast : 0;
      if (!d || !d.on || !(d.depth > 0 || fast) || d.thr == null) { this.dyn[i].set({ on: false }); continue; }
      this.dyn[i].set({ hz: d.hz, q: d.q, ratio: d.ratio, att: d.att, rel: d.rel, range: Math.max(6, (d.cut ?? d.depth) * 3),
        // thr is calibrated on the raw source; follow the input trim and static EQ
        thr: d.depth > 0 ? d.thr + p.inputDb + this.staticGainAt(d.hz) : Infinity,
        fast, sens: d.sens ?? 1, fratio: d.fratio ?? 4, frel: d.frel ?? 40, cap: d.cap ?? 8, on: true });
    }
    for (let i = 0; i < MAX_SECTIONS; i++) this.sec[i].set((p.sections || [])[i]);
    this.hfsoft.set({ amountDb: p.hfSoftDb || 0 });
    // the line is measured on the raw source: it follows the input trim and the static EQ
    this.kick.set({ thr: p.kickMix > 0 && p.kickRef != null ? kickLine(p.kickRef, p.kickMix) + p.inputDb + this.staticGainAt(60) : null });
    this.punch.set({ attackDb: p.punchDb, sustainDb: p.tightDb, lowGainDb: p.lowGainDb, makeupDb: p.punchMakeupDb });
    this.stereo.set({ monoHz: p.monoHz, width: p.width, presenceDb: p.presenceDb });
    this.glue.set({ thr: p.glueThr, ratio: p.glueRatio, attack: p.glueAttack, releasePeak: p.glueRelPeak, releaseRms: p.glueRelRms });
    this.color.set({ drive: p.colorDrive });
    this.space.set({ mix: p.spaceMix / 100, decay: p.spaceDecay, predelay: p.spacePredelay });
    this.limiter.set({ driveDb: p.driveDb, ceilingDb: p.ceilingDb, release: p.limRelease });
    this.p = raw;
  }

  // everything up to (not including) the limiter
  processPre(L, R, n) {
    const g = this.inGain;
    for (let i = 0; i < n; i++) { L[i] *= g; R[i] *= g; }
    for (const b of [...this.hpf, ...Object.values(this.eq)]) {
      if (b.bypass) continue;
      for (let i = 0; i < n; i++) { L[i] = b.tick(L[i], 0); R[i] = b.tick(R[i], 1); }
    }
    for (const b of this.sec) if (b.on) b.process(L, R, n, this.pos);
    this.pos += n;
    for (const d of this.dyn) d.process(L, R, n);
    this.hfsoft.process(L, R, n);
    this.kick.process(L, R, n);
    this.punch.process(L, R, n);
    this.glue.process(L, R, n);
    this.color.process(L, R, n);
    this.space.process(L, R, n);
    this.stereo.process(L, R, n);
  }
  process(L, R, n) {
    this.processPre(L, R, n);
    this.limiter.process(L, R, n);
  }
  meters() {
    return {
      dyn: this.dyn.map((d) => d.gr),
      glue: this.glue.gr,
      kick: this.kick.takePeak(),
      limiter: this.limiter.gr,
    };
  }
  reset() {
    [...this.hpf, ...Object.values(this.eq)].forEach((b) => b.reset());
    this.dyn.forEach((d) => d.reset());
    this.sec.forEach((b) => b.reset());
    [this.kick, this.punch, this.hfsoft, this.stereo, this.glue, this.color, this.space, this.limiter].forEach((m) => m.reset());
  }
}

// Section-only band cut: a bell over [loHz, hiHz] whose gain follows the timeline
// (gainDb inside the ranges, fadeS linear ramps outside them; port of chain_j range_mask).
// Coefficients are re-designed every SEC_STEP samples; outside the ranges the band is not touched.
const SEC_STEP = 64;
class SectionBand {
  constructor(fs) { this.fs = fs; this.bq = new Biquad(2); this.on = false; this.lastDb = null; }
  set(s) {
    this.on = !!(s && s.gainDb && s.ranges && s.ranges.length && s.hiHz > s.loHz);
    if (!this.on) return;
    const n = Math.log2(s.hiHz / s.loHz), w = 2 ** n;
    this.hz = Math.sqrt(s.loHz * s.hiHz); this.q = Math.sqrt(w) / (w - 1);
    this.gainDb = s.gainDb; this.fade = Math.max(0.01, s.fadeS ?? 2); this.ranges = s.ranges;
    this.lastDb = null;
  }
  mask(t) {
    let m = 0;
    for (const [t0, t1] of this.ranges) m = Math.max(m, Math.min(1, Math.max(0, Math.min((t - t0 + this.fade) / this.fade, (t1 - t + this.fade) / this.fade))));
    return m;
  }
  process(L, R, n, pos) {
    const fs = this.fs, bq = this.bq;
    for (let o = 0; o < n; o += SEC_STEP) {
      const e = Math.min(n, o + SEC_STEP), db = this.gainDb * this.mask((pos + o + (e - o) / 2) / fs);
      if (Math.abs(db) < 1e-3) { this.lastDb = 0; bq.reset(); continue; }
      if (db !== this.lastDb) { bq.c = design('peaking', fs, this.hz, this.q, db); this.lastDb = db; }
      for (let i = o; i < e; i++) { L[i] = bq.tick(L[i], 0); R[i] = bq.tick(R[i], 1); }
    }
  }
  reset() { this.bq.reset(); this.lastDb = null; }
}

// Offline render of whole arrays. Returns new Float32Arrays aligned with the
// input (latency removed). `stage`: 'full' | 'pre' (pre-limiter only).
// `start`: song position (samples) of L0[0], for the section automation of excerpt renders.
export function renderOffline(L0, R0, fs, params, { stage = 'full', block = 4096, onProgress, start = 0 } = {}) {
  const chain = new MasterChain(fs);
  chain.setParams(params);
  chain.pos = start;
  const lat = stage === 'full' ? chain.latency : Math.round(chain.color.latency);
  const N = L0.length, total = N + lat;
  const outL = new Float32Array(N), outR = new Float32Array(N);
  const bl = new Float64Array(block), br = new Float64Array(block);
  for (let s = 0; s < total; s += block) {
    const n = Math.min(block, total - s);
    for (let i = 0; i < n; i++) {
      const k = s + i;
      bl[i] = k < N ? L0[k] : 0; br[i] = k < N ? R0[k] : 0;
    }
    if (stage === 'full') chain.process(bl, br, n); else chain.processPre(bl, br, n);
    for (let i = 0; i < n; i++) {
      const k = s + i - lat;
      if (k >= 0 && k < N) { outL[k] = bl[i]; outR[k] = br[i]; }
    }
    if (onProgress && (s / block) % 64 === 0) onProgress(s / total);
  }
  return { L: outL, R: outR, chain };
}

// Limiter only, on a cached pre-limiter render.
// The undriven true peaks of a pre render are cached per array (drive-independent), so each
// limiter pass of the loudness search skips the 4x interpolation.
const peakCache = new WeakMap();
export function renderLimiter(L0, R0, fs, params) {
  const lim = new Limiter(fs);
  lim.set({ driveDb: params.driveDb, ceilingDb: params.ceilingDb, release: params.limRelease });
  const lat = lim.latency, N = L0.length, block = 8192;
  let c = peakCache.get(L0);
  if (!c || c.R !== R0) { c = new PeakSource(L0, R0, N + lat, lim.tp.P); peakCache.set(L0, c); }
  const outL = new Float32Array(N), outR = new Float32Array(N);
  const bl = new Float64Array(block), br = new Float64Array(block);
  for (let s = 0; s < N + lat; s += block) {
    const n = Math.min(block, N + lat - s);
    for (let i = 0; i < n; i++) { const k = s + i; bl[i] = k < N ? L0[k] : 0; br[i] = k < N ? R0[k] : 0; }
    lim.processPeaks(bl, br, c, s, n);
    for (let i = 0; i < n; i++) { const k = s + i - lat; if (k >= 0 && k < N) { outL[k] = bl[i]; outR[k] = br[i]; } }
  }
  return { L: outL, R: outR };
}

export { design };
