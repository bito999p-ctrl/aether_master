// Copyright (c) 2026 Sonografica. All rights reserved.
// High-level engine API shared by the browser worker and the Node harness.
import { resample } from './resample.js';
import { renderOffline, renderLimiter, boostAt } from './chain.js';
import { bandShares, CLAR_BANDS, diagnose, ltas, bandEnvelope, calibrateThreshold, punchMakeup, airShare, topSurge, hfPeaks, glueLevels, calibrateGlue, hfLoud, kickCrest, microCrest, abruptEnd, lowHigh } from './analyze.js';
import { Space } from './color.js';
import { Biquad } from './filters.js';
import { toneScan } from './tonelines.js';
import { hfHitShare, kickHits } from './dynamics.js';
import { lineCeiling } from './lineceil.js';
import { gloss } from './gloss.js';
import { tonalLift, noiseShare } from './tonallift.js';
import { lowDrift, fixDrift, bandMap, DRIFT_SEVERE } from './lowdrift.js';
import { tr } from './i18n.js';
import { prescribe, lowMidOverPresence, KICK_RANGE, MUD_RANGE, applyPrefs, tameAir, liftHigh, trimLift, trimClarity, trimBright, tameKick, tameLow, restHighBells, pinTen, tameTen, PIN_LO, PIN_HI, AIR_CAP, SPIKE_CAP, TOP_CAP, CRASH_CAP, HAT_CAP } from './prescribe.js';
import { kPower100ms, integratedFromPowers, integrated, truePeakDb } from './loudness.js';

const preKey = (params) => JSON.stringify({ ...params, driveDb: 0, targetLufs: 0, ceilingDb: 0, limRelease: 0, endTail: 0 });

export const LIM_TAKE_MAX = 1.5; // LU the limiter may take to reach the auto target (autoMaster)

export class Session {
  constructor(L, R, fs) {
    this.L = L; this.R = R; this.fs = fs;
    this.srcL = L; this.srcR = R; this.lineKey = 'none'; // L / R: the source after the smooth ceiling line (ensureLine)
    this.M = new Float32Array(L.length);
    for (let i = 0; i < L.length; i++) this.M[i] = 0.5 * (L[i] + R[i]);
    this.envCache = new Map();
    this.pre = null; this.preKey = '';
  }
  analyze(onProgress) {
    this.diag = diagnose(this.L, this.R, this.fs, onProgress);
    this.diag.kickCrestDb = kickCrest(this.M, this.fs);
    this.diag.microCrestDb = microCrest(this.M, this.fs);
    { const t = toneScan(this.M, this.fs, PIN_LO, PIN_HI); this.diag.tenLines = t.lines; this.diag.tenSecLines = t.section; }
    this.diag.endAbrupt = abruptEnd(this.M, this.fs);
    this.diag.kickHits = kickHits(this.M, this.fs);
    // cymbal-attack share on the polished source (2026-12-05): Polish already takes ~1 dB off each 4-16 kHz hit, so
    // measured on the raw source the softener was set 0.5-1 dB deeper than needed on 3 songs. Default amount (100 %);
    // the result is kept as the Polish cache, so ensureLine reuses it.
    {
      if (!this.glossOut || this.glossOut.key !== 'g1') this.glossOut = { key: 'g1', ...gloss(this.srcL, this.srcR, this.fs, 1) };
      const g = this.glossOut, Mg = new Float32Array(g.L.length);
      for (let i = 0; i < Mg.length; i++) Mg[i] = 0.5 * (g.L[i] + g.R[i]);
      this.diag.hfHitPct = hfHitShare(Mg, this.fs);
    }
    this.diag.lowDrift = lowDrift(this.srcL, this.srcR, this.fs);
    return this.diag;
  }
  // The source with the tones above the smooth 8-16 kHz line taken down to it, for these params (lineceil.js).
  // Every render starts here; the two last settings are kept, so module on/off and undo are instant.
  ensureLine(p, onProgress) {
    // gloss (gloss.js) first, on the untouched source; the line and the late-lows fix then work on its output
    const ga = p.off && p.off.gloss ? 0 : Math.max(0, Math.min(1.5, (p.glossMix ?? 0) / 100)), gk = ga > 0 ? `g${ga}` : '';
    let base = { L: this.srcL, R: this.srcR };
    if (gk) {
      if (!this.glossOut || this.glossOut.key !== gk) this.glossOut = { key: gk, ...gloss(this.srcL, this.srcR, this.fs, ga, onProgress) };
      base = this.glossOut;
    }
    const amount = p.off && p.off.line ? 0 : Math.max(0, Math.min(1, (p.lineMix ?? 100) / 100)), lineDb = p.lineDb ?? 0, more = !!p.lineMore;
    const key = amount > 0 ? `${gk}|${lineDb}|${amount}|${+more}` : gk || 'none';
    // late low-end growth on top of the line (lowdrift.js); 0 = the source is untouched
    const dm = p.off && p.off.drift ? 0 : (p.driftMix ?? 0) / 100;
    const moves = dm > 0 ? (this.diag && this.diag.lowDrift ? this.diag.lowDrift : lowDrift(this.srcL, this.srcR, this.fs)).moves : [];
    const full = moves.length ? `${key}|d${dm}` : key;
    if (full === this.lineKey && !(p.clarLoDb > 0 || p.clarHiDb > 0)) return;
    const cache = this.lineCache ||= new Map();
    let o = amount > 0 ? cache.get(key) : base;
    if (!o) o = lineCeiling(base.L, base.R, this.fs, { lineDb, amount, more }, onProgress);
    if (amount > 0) { cache.delete(key); cache.set(key, o); if (cache.size > 2) cache.delete(cache.keys().next().value); }
    if (full !== key) {
      const dc = this.driftCache ||= new Map();
      let d = dc.get(full);
      if (!d) {
        d = fixDrift(o.L, o.R, this.fs, moves, dm, onProgress);
      }
      dc.delete(full); dc.set(full, d); if (dc.size > 2) dc.delete(dc.keys().next().value);
      o = d;
    }
    // clarity lift on the tonal bins (tonallift.js), last before the chain
    const tl = p.off && p.off.tone ? 0 : 1, cl = tl ? (p.clarLoDb || 0) : 0, ch = tl ? (p.clarHiDb || 0) : 0;
    const tkey = cl > 0 || ch > 0 ? `${full}|t${cl}|${ch}` : full;
    if (tkey === this.lineKey) return;
    if (tkey !== full) {
      const tc = this.tonalCache ||= new Map();
      let t = tc.get(tkey);
      if (!t) t = tonalLift(o.L, o.R, this.fs, cl, ch, onProgress, this.srcNoiseShare ??= noiseShare(this.srcL, this.srcR, this.fs));
      tc.delete(tkey); tc.set(tkey, t); if (tc.size > 2) tc.delete(tc.keys().next().value);
      o = t;
    }
    this.L = o.L; this.R = o.R; this.lineKey = tkey;
    this.preKey = ''; if (this.exCache) this.exCache = {};
  }
  // What the late low-end control finds and would do with these params (also while it is switched off).
  driftReport(p) {
    const d = this.diag.lowDrift, dm = (p.driftMix ?? 0) / 100, src = { L: this.srcL, R: this.srcR };
    const o = d.moves.length && dm > 0 ? fixDrift(src.L, src.R, this.fs, d.moves, dm) : src;
    // time x frequency: dB against the mean of the louder first-half cells (500-4k), per 1/3-octave band
    const mA = this.mapSrc ||= bandMap(src.L, src.R, this.fs), mB = o === src ? mA : bandMap(o.L, o.R, this.fs), T = mA.db[0].length;
    const lev = Array.from({ length: T }, (_, t) => { let s = 0; mA.fc.forEach((f, b) => { if (f > 500 && f < 4000) s += 10 ** (mA.db[b][t] / 10); }); return s; });
    const ref = [...Array(T >> 1).keys()].slice(Math.floor(T * 0.05)).sort((x, y) => lev[y] - lev[x]); ref.length = Math.max(1, Math.round(ref.length * 0.4));
    const base = mA.db.map((v) => 10 * Math.log10(ref.reduce((s, t) => s + 10 ** (v[t] / 10), 0) / ref.length));
    const rel = (m) => m.db.map((v, b) => Array.from(v, (x) => +Math.max(-30, x - base[b]).toFixed(1)));
    const map = { fc: mA.fc, step: mA.step, a: rel(mA), b: rel(mB) };
    const pr = d.moves.length ? lowDrift(o.L, o.R, this.fs, () => {}, d.moves).moves : [];
    return { severity: d.severity, map,
      moves: d.moves.map((v) => ({ ...v, after: pr.find((x) => x.lo === v.lo && x.t0 === v.t0)?.body ?? v.body })) };
  }
  auto() {
    const a = prescribe(this.diag), d = this.diag.lowDrift;
    if (!d || d.severity < DRIFT_SEVERE) return a;
    const mm = (t) => `${Math.floor(t / 60)}:${String(Math.round(t % 60)).padStart(2, '0')}`;
    const list = [...d.moves].sort((x, y) => x.cut * (x.t1 - x.t0) - y.cut * (y.t1 - y.t0)).slice(0, 3);
    const isNew = d.moves.some((v) => v.kind === 'new'); // may be an arranged instrument: never corrected unasked
    const ja = list.map((v) => `${v.lo}–${v.hi} Hz ${mm(v.t0)}–${mm(v.t1)} +${v.body} dB`).join('・'), en = list.map((v) => `${v.lo}-${v.hi} Hz ${mm(v.t0)}-${mm(v.t1)} +${v.body} dB`).join(', ');
    return { ...a, params: isNew ? a.params : { ...a.params, driftMix: 100 }, reasons: [...a.reasons, { key: 'driftMix', text: isNew
      ? tr(`途中から新しい低音が入っています（${ja}）。意図した楽器かもしれないので、補正は OFF のままです`, `A new low layer enters mid-song (${en}). It may be intended, so the correction stays off`)
      : tr(`後半で低音だけが大きくなっています（${ja}、中域の増えを差し引いた値）→ 増えた分だけ下げる。音量は変えない`, `Only the lows grow late in the song (${en}, beyond what the mids grew) → taken down by that much; level is not ridden`) }] };
  }

  // The whole auto pass (browser worker and Node harness): prescribe, lock loudness, then the master-measured
  // fixes, each followed by one re-solve: 9-10k fizz / 11k grit (tameAir), over-cut or too-dark highs
  // (liftHigh), lows over the reference range (tameLow), kick harder than the source (tameKick). Returns { auto, params }.
  // onProgress(f, text): f = share of the whole auto pass (0-1), text = which step runs now. The loudness solve
  // runs again after every check that changed the settings, so without the step name the bar looked like the
  // same 0-100 % loudness job repeating (user 2026-12-02 「同じことをずっと繰り返してる感じ」).
  autoMaster(prefs, onProgress = () => {}) {
    let auto = this.auto();
    const checks = [
      [tr('空気感（16k 以上）の出すぎ', 'air band (16k+) excess'), (a, p) => tameAir(a, this.airExcess(p))],
      [tr('高域の暗さ', 'too-dark highs'), (a, p) => liftHigh(a, this.masterHf(p), this.diag.loudSpec, this.diag.hfLoud && this.diag.hfLoud.above12kDb)],
      [tr('高域の明るさ', 'too-bright highs'), (a, p) => (a.decisions.brightAimDb != null ? trimBright(a, this.masterHf(p)) : a)],
      [tr('低域のふくらみ', 'low-end bloom'), (a, p) => tameLow(a, this.masterLh(p), this.diag.loudSpec)],
      [tr('キックの出すぎ', 'kick excess'), (a, p) => tameKick(a, this.kickExcess(p))],
      [tr('高域の抑え', 'high-band bells'), (a) => restHighBells(a)],
      [tr('シャリシャリした線（8〜16k）', 'shrill tone lines (8-16k)'), (a) => pinTen(a, this.diag.tenLines, this.diag.tenSecLines)],
      [tr('10k 付近の痛さ', '10k harshness'), (a) => (a.decisions.tenLines ? a : tameTen(a, this.diag.loudSpec, this.fs))],
      ...[0, 1].map(() => [tr('高域の持ち上げすぎ', 'high lift, on the finished master'), (a, p) => (a.decisions.liftAimDb != null ? trimLift(a, this.masterHf(p), this.diag.loudSpec) : a)]),
      ...[0, 1].map(() => [tr('輪郭の持ち上げすぎ', 'outline lift, on the finished master'), (a, p) => (a.params.clarLoDb > 0 || a.params.clarHiDb > 0 ? trimClarity(a, this.masterClarity(p)) : a)]),
    ];
    const T = checks.length + 1;
    const say = (i, text) => (f) => onProgress((i + Math.min(1, Math.max(0, f))) / T, `${tr('自動設定', 'Auto')} ${i + 1}/${T}${tr('：', ': ')}${text}`);
    // first solve: whole song, exact. Re-solves after a fix: drive from the 8 excerpts (+ the offset measured at
    // the first solve) and only the song render the next check needs; render() trims the last 0.1 LU anyway.
    this.ensureLine(applyPrefs(auto.params, prefs), say(0, tr('シャリシャリした線を切り取り中', 'cutting the shrill tone lines')));
    const solve = (i, text, fast) => { const p = this.calibrate(applyPrefs(auto.params, prefs)); p.driveDb = this.solveLoudness(p, say(i, text), { fast, withPre: true }); return p; };
    let p = solve(0, tr('音量を目標に合わせ中', 'matching the target loudness'), false);
    checks.forEach(([name, check], k) => {
      const i = k + 1;
      say(i, tr(`${name}を確認中`, `checking ${name}`))(0);
      const next = check(auto, p);
      const changed = next.params !== auto.params;
      auto = next;
      if (changed) p = solve(i, tr(`${name}を直したので、その音で聴き直し中`, `fixed ${name}, re-checking with it`), true);
    });
    // How many LU the limiter takes to reach the target (pre-limiter loudness + drive - target). Over LIM_TAKE_MAX the
    // target comes down until it takes about that: on "ambivalence" (-11.6 LUFS source, peaks at 0 dBFS) -10.8 took
    // 2.85 LU (6 other songs 0.03-0.43), ducked the mids on every bass note and the bass floated free; at -12 LUFS it
    // sounded as glued as the source (2026-12-06). Streaming turns it down to -14 anyway, so the trade is not worth it.
    const take = () => (Number.isFinite(this.preLufs) ? this.preLufs + p.driveDb - p.targetLufs : 0);
    const take0 = take();
    if (take0 > LIM_TAKE_MAX + 0.1) {
      const t0 = p.targetLufs;
      for (let k = 0; k < 2 && take() > LIM_TAKE_MAX + 0.1; k++) {
        auto = { ...auto, params: { ...auto.params, targetLufs: +(auto.params.targetLufs - (take() - LIM_TAKE_MAX)).toFixed(1) } };
        p = solve(T - 1, tr('リミッターが削りすぎないよう音圧を調整中', 'easing the loudness so the limiter does not squash'), false);
      }
      const old = auto.reasons.find((r) => r.key === 'targetLufs');
      auto = { ...auto, reasons: [...auto.reasons.filter((r) => r !== old), { key: 'targetLufs', text: (old ? old.text + tr('。', '. ') : '') + tr(
        `目標 ${t0} LUFS ではリミッターが ${take0.toFixed(1)} dB 削り、大きい音が鳴るたびに全体が押し下げられてまとまりが崩れる → ${LIM_TAKE_MAX} dB 以内に収まる ${p.targetLufs} LUFS に下げる（配信では -14 前後にそろえられるので、上げた分はほぼ戻される）`,
        `At ${t0} LUFS the limiter takes ${take0.toFixed(1)} dB and ducks the whole mix on every loud hit → lowered to ${p.targetLufs} LUFS, where it takes ${LIM_TAKE_MAX} dB at most (streaming levels it to around -14 anyway)`) }] };
    }
    if (Number.isFinite(this.preLufs)) auto = { ...auto, decisions: { ...auto.decisions, limTakeLu: +take().toFixed(2), limTakeAtStartLu: +take0.toFixed(2) } };
    return { auto, params: p };
  }

  // Fill calibrated values: dyn thresholds (per depth) and punch makeup.
  calibrate(params) {
    const p = structuredClone(params);
    if (this.diag && this.diag.lowDrift && p.driftMix > 0) p.driftMoves = this.diag.lowDrift.moves.map(({ lo, hi, t0, t1 }) => ({ lo, hi, t0, t1 }));
    else delete p.driftMoves;
    p.kickRef = this.diag && this.diag.kickHits ? this.diag.kickHits.ref : null;
    for (const d of p.dyn) {
      const key = `${d.hz}|${d.q}|${d.att}|${d.rel}`;
      if (!this.envCache.has(key)) this.envCache.set(key, bandEnvelope(this.M, this.fs, d));
      // narrow resonance bells cut back what the EQ stages add at their frequency, so the loud-moment
      // net is -depth. Broad bands (crash / fizz / de-ess / 11k / harsh) don't: there it would cancel the
      // high shelf on every loud moment (E1: +2.1 dB shelf, loud >5 kHz still 2.3 dB under target).
      const depth = d.depth > 0 ? d.depth + (d.q >= 4 ? Math.max(0, boostAt(p, d.hz, this.fs)) : 0) : 0;
      d.cut = depth;
      d.thr = depth > 0 ? this.memo(`thr|${key}|${depth}|${d.ratio}`, () => calibrateThreshold(this.envCache.get(key), depth, d.ratio, Math.max(6, depth * 3))) : 0;
    }
    p.punchMakeupDb = this.memo(`punch|${p.punchDb}|${p.tightDb}`, () => punchMakeup(this.M, this.fs, p.punchDb, p.tightDb));
    // glue: the amount on the loud parts is the setting; the threshold follows the song
    if (p.glueDepth != null && !(p.glueDepth > 0)) p.glueThr = 0;
    else if (p.glueDepth > 0) {
      const key = `glue|${p.glueRelPeak}|${p.glueRelRms}`;
      if (!this.envCache.has(key)) this.envCache.set(key, glueLevels(this.srcL, this.srcR, this.fs, { releasePeak: p.glueRelPeak, releaseRms: p.glueRelRms }));
      // levels are on the raw source: the threshold follows the input trim and what the tone EQ does
      // to the loud-part spectrum above the 100 Hz sidechain filter
      const thr = this.memo(`glueThr|${key}|${p.glueDepth}|${p.glueRatio}|${p.glueAttack}`,
        () => calibrateGlue(this.envCache.get(key), p.glueDepth, { ratio: p.glueRatio, attack: p.glueAttack, releasePeak: p.glueRelPeak }, this.fs));
      p.glueThr = +(thr
        + p.inputDb + this.eqLevelDb(p)).toFixed(2);
    }
    return p;
  }

  // Calibration results are pure functions of the source and their arguments: computed once per key.
  memo(key, f) {
    const m = this.calCache ||= new Map();
    if (!m.has(key)) m.set(key, f());
    return m.get(key);
  }

  // Level change (dB) of the loud-part spectrum above 100 Hz from the static EQ.
  eqLevelDb(p) {
    const s = this.diag && this.diag.loudSpec;
    if (!s) return 0;
    let a = 0, b = 0;
    s.hz.forEach((f, i) => { if (f < 100) return; const e = 10 ** (s.db[i] / 10); a += e * 10 ** (boostAt(p, f, this.fs) / 10); b += e; });
    return b > 0 ? 10 * Math.log10(a / b) : 0;
  }

  // 9-10 kHz match (夜響 A/B 2026-09-28, "match typical masters"): loud-part 9-10 kHz share of the
  // master (after solveLoudness: one limiter pass on the cached pre render), in dB above the
  // brightest reference track, and its 9-10 kHz spike crest in dB above the spikiest one
  // (<= 0: in range). The limiter itself adds -0.3..+0.9 dB to the share.
  // topDb: loud-part 10.5-12.5 kHz surges above TOP_CAP (E1 A/B 2026-09-29).
  airExcess(params) {
    if (preKey(params) !== this.preKey) throw new Error('airExcess: run solveLoudness first');
    const o = renderLimiter(this.pre.L, this.pre.R, this.fs, params);
    const s = airShare(o.L, o.R, this.fs);
    const topDb = +(topSurge(o.L, o.R, this.fs) - TOP_CAP).toFixed(2);
    const h = hfPeaks(o.L, o.R, this.fs);
    const pk = h == null ? {} : { crashDb: +(h.crash - CRASH_CAP).toFixed(2), hatDb: +(h.hat - HAT_CAP).toFixed(2) };
    return s == null ? { shareDb: 0, spikeDb: 0, topDb, ...pk } : { shareDb: +(s.share - AIR_CAP).toFixed(2), spikeDb: +(s.crest - SPIKE_CAP).toFixed(2), topDb, ...pk };
  }

  // Loud-part >5 kHz and >12 kHz shares (dB) of the loudness-locked master, with every loud-only bell in place.
  masterHf(params) {
    if (preKey(params) !== this.preKey) throw new Error('masterHf: run solveLoudness first');
    const o = renderLimiter(this.pre.L, this.pre.R, this.fs, params), M = new Float32Array(o.L.length);
    for (let i = 0; i < M.length; i++) M[i] = 0.5 * (o.L[i] + o.R[i]);
    return hfLoud(M, this.fs);
  }

  // Outline band shares of the loudness-locked master (analyze.bandShares), for trimClarity.
  masterClarity(params) {
    if (preKey(params) !== this.preKey) throw new Error('masterClarity: run solveLoudness first');
    const o = renderLimiter(this.pre.L, this.pre.R, this.fs, params), M = new Float32Array(o.L.length);
    for (let i = 0; i < M.length; i++) M[i] = 0.5 * (o.L[i] + o.R[i]);
    return bandShares(M, this.fs, CLAR_BANDS);
  }

  // Whole-song 20-250 Hz over 4-16 kHz (dB) of the loudness-locked master, as diagnose's lowHighRatioDb.
  masterLh(params) {
    if (preKey(params) !== this.preKey) throw new Error('masterLh: run solveLoudness first');
    const o = renderLimiter(this.pre.L, this.pre.R, this.fs, params), M = new Float32Array(o.L.length);
    for (let i = 0; i < M.length; i++) M[i] = 0.5 * (o.L[i] + o.R[i]);
    return lowHigh(M, this.fs);
  }

  // Kick-band peak/RMS of the loudness-locked master minus the source's (dB; > 0 = the kick hits harder than the source).
  kickExcess(params) {
    if (preKey(params) !== this.preKey) throw new Error('kickExcess: run solveLoudness first');
    if (this.diag.kickCrestDb == null) return 0;
    const o = renderLimiter(this.pre.L, this.pre.R, this.fs, params), M = new Float32Array(o.L.length);
    for (let i = 0; i < M.length; i++) M[i] = 0.5 * (o.L[i] + o.R[i]);
    const c = kickCrest(M, this.fs);
    return c == null ? 0 : +(c - this.diag.kickCrestDb).toFixed(2);
  }

  // Loudness lock: find the limiter drive that hits targetLufs (pre-limiter render cached).
  // The first solve uses the whole song. fast (re-solves after edits): solve on 8 short excerpts
  // (≈5x quicker) and add back the excerpt/full difference measured at the first solve.
  // The first full solve starts from the excerpt answer, so it needs only 1-2 whole-song passes.
  // withPre (with fast): also render the whole-song pre for these params, so the auto checks can measure the
  // master, but skip the whole-song drive search (auto pass re-solves, 2026-12-02: about a third of each re-solve).
  solveLoudness(params, onProgress = () => {}, { fast = false, withPre = false } = {}) {
    this.ensureLine(params, onProgress);
    const key = preKey(params);
    const hasEx = !!this.excerptSpans();
    let exDrive = null;
    if (hasEx) {
      const c = this.exCache ||= {};
      if (key !== c.preKey) { c.pre = this.renderExcerptPre(params); c.preKey = key; c.preLufs = integrated(c.pre.L, c.pre.R, this.fs); }
      if (fast && this.exOffset != null) {
        const guess = params.driveDb ? params.driveDb - this.exOffset : null;
        const d = +(this.solveOn(c.pre, c.preLufs, params, guess, 0.03, undefined, this.exSlope) + this.exOffset).toFixed(2);
        if (withPre && key !== this.preKey) {
          this.pre = renderOffline(this.L, this.R, this.fs, params, { stage: 'pre', onProgress: (f) => onProgress(0.2 + 0.8 * f) });
          this.preKey = key;
          this.preLufs = integrated(this.pre.L, this.pre.R, this.fs);
        }
        return d;
      }
      onProgress(0.05);
      exDrive = this.solveOn(c.pre, c.preLufs, params, null, 0.01);
      this.exSlope = this.lastSlope;
    }
    if (key !== this.preKey) {
      this.pre = renderOffline(this.L, this.R, this.fs, params, { stage: 'pre', onProgress: (f) => onProgress(0.1 + 0.6 * f) });
      this.preKey = key;
      this.preLufs = integrated(this.pre.L, this.pre.R, this.fs);
    }
    // start from the excerpt answer and its LUFS-per-dB slope (saves a whole-song pass or two)
    const drive = this.solveOn(this.pre, this.preLufs, params, exDrive, 0.05, (k) => onProgress(Math.min(0.98, 0.7 + 0.1 * k)), this.exSlope);
    if (hasEx && this.exOffset == null) this.exOffset = +(drive - exDrive).toFixed(3);
    return drive;
  }

  solveOn(pre, preLufs, params, guess, tol = 0.05, onPass = () => {}, slope = null) {
    const target = params.targetLufs;
    let pass = 0;
    const meas = (drive) => {
      onPass(pass++);
      const o = renderLimiter(pre.L, pre.R, this.fs, { ...params, driveDb: drive });
      return integratedFromPowers(kPower100ms(o.L, o.R, this.fs));
    };
    // secant iterations starting from the previous drive, or the no-limiting estimate
    let x0 = guess ?? target - preLufs, y0 = meas(x0) - target;
    if (Math.abs(y0) < tol) return +x0.toFixed(2);
    let x1 = x0 - y0 / (slope || 0.83), y1 = meas(x1) - target;
    for (let it = 0; it < 8 && Math.abs(y1) >= tol; it++) {
      const x2 = Math.abs(y1 - y0) < 1e-6 ? x1 - y1 : x1 - y1 * (x1 - x0) / (y1 - y0);
      x0 = x1; y0 = y1;
      x1 = Math.max(-12, Math.min(24, x2)); y1 = meas(x1) - target;
    }
    const sl = (y1 - y0) / (x1 - x0);
    this.lastSlope = sl > 0.1 && sl < 1.5 ? sl : null;
    // drive at its 24 dB stop and still short of the target: the loudness this song can reach (shown in the app).
    // The stop is not the cause: once nearly every sample is limited, the slow second release (6 x release) keeps the
    // gain at ceiling / peak envelope, so more drive no longer adds loudness (_test: +13 -> +24 dB gave +0.15 LU).
    // Past that only faster release or clipping would add level, at the cost of distortion and pumping.
    this.lastReach = x1 >= 23.99 && y1 < -tol ? { lufs: +(y1 + target).toFixed(1) } : null;
    return +x1.toFixed(2);
  }

  // Average spectra for the analyser overlay, each on the same excerpts and shifted so its own
  // integrated loudness equals the target (loudness-matched: only the tone difference shows).
  // The master is measured before the limiter (same tone, much cheaper; reuses the solve cache).
  sourceLtas(target) {
    if (!this.srcLt) {
      const spans = this.excerptSpans();
      let L = this.srcL, R = this.srcR;
      if (spans) {
        const len = spans.reduce((a, x) => a + x.e - x.s, 0);
        L = new Float32Array(len); R = new Float32Array(len);
        let o = 0;
        for (const { s, e } of spans) { L.set(this.srcL.subarray(s, e), o); R.set(this.srcR.subarray(s, e), o); o += e - s; }
      }
      this.srcLt = { db: ltas(L, R, this.fs), lufs: integrated(L, R, this.fs) };
    }
    return { db: this.srcLt.db, offsetDb: target - this.srcLt.lufs };
  }
  masterLtas(params) {
    this.ensureLine(params);
    const key = preKey(params), ex = !!this.excerptSpans();
    const c = ex ? (this.exCache ||= {}) : this;
    if (c.preKey !== key) {
      c.pre = ex ? this.renderExcerptPre(params) : renderOffline(this.L, this.R, this.fs, params, { stage: 'pre' });
      c.preKey = key;
      c.preLufs = integrated(c.pre.L, c.pre.R, this.fs);
    }
    if (c.ltKey !== key) { c.ltKey = key; c.lt = ltas(c.pre.L, c.pre.R, this.fs); }
    return { db: c.lt, offsetDb: params.targetLufs - c.preLufs };
  }

  // 8 evenly spaced 4 s excerpts (each with 1.5 s warm-up); null for short songs
  excerptSpans() {
    const fs = this.fs, n = this.L.length, seg = 4 * fs, warm = Math.round(1.5 * fs), K = 8;
    if (n < 60 * fs) return null;
    return Array.from({ length: K }, (_, k) => {
      const s = Math.round(((k + 0.5) * n) / K - seg / 2);
      return { s0: Math.max(0, s - warm), s, e: s + seg };
    });
  }
  renderExcerptPre(params) {
    const spans = this.excerptSpans(), len = spans.reduce((a, x) => a + x.e - x.s, 0);
    const L = new Float32Array(len), R = new Float32Array(len);
    let o = 0;
    for (const { s0, s, e } of spans) {
      const r = renderOffline(this.L.subarray(s0, e), this.R.subarray(s0, e), this.fs, params, { stage: 'pre', start: s0 });
      L.set(r.L.subarray(s - s0), o); R.set(r.R.subarray(s - s0), o); o += e - s;
    }
    return { L, R };
  }

  // How much each module really changes the sound with these params, on the excerpt spans (the whole song
  // when it is short). Measured, not read from the settings: a 3 dB band that never triggers, or a late-lows
  // fix with nothing to take down, comes out as nothing. Per 1/3-octave band (40 Hz-16 kHz: below that a low cut's large but barely audible change would dominate) and 0.5 s
  // frame, on mid and side, the level with the module against without it: { mean, p99 } of |change| in dB
  // (capped at 12 dB a cell) over the cells that are audible (within 40 dB of the frame's loudest band).
  // p99 = where it acts: a +3 dB bell at 1 kHz on noise reads 3 dB. Magnitudes only, so the
  // phase turn of a filter does not count as a change. Pre-processing (gloss, line, drift): its cached input
  // vs output. Chain modules: the excerpts rendered once more with that module switched off (pre-limiter,
  // same drive, so only that module differs). loud: loudness the limiter takes (LU). Off modules: null.
  moduleEffects(params) {
    this.ensureLine(params);
    const fs = this.fs, off = params.off || {};
    const spans = this.excerptSpans() || [{ s0: 0, s: 0, e: this.L.length }];
    const len = spans.reduce((a, v) => a + v.e - v.s, 0);
    const cutOut = (x) => {
      const L = new Float32Array(len), R = new Float32Array(len);
      let o = 0;
      for (const { s, e } of spans) { L.set(x.L.subarray(s, e), o); R.set(x.R.subarray(s, e), o); o += e - s; }
      return { L, R };
    };
    const render = (p, stage) => {
      const L = new Float32Array(len), R = new Float32Array(len);
      let o = 0;
      for (const { s0, s, e } of spans) {
        const r = renderOffline(this.L.subarray(s0, e), this.R.subarray(s0, e), fs, p, { stage, start: s0 });
        L.set(r.L.subarray(s - s0), o); R.set(r.R.subarray(s - s0), o); o += e - s;
      }
      return { L, R };
    };
    const maps = (x) => {
      const nR = Float32Array.from(x.R, (v) => -v);
      return [bandMap(x.L, x.R, fs, 0.5, 29), bandMap(x.L, nR, fs, 0.5, 29)]; // mid, side; 25 Hz-16 kHz
    };
    const diff = (a, refMaps) => {
      const am = maps(a), d = [];
      refMaps.forEach((r, m) => {
        const T = r.db[0].length;
        for (let t = 0; t < T; t++) {
          let top = -Infinity;
          for (let b = 0; b < r.fc.length; b++) top = Math.max(top, refMaps[0].db[b][t]);
          for (let b = 2; b < r.fc.length; b++) if (r.db[b][t] > top - 40) d.push(Math.min(12, Math.abs(am[m].db[b][t] - r.db[b][t])));
        }
      });
      if (!d.length) return { mean: 0, p99: 0 };
      d.sort((x, y) => x - y);
      return { mean: +(d.reduce((x, y) => x + y, 0) / d.length).toFixed(2), p99: +d[Math.floor(d.length * 0.99)].toFixed(2) };
    };
    const fx = {};
    // pre-processing chain src -> gloss -> line -> drift, from the caches ensureLine has just filled
    const src = { L: this.srcL, R: this.srcR }, ga = off.gloss ? 0 : Math.max(0, Math.min(1.5, (params.glossMix ?? 0) / 100));
    const g = ga > 0 && this.glossOut?.key === `g${ga}` ? this.glossOut : src;
    const gx = cutOut(g);
    fx.gloss = g === src ? null : diff(gx, maps(cutOut(src)));
    const la = off.line ? 0 : Math.max(0, Math.min(1, (params.lineMix ?? 100) / 100));
    const ln = la > 0 ? this.lineCache?.get(`${ga > 0 ? `g${ga}` : ''}|${params.lineDb ?? 0}|${la}|${params.lineMore ? 1 : 0}`) : null;
    const lx = ln ? cutOut(ln) : gx;
    fx.line = ln ? diff(lx, maps(gx)) : null;
    fx.drift = off.drift || !((params.driftMix ?? 0) > 0) ? null : this.L === (ln || g).L ? { mean: 0, p99: 0 } : diff(cutOut(this), maps(lx));
    // chain modules
    const base = render(params, 'pre');
    for (const id of ['tone', 'eq', 'dyn', 'kick', 'punch', 'glue', 'color', 'stereo'])
      fx[id] = off[id] ? null : diff(base, maps(render({ ...params, off: { ...off, [id]: true } }, 'pre')));
    const fin = render(params, 'full');
    fx.loud = +Math.max(0, integrated(base.L, base.R, fs) + (params.driveDb ?? 0) - integrated(fin.L, fin.R, fs)).toFixed(1);
    return fx;
  }

  // The measurements recommendFixes reads, on the finished sound for these params (2026-12-09, user: 「おすすめ、
  // 調整後の音で判断してる？」「トーンのオンオフで変わるよね」): the whole song through the chain and the limiter,
  // then diagnose. Kick hits and the kick crest are read before the limiter (the hits that push it). The
  // whole-song pre-limiter render is kept as the solve cache. -> { diag, dec } in the shape recommendFixes takes.
  recheck(params, onProgress = () => {}) {
    this.ensureLine(params);
    const key = preKey(params);
    if (key !== this.preKey) {
      this.pre = renderOffline(this.L, this.R, this.fs, params, { stage: 'pre', onProgress: (f) => onProgress(0.5 * f) });
      this.preKey = key;
      this.preLufs = integrated(this.pre.L, this.pre.R, this.fs);
    }
    const o = renderLimiter(this.pre.L, this.pre.R, this.fs, params);
    const d = diagnose(o.L, o.R, this.fs, (f) => onProgress(0.5 + 0.35 * f));
    const Mp = new Float32Array(this.pre.L.length);
    for (let i = 0; i < Mp.length; i++) Mp[i] = 0.5 * (this.pre.L[i] + this.pre.R[i]);
    d.kickHits = kickHits(Mp, this.fs);
    d.lowDrift = lowDrift(o.L, o.R, this.fs);
    onProgress(1);
    const kc = kickCrest(Mp, this.fs), sec = d.sectionLufs.length ? [...d.sectionLufs].sort((x, y) => x - y) : [d.lufs];
    const q = (p) => sec[Math.round((p / 100) * (sec.length - 1))]; // as prescribe.js pct()
    const mud = d.excess ? lowMidOverPresence(d.excess.bands) : null;
    const growthHigh = Math.max(...Object.entries(d.growth).filter(([k]) => +k.split('-')[0] >= 4500).map(([, v]) => v));
    const dec = { muddy: mud != null && mud - MUD_RANGE[1] >= 0.3, lowMidOverPresDb: mud, kickStrong: kc != null && kc - KICK_RANGE[1] >= 0.1,
      highGrowthDb: +growthHigh.toFixed(1), sectionSpreadDb: +(q(95) - q(5)).toFixed(1) };
    const { sectionLufs, ...rest } = d;
    return { diag: rest, dec };
  }

  // Final render with a true-peak safety pass (like chain_j.limit()).
  render(params, onProgress, outFs = this.fs) {
    this.ensureLine(params);
    let p = { ...params };
    let out = renderOffline(this.L, this.R, this.fs, p, { onProgress });
    // fast (excerpt) solves can be a little off: nudge the drive once or twice
    for (let k = 0; k < 2; k++) {
      const err = params.targetLufs - integrated(out.L, out.R, this.fs);
      if (Math.abs(err) < 0.1) break;
      p = { ...p, driveDb: p.driveDb + err * 1.3 };
      out = renderOffline(this.L, this.R, this.fs, p);
    }
    let tp = truePeakDb(out.L, out.R);
    for (let k = 0; k < 5 && tp > params.ceilingDb + 0.02; k++) {
      p = { ...p, ceilingDb: p.ceilingDb - (tp - params.ceilingDb) - 0.05 };
      out = renderOffline(this.L, this.R, this.fs, p);
      tp = truePeakDb(out.L, out.R);
    }
    out = holdFadeGain(out, this.L, this.R, this.fs);
    if (outFs !== this.fs) {
      out = { L: resample(out.L, this.fs, outFs), R: resample(out.R, this.fs, outFs) };
      // the resampler's ringing can nudge the true peak: trim back under the ceiling
      tp = truePeakDb(out.L, out.R);
      if (tp > params.ceilingDb) {
        const g = 10 ** ((params.ceilingDb - tp - 0.02) / 20);
        for (const c of [out.L, out.R]) for (let i = 0; i < c.length; i++) c[i] *= g;
        tp = truePeakDb(out.L, out.R);
      }
    }
    if (params.endTail > 0) out = addEndTail(out, outFs, params.endTail);
    const P = kPower100ms(out.L, out.R, outFs);
    return { L: out.L, R: out.R, fs: outFs, qc: { lufs: +integratedFromPowers(P).toFixed(2), truePeakDb: +tp.toFixed(2), ceilingUsed: +p.ceilingDb.toFixed(2) } };
  }
}

// Fade-out ending: the limiter and glue hold the loud body down by several dB, so as the song fades out their gain
// reduction lets go and the tail comes up by the same amount (+6 dB against +0.7 dB in the body on "ambivalence",
// 2026-12-05): the fade sounds squashed. Like fading after the limiter, the tail keeps the overall gain the body had
// just before the fade. Only lowers; the body is untouched. Fade = after the last second within 6 dB of the loud
// level, when the song then drops by 12 dB or more within the last 25 s.
export function holdFadeGain(out, srcL, srcR, fs) {
  const W = Math.round(0.05 * fs), N = Math.min(out.L.length, srcL.length), nw = Math.floor(N / W);
  if (nw < 200) return out;
  const pw = (L, R, w) => { let s = 0; for (let i = w * W; i < (w + 1) * W; i++) s += L[i] * L[i] + R[i] * R[i]; return s / (2 * W) + 1e-14; };
  const sp = new Float64Array(nw), op = new Float64Array(nw);
  for (let w = 0; w < nw; w++) { sp[w] = pw(srcL, srcR, w); op[w] = pw(out.L, out.R, w); }
  const sec = (a, w) => { let s = 0; for (let k = Math.max(0, w - 19); k <= w; k++) s += a[k]; return 10 * Math.log10(s / Math.min(20, w + 1)); }; // 1 s ending at w
  const lv = Array.from({ length: nw }, (_, w) => sec(sp, w)), loud = [...lv].sort((x, y) => x - y)[Math.floor(nw * 0.9)];
  let f = nw - 1; while (f > 0 && lv[f] < loud - 6) f--;
  if (nw - f > 25 / 0.05 || nw - f < 20 || lv[nw - 1] > loud - 18) return out; // no fade (or the tail is the song)
  // gain the body had over the 3 s before the fade (power-weighted)
  let a = 0, b = 0; for (let w = Math.max(0, f - 60); w <= f; w++) { a += op[w]; b += sp[w]; }
  const gRef = a / b;
  // per window: how much more than gRef the tail got; 0.3 s smoothing, ramps between window centres
  const c = new Float64Array(nw).fill(1);
  for (let w = f + 1; w < nw; w++) { let o = 0, s = 0; for (let k = Math.max(f + 1, w - 3); k <= Math.min(nw - 1, w + 3); k++) { o += op[k]; s += sp[k]; } c[w] = Math.min(1, Math.sqrt(gRef * s / o)); }
  const L = Float32Array.from(out.L), R = Float32Array.from(out.R);
  for (let i = (f + 1) * W - (W >> 1); i < L.length; i++) {
    const x = (i - W / 2) / W, w0 = Math.max(f, Math.min(nw - 1, Math.floor(x))), w1 = Math.min(nw - 1, w0 + 1), t = Math.max(0, Math.min(1, x - w0));
    const g = i >= nw * W ? c[nw - 1] : c[w0] + (c[w1] - c[w0]) * t;
    L[i] *= g; R[i] *= g;
  }
  return { L, R };
}

// End tail for an abrupt (cut-off) ending: only the last 0.45 s of the finished master feeds a room
// (input HP 500 Hz), and only the part after the cut is kept, faded out over `sec` seconds. The song
// itself is unchanged sample for sample; the file gets `sec` seconds longer.
export function addEndTail(out, fs, sec) {
  const N = out.L.length, feed = Math.min(N, Math.round(0.45 * fs)), T = Math.round(sec * fs);
  const sp = new Space(fs);
  sp.set({ mix: 1, decay: Math.max(0.8, sec), predelay: 15, lowCut: 500, damp: 6000 });
  const hp = new Biquad(2).set('highpass', fs, 500, 0.7071);
  const len = feed + T, wl = new Float64Array(len), wr = new Float64Array(len);
  for (let i = 0; i < feed; i++) {
    // fade the feed in over 50 ms so the room does not start on a click
    const g = Math.min(1, i / (0.05 * fs));
    wl[i] = hp.tick(out.L[N - feed + i] * g, 0); wr[i] = hp.tick(out.R[N - feed + i] * g, 1);
  }
  // Space adds mix*wet to the input: keep the wet only
  const dl = Float64Array.from(wl), dr = Float64Array.from(wr);
  sp.process(wl, wr, len);
  for (let i = 0; i < len; i++) { wl[i] -= dl[i]; wr[i] -= dr[i]; }
  // level: the tail starts 10 dB under the last 0.1 s of the song
  const w = Math.min(N, Math.round(0.1 * fs));
  let es = 0, et = 0;
  for (let i = N - w; i < N; i++) es += out.L[i] ** 2 + out.R[i] ** 2;
  for (let i = feed; i < feed + w; i++) et += wl[i] ** 2 + wr[i] ** 2;
  const g = et > 0 ? Math.sqrt(es / et) * 10 ** (-10 / 20) : 0;
  const L = new Float32Array(N + T), R = new Float32Array(N + T);
  L.set(out.L); R.set(out.R);
  for (let i = 0; i < T; i++) {
    const f = g * 0.5 * (1 + Math.cos(Math.PI * i / T));
    L[N + i] = wl[feed + i] * f; R[N + i] = wr[feed + i] * f;
  }
  return { L, R };
}
