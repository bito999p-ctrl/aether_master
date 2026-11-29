// Copyright (c) 2026 Sonografica. All rights reserved.
// Diagnosis -> slider settings ("処方箋"). 2-mix port of chain_j.auto_prescription:
// same rules and lessons, with stem-specific moves replaced by mix-level ones.
import { DEFAULTS } from './chain.js';
import { design } from './filters.js';
import { tr } from './i18n.js';

const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const REF_LUFS = -14; // the chain works on audio trimmed to this level

export function prescribe(d) {
  const reasons = [];
  const why = (key, text) => reasons.push({ key, text });
  let bpm = d.bpm || 120;
  const bp = d.bassProfile || {};
  // 2-mix bass f0 (lowest strong peak): an 808 sits in the sub most of the time
  const movingBass = bp.rangeOct >= 0.9;
  const subBass = bp.f0p10 < 45;
  const is808 = subBass && bp.f0p50 < 50;
  const brightSource = d.lowHighRatioDb < 10;
  const veryDark = d.lowHighRatioDb >= 15;
  const sec = d.sectionLufs.length ? d.sectionLufs : [d.lufs];
  const spread = pct(sec, 95) - pct(sec, 5);
  const ballad = d.crestDb >= 15 && spread >= 6;
  const sparseDrums = d.lowOnsetRate < 0.6;
  // No "already mastered?" verdict: sources may carry a poor master, so every source is taken to
  // the same measured targets. Density (little crest left; Suno 2-mixes have 14-16 dB) only
  // scales the additive moves (kick, tape, room, bass lift) so a squashed source stays clear.
  const dense = d.crestDb < 12.5;
  const growthHigh = Math.max(...Object.entries(d.growth).filter(([k]) => +k.split('-')[0] >= 4500).map(([, v]) => v));

  const p = structuredClone(DEFAULTS);
  p.inputDb = +(REF_LUFS - d.lufs).toFixed(2);

  // loudness
  p.targetLufs = -10.8;
  if (is808) { p.targetLufs = -10.0; why('targetLufs', tr('808（音程が動く超低域ベース）を検出 → ヒップホップ基準の -10.0 LUFS', '808 (pitched sub bass) detected → hip-hop target -10.0 LUFS')); }
  if (ballad) {
    p.targetLufs = -13.0;
    if (bpm > 110) bpm /= 2;
    why('targetLufs', tr(`ダイナミクスが大きい（クレスト ${d.crestDb.toFixed(1)} dB、セクション差 ${spread.toFixed(1)} dB）→ バラード扱いで -13 LUFS、リリースは半分のテンポに合わせる`, `Very dynamic (crest ${d.crestDb.toFixed(1)} dB, section spread ${spread.toFixed(1)} dB) → treated as a ballad: -13 LUFS, releases at half tempo`));
  }
  if (!is808 && !ballad) why('targetLufs', tr('標準の目標 -10.8 LUFS / -1.0 dBTP', 'Standard target -10.8 LUFS / -1.0 dBTP'));
  const beat = 60000 / bpm;

  // low end
  p.hpfHz = is808 ? 25 : 32;
  why('hpfHz', is808 ? tr(`ベースの最低音が低い（p10 ${bp.f0p10} Hz）→ HPF を 25 Hz まで下げて最低音を残す`, `Very low bass notes (p10 ${bp.f0p10} Hz) → HPF lowered to 25 Hz to keep them`) : tr('32 Hz 以下の不要な超低域をカット', 'Cut unneeded sub-bass below 32 Hz'));
  // Band shares vs the majors (analyze.excessProfile). Fixed preset moves (280 Hz -1 always, +1 shelf below 90 Hz)
  // are gone: only bands that stick out get cut, and the lows are lifted only where they are clearly thin
  // (AIDAW excess_cuts, 2026-11-29 「帯域で決め打ちで下げるんじゃなくて、出ているところを削る」).
  const ex = d.excess || null;
  const bandOf = (hz) => ex && ex.bands.find((b) => hz >= b.lo && hz < b.hi);
  const overDb = (b) => b.shareDb - b.medianDb; // > 0: above the majors' median
  p.lowHz = Math.round(d.lowPeakHz);
  const coreBand = bandOf(p.lowHz), coreHeavy = !!coreBand && overDb(coreBand) >= 0;
  p.lowDb = movingBass || sparseDrums || dense || coreHeavy ? 0 : 1.0;
  why('lowDb', p.lowDb ? tr(`低域の芯（${p.lowHz} Hz）を +1 dB`, `+1 dB on the low-end core (${p.lowHz} Hz)`) : (movingBass ? tr('ベースの音程が大きく動く → 固定ベルは音ごとのムラになるので入れない', 'Bass notes move a lot → no fixed bell (it would make notes uneven)')
    : coreHeavy ? tr(`低域の芯（${p.lowHz} Hz 付近）はすでに一般的な楽曲の中央値以上（${overDb(coreBand) >= 0 ? '+' : ''}${overDb(coreBand).toFixed(1)} dB）→ 持ち上げない`, `The low-end core (around ${p.lowHz} Hz) is already at or above the typical median (${overDb(coreBand) >= 0 ? '+' : ''}${overDb(coreBand).toFixed(1)} dB) → no lift`)
    : tr('ドラムが少ない → 低域ベルなし', 'Few drums → no low bell')));
  p.mudHz = 280; p.mudDb = 0;
  // broad excess: loud-only bells on the bands above the major median + 2 dB (majors are a range, not a target),
  // by the excess, at most -2 dB. Above 4 kHz the shelf solve and the cymbal / fizz / 11k controls already
  // measure against typical masters, so only 20 Hz-4 kHz is handled here.
  const broad = ex ? ex.bands.filter((b) => b.hi <= 4000 && overDb(b) - BROAD_MARGIN >= BROAD_MIN) : [];
  const broadBells = broad.map((b) => {
    const hz = Math.round(Math.sqrt(b.lo * b.hi)), depth = +Math.min(BROAD_CAP, overDb(b) - BROAD_MARGIN).toFixed(1);
    return { id: `band${hz}`, label: tr(`出すぎ ${b.lo}–${b.hi} Hz`, `Excess ${b.lo}–${b.hi} Hz`), hz, q: b.lo < 60 ? 1.0 : 1.4, depth, ratio: 1.5, att: 10, rel: 150, on: true };
  });
  if (!ex) why('mudDb', tr('帯域バランスを測れなかった → 帯域カットなし', 'Band balance could not be measured → no band cuts'));
  else if (broadBells.length) why('band', tr(`一般的な楽曲の範囲（中央値 +${BROAD_MARGIN} dB）を超えて出ている帯域だけ、大きい瞬間に超えた分を削る: ${broad.map((b, i) => `${b.lo}–${b.hi} Hz +${overDb(b).toFixed(1)} dB → ${-broadBells[i].depth} dB`).join(' / ')}`,
    `Only bands above the typical range (median +${BROAD_MARGIN} dB) are cut, by the excess, at loud moments: ${broad.map((b, i) => `${b.lo}–${b.hi} Hz +${overDb(b).toFixed(1)} dB → ${-broadBells[i].depth} dB`).join(' / ')}`));
  else why('band', tr('20 Hz〜4 kHz に一般的な楽曲の範囲を超えて出ている帯域はない → 帯域カットなし', 'Nothing in 20 Hz–4 kHz sticks out beyond the typical range → no band cuts'));
  // section-only low-band cuts: a low band that rises > SEC_RISE dB over the song's own median for >= SEC_MIN s
  // (2 of 3 windows) is cut there by (rise - SEC_RISE), at most SEC_CAP, never below the majors' minimum share.
  // Automated on the timeline with SEC_FADE s crossfades (playback and export).
  p.sections = [];
  const secItems = ex ? sectionRises(ex.sections) : [];
  for (const s of secItems) if (s.gainDb) p.sections.push({ loHz: s.lo, hiHz: s.hi, ranges: [[s.t0, s.t1]], gainDb: s.gainDb, fadeS: SEC_FADE });
  const mmss = (t) => `${Math.floor(t / 60)}:${String(Math.round(t % 60)).padStart(2, '0')}`;
  if (secItems.length) why('sections', secItems.map((s) => s.gainDb
    ? tr(`${mmss(s.t0)}〜${mmss(s.t1)} だけ ${s.lo}–${s.hi} Hz が曲全体より ${s.riseDb} dB 大きくなる → その区間だけ ${s.gainDb} dB（前後 ${SEC_FADE} 秒でつなぐ）`, `${s.lo}–${s.hi} Hz grows ${s.riseDb} dB over the rest of the song in ${mmss(s.t0)}–${mmss(s.t1)} only → ${s.gainDb} dB there (${SEC_FADE} s crossfades)`)
    : tr(`${mmss(s.t0)}〜${mmss(s.t1)} に ${s.lo}–${s.hi} Hz が ${s.riseDb} dB 大きくなるが、削ると一般的な楽曲の下限（${s.minDb} dB、この区間 ${s.shareDb} dB）を下回るか変化が小さい → 削らない`, `${s.lo}–${s.hi} Hz grows ${s.riseDb} dB in ${mmss(s.t0)}–${mmss(s.t1)}, but a cut would go under the typical minimum (${s.minDb} dB; here ${s.shareDb} dB) or the change is small → kept`)).join(tr('／', ' / ')));

  // punch (kick-band transient) and tightness (stands in for kick-keyed bass ducking)
  if (dense) {
    p.punchDb = 1.5; p.tightDb = -0.5; p.lowGainDb = 0;
    why('punchDb', tr(`すでに密な音源（クレスト ${d.crestDb.toFixed(1)} dB）→ キックの強調は控えめ（低域を膨らませない）`, `Already dense source (crest ${d.crestDb.toFixed(1)} dB) → light kick emphasis (no bloated lows)`));
  } else if (sparseDrums || ballad) {
    p.punchDb = 1.5; p.tightDb = 0; p.lowGainDb = 0;
    why('punchDb', tr('ドラムがまばら／バラード → キックのアタックは控えめ、低域ダッキングなし', 'Sparse drums / ballad → light kick attack, no low ducking'));
  } else if (is808) {
    p.punchDb = 3; p.tightDb = -1.0; p.lowGainDb = 0.5;
    why('punchDb', tr('808 → キックの輪郭は出しつつ、808 の胴鳴りを削らない程度に', '808 → define the kick without thinning the 808 body'));
  } else {
    p.punchDb = 4; p.tightDb = -1.5; p.lowGainDb = 1.0;
    why('punchDb', tr('150 Hz 以下だけアタックを強調（スネア・シンバルは硬くしない）＋余韻を少し締めてキックを前に', 'Attack boosted below 150 Hz only (snare and cymbals stay soft) + slightly tighter tails to bring the kick forward'));
  }

  // highs: solve the broad 4.3 kHz shelf so the loud parts' >5 kHz share lands on the typical-master
  // median (6 reference tracks, 2026-09-28: -16.9 dB; their 9-10 kHz follows at ~12.5 dB below). Predicted
  // from the loud-frame spectrum; HF_OFFSET is what the loud-only bells / colour / limiter add
  // on top (fitted on renders). Ballads keep their approved darker balance (白夜); dark non-ballads are brought up to the target.
  p.highHz = 4300;
  p.airDb = 2.0; // 16 kHz shelf: puts back the top octave the broad shelf takes
  const hf = d.hfLoud;
  if (ballad || !hf || !d.loudSpec) {
    p.highShelfDb = veryDark ? -3.0 : -4.5;
    why('highShelfDb', ballad ? tr('バラード → 4.3 kHz 以上は控えめに（空気感は残す）', 'Ballad → gentle cut above 4.3 kHz (air kept)') : veryDark ? tr('暗めの音源 → 4.3 kHz 以上を -3 dB だけ（空気感は残す）', 'Dark source → only -3 dB above 4.3 kHz (air kept)') : tr('4.3 kHz 以上をなだらかに -4.5 dB', 'Gentle -4.5 dB above 4.3 kHz'));
  } else {
    const at = (g) => hf.above5kDb + hfShift(d.loudSpec, p.highHz, g, p.airDb) + HF_OFFSET;
    // brighten at most +4 dB (more would lift MP3 artefacts); very dark songs stay dark: +1 dB at most
    // (鳴動 A/B 2026-09-28: +4 dB lifted 12-16 kHz 2 dB over the source and bit)
    let lo = -8, hi = veryDark ? 1 : 4;
    for (let i = 0; i < 30; i++) { const m = (lo + hi) / 2; if (at(m) > HF_TARGET) hi = m; else lo = m; }
    p.highShelfDb = +((lo + hi) / 2).toFixed(1);
    why('highShelfDb', tr(`大きい場面の 5 kHz 以上の比率 ${hf.above5kDb.toFixed(1)} dB（9〜10 kHz ${hf.band9kDb.toFixed(1)} dB）→ 一般的な楽曲の中央値 ${HF_TARGET} dB に合わせて 4.3 kHz 以上を ${p.highShelfDb > 0 ? '+' : ''}${p.highShelfDb} dB`, `Share above 5 kHz in loud parts ${hf.above5kDb.toFixed(1)} dB (9–10 kHz ${hf.band9kDb.toFixed(1)} dB) → ${p.highShelfDb > 0 ? '+' : ''}${p.highShelfDb} dB above 4.3 kHz to match the typical median of ${HF_TARGET} dB`));
  }
  if (p.highShelfDb > -2) p.airDb = 1.0;
  // a little more air on non-dark, non-ballad songs: cymbal moments read ~2 dB darker than typical
  // masters after the hat/crash control; 16 kHz stays clear of the 10 kHz band that tires the ear
  if (!ballad && !veryDark) p.airDb += AIR_LIFT;
  why('airDb', tr(`16 kHz 以上を +${p.airDb} dB（広いシェルフで落ちすぎる最上域を戻して艶を残す）`, `+${p.airDb} dB above 16 kHz (restores the top octave the broad shelf takes, keeps the sheen)`));
  // +1 dB shelf below 90 Hz only when the lows are clearly thin (both 20-60 and 60-125 Hz under the median - margin)
  const thin = ex && ex.bands.slice(0, 2).every((b) => overDb(b) < -BROAD_MARGIN);
  p.bassDb = is808 || dense || !thin ? 0 : 1.0;
  why('bassDb', is808 ? tr('808 の低域はそのまま', '808 low end left as is') : dense ? tr('すでに密な音源 → 低域シェルフはそのまま', 'Already dense source → low shelf left as is')
    : thin ? tr(`低域が一般的な楽曲より明らかに少ない（20–60 Hz ${overDb(ex.bands[0]).toFixed(1)} dB、60–125 Hz ${overDb(ex.bands[1]).toFixed(1)} dB）→ 90 Hz 以下をシェルフで +1 dB`, `Lows clearly under typical masters (20–60 Hz ${overDb(ex.bands[0]).toFixed(1)} dB, 60–125 Hz ${overDb(ex.bands[1]).toFixed(1)} dB) → +1 dB shelf below 90 Hz`)
    : tr('低域は一般的な楽曲の範囲内 → 低域シェルフなし', 'Lows within the typical range → no low shelf'));

  // dynamic bells (loud-moment only)
  const dyn = [];
  if (!ballad) {
    // Cymbals: one DynBand class, two settings. A single bell for both (9 kHz Q0.6, cuts added)
    // missed YK's hats at ~10 kHz (+0.5 dB stab), so crash and hat keep their own bands:
    // - crash (here): the band's loudest 15% are mostly crash / ride wash, which rings for 1-2 s, so
    //   3 dB (1.5 for bright sources) at 8 kHz with a 200 ms release holds through the ring (YK/E1 A/B 2026-09-29
    //   chose 4; eased to 3 with AIR_LIFT in .11, A/B 2026-09-29: .10 read darker than typical masters);
    // - hat (added by tameAir, after the master measurement): each hit that jumps 1 dB over the
    //   10 kHz band's average gets up to 6 dB for ~40 ms, quiet hats included.
    // depth set by tameAir from the master's crash peaks (CRASH_CAP); starts off so the measurement sees the song as is
    dyn.push({ id: 'high', label: tr('シンバル抑え (8k)', 'Cymbal control (8k)'), hz: 8000, q: 0.5, depth: 0, ratio: 1.5, att: 5, rel: 200, on: false });
  } else why('high', tr('バラード → シンバル・ハイハット抑えなし', 'Ballad → no cymbal / hi-hat control'));
  // fixed narrow peaks 2-5 kHz (Suno's ~2.1/2.2/2.35/2.5 and 3.5-3.7 kHz): cut the excess over
  // +2.5 dB, narrow and on loud moments only. A 2x-excess rule (max 6) matched the loud-frame LTAS
  // of typical masters better but lost vocal gloss (E1 A/B 2026-09-29), so back to 1x (max 4).
  const soft = ballad; // dark non-ballads get full cuts (鳴動 A/B 2026-09-28: silkier, less bite)
  // Peaks within 1/12 octave are one resonance: keep the strongest only, or two Q8 bells stack
  // (N2 2789 + 2810 Hz = up to 12 dB at 2.8 kHz; 2026-09-28).
  // A peak on one of the song's scale pitches (±NOTE_CENTS) is a note, not a resonance: kept
  // (クリームソーダ: 2.1 kHz = C7 in E♭; 2026-11-29 every 250 Hz-2.3 kHz peak there was a song note).
  const NAMES = ['C', 'C#', 'D', 'E♭', 'E', 'F', 'F#', 'G', 'A♭', 'A', 'B♭', 'B'];
  const noteOf = (hz) => { const m = 69 + 12 * Math.log2(hz / 440), r = Math.round(m); return { pc: ((r % 12) + 12) % 12, oct: Math.floor(r / 12) - 1, cents: (m - r) * 100 }; };
  const songNote = (r) => { if (!ex) return null; const n = noteOf(r.hzExact || r.hz); return ex.scale.includes(n.pc) && Math.abs(n.cents) <= NOTE_CENTS ? n : null; };
  const kept = [];
  const peaks = [];
  for (const r of (d.fixedPeaks || []).filter((r) => r.promDb >= 4 && r.persist >= 0.15).sort((a, b) => b.promDb - a.promDb)) {
    const n = songNote(r);
    if (n) { kept.push(`${r.hz} Hz = ${NAMES[n.pc]}${n.oct}`); continue; }
    if (!peaks.some((k) => Math.abs(Math.log2(r.hz / k.hz)) < 1 / 12)) peaks.push(r);
  }
  if (kept.length) why('resNote', tr(`${kept.join(' / ')} は曲のスケール（${ex.scale.map((c) => NAMES[c]).join(' ')}）の音程上 → 共振ではなく曲の音として残す`, `${kept.join(' / ')} sit on the song's scale (${ex.scale.map((c) => NAMES[c]).join(' ')}) → kept as the song's notes, not resonances`));
  peaks.sort((a, b) => a.hz - b.hz);
  peaks.forEach((r, i) => {
    const depth = +(soft ? clamp(0.5 * (r.promDb - 3), 0.5, 1.5) : clamp(r.promDb - 2.5, 1, 4)).toFixed(1);
    dyn.push({ id: `res${i}`, label: tr(`共振 ${r.hz} Hz`, `Resonance ${r.hz} Hz`), hz: r.hz, q: 8, depth, ratio: 3, att: 5, rel: 80, on: true });
  });
  if (peaks.length) {
    why('res', tr(`鳴り続ける共振 ${peaks.map((r) => `${r.hz} Hz（+${r.promDb} dB）`).join(' / ')} を狭く（Q8）、大きい瞬間だけ抑える（艶を残すため、はみ出し分だけ）`, `Persistent resonances ${peaks.map((r) => `${r.hz} Hz (+${r.promDb} dB)`).join(' / ')} narrowly cut (Q8) at loud moments only (by the excess only, to keep the gloss)`)
      + (soft ? tr('。ピアノなど曲自身の音の可能性もあるので浅め。耳で確認を', '. Kept shallow since it may be the song\'s own notes (e.g. piano). Check by ear') : ''));
  }
  if (growthHigh >= 6 && !ballad) {
    d.harshBins.forEach((b, i) => {
      dyn.push({ id: `harsh${i}`, label: tr(`刺さり ${b.hz} Hz`, `Harshness ${b.hz} Hz`), hz: b.hz, q: 3, depth: 2.0, ratio: 4, att: 3, rel: 100, on: true });
    });
    if (d.harshBins.length) why('harsh', tr(`サビなど大きい場面で高域が ${growthHigh.toFixed(1)} dB 伸びる → ${d.harshBins.map((b) => b.hz + ' Hz').join(' / ')} を大きい瞬間だけ狭くカット（シェルフで削ると遠くなるので使わない）`, `Highs grow ${growthHigh.toFixed(1)} dB in loud parts such as the chorus → narrow cuts at ${d.harshBins.map((b) => b.hz + ' Hz').join(' / ')} at loud moments only (no shelf, which would sound distant)`));
  }
  // Suno fizz: metallic hash centred around 9-10 kHz (cymbals / vocal air). Narrow and loud-only,
  // so the top keeps its sheen the rest of the time; deepened by the master measurement (tameAir).
  // depth set by tameAir from the master's 9-10 kHz share / spikes (was a fixed 1 dB, 2 dB on bright sources)
  if (!ballad) dyn.push({ id: 'fizz', label: tr('シャリシャリ抑え (9.5k)', 'Fizz control (9.5k)'), hz: 9500, q: 2, depth: 0, ratio: 3, att: 2, rel: 80, on: false });
  else why('fizz', tr('バラード → シャリシャリ処理なし', 'Ballad → no fizz control'));
  const sibDepth = ballad || brightSource ? 0 : 1.5;
  dyn.push({ id: 'deess', label: tr('歯擦音', 'Sibilance'), hz: 7000, q: 2, depth: sibDepth, ratio: 3, att: 1, rel: 50, on: sibDepth > 0 });
  why('deess', sibDepth ? tr('歯擦音（6〜8 kHz）を速いアタックで軽く抑える', 'Light, fast-attack control of sibilance (6–8 kHz)') : tr('明るい／暗い音源なので歯擦音処理はオフ（艶を守る）', 'Bright/dark source, so sibilance control is off (keeps the sheen)'));
  // broad excess bells first (the slowest, lowest bands), then the rest
  p.dyn = [...broadBells, ...dyn];

  // vocals / image
  p.presenceDb = ballad ? 0 : 0.5;
  why('presenceDb', ballad ? tr('ボーカルが前に出ている想定 → 中央の持ち上げなし', 'Vocals assumed to be forward already → no centre lift') : tr('中央（ボーカル）の 3 kHz を +0.5、サイドを少し下げて歌を前に', '+0.5 dB at 3 kHz in the centre (vocal), sides slightly lower to bring the vocal forward'));
  p.monoHz = 120; p.width = 5;
  why('width', tr(`120 Hz 以下をモノラルにまとめ、ステレオ幅 +5%${d.lowSideDb > -10 ? `（低域にステレオ成分が多い: ${d.lowSideDb.toFixed(1)} dB）` : ''}`, `Mono below 120 Hz, stereo width +5%${d.lowSideDb > -10 ? ` (lots of stereo in the lows: ${d.lowSideDb.toFixed(1)} dB)` : ''}`));

  // glue / colour / space
  // Glue is set like a mastering engineer sets a bus compressor: by the amount on the loud parts
  // (Session.calibrate solves the threshold per song), at 2:1 so it moves with the music instead of
  // sitting at a constant 1-1.5 dB like the old fixed -20 dB / 1.25:1 did on flat Suno mixes.
  // Songs whose sections differ get more (it evens them out); dense sources and ballads get less.
  p.glueRatio = dense ? 1.5 : 2; p.glueAttack = 30;
  p.glueDepth = dense || ballad ? 1.0 : spread >= 4 ? 2.0 : 1.5;
  p.glueRelPeak = +(beat / 4).toFixed(1); p.glueRelRms = +(beat / 2).toFixed(1);
  why('glue', tr(`グルーは大きい所で ${p.glueDepth} dB 抑える量に合わせる（${p.glueRatio}:1、${dense ? 'すでに密な音源なので浅く' : ballad ? 'バラードなので抑揚を残して浅く' : spread >= 4 ? `セクション差 ${spread.toFixed(1)} dB をならすため多め` : '標準'}）。リリースは ${bpm.toFixed(1)} BPM に同期（${p.glueRelPeak} / ${p.glueRelRms} ms）`,
    `Glue set to ${p.glueDepth} dB on the loud parts (${p.glueRatio}:1, ${dense ? 'light: already dense' : ballad ? 'light: keeps the ballad\'s dynamics' : spread >= 4 ? `more: evens out a ${spread.toFixed(1)} dB section spread` : 'standard'}), releases synced to ${bpm.toFixed(1)} BPM (${p.glueRelPeak} / ${p.glueRelRms} ms)`));
  p.colorDrive = dense ? 1.0 : 2.5;
  why('colorDrive', dense ? tr('すでに密な音源 → テープ倍音はごく軽く（1.0、にじみ防止）', 'Already dense source → very light tape harmonics (1.0, to avoid smearing)') : tr('テープ系の倍音を軽く（ドライブ 2.5、音量は自動で合わせる）', 'Light tape-style harmonics (drive 2.5, level auto-matched)'));
  p.spaceMix = dense ? 1.0 : 3.5; p.spacePredelay = +(beat / 4).toFixed(1); p.spaceDecay = ballad ? 1.8 : 1.2;
  why('spaceMix', tr(`ごく薄い空間 ${p.spaceMix}%（プリディレイ 16 分音符 = ${p.spacePredelay} ms）`, `Very light space ${p.spaceMix}% (pre-delay one 16th = ${p.spacePredelay} ms)`));

  // abrupt (cut-off) ending: a short room tail after the cut on export only; the song body is untouched
  p.endTail = d.endAbrupt ? 1.5 : 0;
  if (d.endAbrupt) why('endTail', tr('曲の最後がブツッと切れている → 書き出し時に最後の 0.45 秒だけから作った短い残響（500 Hz 以上、1.5 秒）を切れ目のあとに足す（曲本体は変えない）',
    'The song ends with a hard cut → on export, a short room tail (above 500 Hz, 1.5 s) made from the last 0.45 s only is added after the cut (the song itself is unchanged)'));

  const decisions = { bpm: +bpm.toFixed(1), is808, dense, movingBass, subBass, brightSource, veryDark, ballad, sparseDrums,
    highGrowthDb: +growthHigh.toFixed(1), sectionSpreadDb: +spread.toFixed(1), endAbrupt: !!d.endAbrupt, srcKickCrestDb: d.kickCrestDb ?? null,
    srcHfDb: d.hfLoud ? +d.hfLoud.above5kDb.toFixed(1) : null,
    bandOverDb: ex ? Object.fromEntries(ex.bands.map((b) => [`${b.lo}-${b.hi}`, +overDb(b).toFixed(1)])) : null,
    scale: ex ? ex.scale.map((c) => NAMES[c]) : null, songNotesKept: kept, sectionRises: secItems };
  return { params: p, reasons, decisions };
}

const BROAD_MARGIN = 2, BROAD_CAP = 2, BROAD_MIN = 0.5; // cut only beyond median + 2 dB; ignore cuts under 0.5 dB
const NOTE_CENTS = 20;
const SEC_RISE = 2, SEC_MIN = 20, SEC_CAP = 3, SEC_FADE = 2;

// Section rises from analyze.excessProfile().sections (port of excess_cuts._sections): per low band, windows whose
// share is > SEC_RISE over the song's live median, in 2 of 3 neighbouring windows, for >= SEC_MIN s.
// gainDb = -(rise - SEC_RISE), capped at SEC_CAP and at the room above the majors' minimum share; null = kept.
export function sectionRises(sections, win = 5) {
  const out = [];
  for (const { lo, hi, minDb, share } of sections || []) {
    const live = share.filter((v) => v != null);
    if (live.length < 4) continue;
    const base = pct(live, 50), nw = share.length;
    const rise = share.map((v) => (v == null ? -99 : v - base));
    const over = rise.map((r) => (r > SEC_RISE ? 1 : 0));
    const flag = over.map((_, i) => (over[i - 1] || 0) + over[i] + (over[i + 1] || 0) >= 2);
    for (let i = 0; i < nw;) {
      if (!flag[i]) { i++; continue; }
      let k = i;
      while (k < nw && flag[k]) k++;
      const t0 = i * win, t1 = k * win;
      if (t1 - t0 >= SEC_MIN) {
        const rs = rise.slice(i, k).filter((r) => r > -99), sh = share.slice(i, k).filter((v) => v != null);
        const r = pct(rs, 50), s = pct(sh, 50);
        const depth = Math.min(r - SEC_RISE, SEC_CAP, Math.max(0, s - minDb));
        out.push({ lo, hi, t0, t1, minDb, baseDb: +base.toFixed(1), shareDb: +s.toFixed(1), riseDb: +r.toFixed(1), gainDb: depth >= BROAD_MIN ? -(+depth.toFixed(1)) : null });
      }
      i = k;
    }
  }
  return out;
}

// 9-10 kHz match (夜響 A/B 2026-09-28, user: "match typical masters" → C: fizz 1→3 dB, shelf -0.3→-2 dB).
// Measured on the loudness-locked master (Session.airExcess) with the reference-track metric:
// - share above the brightest reference track (-26.6 dB): fizz bell deepened by the excess, shelf only
//   0.3x (N2 2026-09-28: a 0.8x shelf left >5 kHz 2.8 dB under target and dulled 2.5-5 kHz);
// - spikes above the spikiest reference track (crest 11.1 dB; 夜響 11.8 at a normal share): fizz bell
//   to full depth, since the loud-only bell is what catches spikes.
// Ballads and very dark songs are left alone.
// 10.5-12.5 kHz surges on the loud parts of the master (Session.airExcess, analyze.topSurge).
// E1 A/B 2026-09-29: a loud-only -3 dB bell at 11.3 kHz was "楽" where a -3 treble step dulled the
// song. Songs that feel fine stay <= 4.2 dB (NS 2.4 .. SL 4.2); E1 4.8 needed 3 dB (-> 3.8), YK 5.7.
// Measured on the master, not the source (MC: 4.8 source, 3.9 master). Ballads read high only
// because they are sparse, so they are left alone; dark songs get it (full peak cuts).
export const TOP_CAP = 4.3;
export const AIR_CAP = -26.6;
export const SPIKE_CAP = 11.1;
// 9.5k fizz and 11.3k grit stay two bells: one bell between them (10-10.3 kHz) or at 11.3 kHz only
// left YK's hats +0.6 dB and E1's crashes +1 dB louder, and let the 11 kHz surge back.
// Cymbal / hi-hat peaks (2026-11-29, "cut only what sticks out", like the broad band cuts): measured on the master
// with the crash, fizz and hat bells off (Session.airExcess, analyze.hfPeaks) against the user's approved masters
// (33 masters: crash p95 -25.5 .. -15.6 dB, hat p90 -24 .. -7.6 dB; the caps sit at about their 90th percentile).
// Share-only measures were rejected: sparse / dark songs (指跡, 白夜) read 8 dB under typical shares yet their
// crashes stick out, and surge ratios read high on every sparse song. A small floor stays on Suno's fizz and crash.
export const CRASH_CAP = -19, HAT_CAP = -12;
const CRASH_MAX = 3, HAT_MAX = 6, HF_FLOOR = 0.5;
export function tameAir(auto, x) {
  const dec = auto.decisions || {};
  const e = Math.min(3, x.shareDb), k = x.spikeDb, tx = x.topDb || 0;
  const cx = x.crashDb ?? -99, hx = x.hatDb ?? -99;
  const share = e > 0.5, spike = k > 0.3, air = (share || spike) && !dec.ballad && !dec.veryDark;
  const top = tx > 0 && !dec.ballad;
  const out = { ...auto, decisions: { ...dec, airExcessDb: +e.toFixed(1), airSpikeDb: +k.toFixed(1), topSurgeDb: +(TOP_CAP + tx).toFixed(1),
    crashPeakDb: +(CRASH_CAP + cx).toFixed(1), hatPeakDb: +(HAT_CAP + hx).toFixed(1) } };
  if (dec.ballad) return out;
  const p = structuredClone(auto.params), reasons = [...auto.reasons];
  const fz = p.dyn.find((y) => y.id === 'fizz');
  if (fz) {
    fz.depth = +Math.max(HF_FLOOR, air ? Math.min(3, spike ? 3 : e) : 0).toFixed(1); fz.on = true;
    if (air && share) p.highShelfDb = +Math.max(-8, p.highShelfDb - 0.3 * e).toFixed(1);
    const why = [share && tr(`9〜10 kHz の量が一般的な楽曲の上限より ${e.toFixed(1)} dB 多い`, `9–10 kHz level ${e.toFixed(1)} dB above the upper end of typical masters`),
      spike && tr(`9〜10 kHz の瞬間的な突き出しが一般的な楽曲の上限より ${k.toFixed(1)} dB 強い`, `9–10 kHz spikes ${k.toFixed(1)} dB above the upper end of typical masters`)].filter(Boolean).join(tr('／', ' / '));
    reasons.push({ key: 'fizz', text: air
      ? why + tr(` → シャリシャリ抑えを ${fz.depth} dB${share ? `、4.3 kHz 以上を ${p.highShelfDb} dB` : ''} に（大きい瞬間だけ）`, ` → fizz control ${fz.depth} dB${share ? `, ${p.highShelfDb} dB above 4.3 kHz` : ''} (loud moments only)`)
      : tr(`9〜10 kHz の量も突き出しも一般的な楽曲の範囲内 → シャリシャリ抑えは最小の ${fz.depth} dB だけ（大きい瞬間だけ）`, `9–10 kHz level and spikes within the typical range → fizz control only ${fz.depth} dB (loud moments only)`) });
  }
  const hi = p.dyn.find((y) => y.id === 'high');
  if (hi) {
    hi.depth = +Math.min(CRASH_MAX, Math.max(HF_FLOOR, cx)).toFixed(1); hi.on = true;
    const pk = (CRASH_CAP + cx).toFixed(1);
    reasons.push({ key: 'high', text: cx > 0
      ? tr(`大きい所のシンバルのピーク（6〜11 kHz、${pk} dB）が承認済みマスターの目安（${CRASH_CAP} dB）を ${cx.toFixed(1)} dB 超える → 鳴っている間だけ 8 kHz 付近を ${hi.depth} dB 抑える`,
        `Cymbal peaks on the loud parts (6–11 kHz, ${pk} dB) ${cx.toFixed(1)} dB over the approved masters' range (${CRASH_CAP} dB) → ${hi.depth} dB around 8 kHz while they ring`)
      : tr(`シンバルのピーク（${pk} dB）は承認済みマスターの範囲内（目安 ${CRASH_CAP} dB）→ シンバル抑えは最小の ${hi.depth} dB だけ`,
        `Cymbal peaks (${pk} dB) within the approved masters' range (${CRASH_CAP} dB) → cymbal control only ${hi.depth} dB`) });
  }
  if (top) {
    const depth = +Math.min(4, Math.max(1.5, 6 * tx)).toFixed(1), surge = (TOP_CAP + tx).toFixed(1);
    p.dyn.push({ id: 'top', label: tr('高域のざらつき抑え (11k)', 'Top-end grit control (11k)'), hz: 11300, q: 1.5, depth, ratio: 3, att: 2, rel: 80, on: true });
    reasons.push({ key: 'top', text: tr(`大きい所で 10.5〜12.5 kHz が波打つように突き出る（${surge} dB、目安 ${TOP_CAP} dB 以下）→ 11 kHz 付近を大きい瞬間だけ ${depth} dB 抑える（高域全体は削らないのでこもらない）`,
      `10.5–12.5 kHz surges on the loud parts (${surge} dB, typical ≤ ${TOP_CAP} dB) → ${depth} dB around 11 kHz at loud moments only (the rest of the top is kept, so it doesn't dull)`) });
  }
  // hi-hat band last: after the 11k bell it catches what is left; per-hit cap = how far the hats stick out
  const hpk = (HAT_CAP + hx).toFixed(1);
  if (hx > 0) {
    const cap = +Math.min(HAT_MAX, Math.max(1, hx)).toFixed(1);
    p.dyn.push({ id: 'hat', label: tr('ハイハット抑え (10k)', 'Hi-hat control (10k)'), hz: 10000, q: 0.8, depth: 0, ratio: 1.5, att: 5, rel: 200,
      fast: 6, sens: 1, fratio: 4, frel: 40, cap, on: true });
    reasons.push({ key: 'hat', text: tr(`ハイハットの一打（7.5〜13 kHz、${hpk} dB）が承認済みマスターの目安（${HAT_CAP} dB）を ${hx.toFixed(1)} dB 超える → 一打ごとに 10 kHz 付近を最大 ${cap} dB・約 40 ms 抑える`,
      `Hi-hat hits (7.5–13 kHz, ${hpk} dB) ${hx.toFixed(1)} dB over the approved masters' range (${HAT_CAP} dB) → up to ${cap} dB for about 40 ms per hit around 10 kHz`) });
  } else reasons.push({ key: 'hat', text: tr(`ハイハットの一打（${hpk} dB）は承認済みマスターの範囲内（目安 ${HAT_CAP} dB）→ ハイハット抑えなし`, `Hi-hat hits (${hpk} dB) within the approved masters' range (${HAT_CAP} dB) → no hi-hat control`) });
  return { ...out, params: p, reasons };
}

// Over-cut highs (2026-09-29, user: raising the broad shelf after the resonance cuts brings the outline back
// without harshness): the shelf is solved on the source, but the resonance / fizz / crash / hat / 11k bells
// then take 0-2.3 dB more off the loud parts (E1 -19.2, YK -19.1 vs -16.9). Measured on the finished master
// (m = Session.masterHf) and the shelf raised by what is missing, at most HF_LIFT_MAX. Only raises; ballads
// and dark songs keep theirs.
// The top octave carries Suno's codec swirl (シュワシュワ): E1 .12 put >12 kHz 2.4 dB over the source and the
// user heard it. So after a lift a 12 kHz shelf (top12Db) takes >12 kHz back to the source (srcTopDb); the 16 kHz air
// shelf alone only fixed 16-20 kHz (12-16 kHz stayed +1.8 dB).
export const HF_LIFT_MAX = 2.5;
export function liftHigh(auto, m, spec, srcTopDb) {
  const dec = auto.decisions || {};
  // ballads and dark songs keep their darker balance, but never end up DARK_MAX dB darker than the source
  // (Dreading Haziness / 微茫 E / 閉じた栞: the user asked for the top back each time): lift to DARK_AIM under the source
  const keepDark = dec.ballad || dec.veryDark, src = dec.srcHfDb;
  const darkGap = src != null ? src - m.above5kDb : 0;
  const dark = keepDark && darkGap >= DARK_MAX;
  const miss = dark ? darkGap - DARK_AIM : HF_TARGET - m.above5kDb;
  const out = { ...auto, decisions: { ...dec, masterHfDb: +m.above5kDb.toFixed(1) } };
  if (miss < 0.3 || (keepDark && !dark) || !spec) return out;
  const p = structuredClone(auto.params), g0 = p.highShelfDb, a0 = p.airDb;
  const d0 = hfShift(spec, p.highHz, g0, a0);
  let lo = g0, hi = Math.min(4, g0 + HF_LIFT_MAX);
  for (let i = 0; i < 30; i++) { const x = (lo + hi) / 2; if (hfShift(spec, p.highHz, x, a0) - d0 > miss) hi = x; else lo = x; }
  p.highShelfDb = +((lo + hi) / 2).toFixed(1);
  if (p.highShelfDb - g0 < 0.2) return out;
  const t0 = hfShift(spec, p.highHz, g0, a0, 12000);
  const top = (t) => m.above12kDb + hfShift(spec, p.highHz, p.highShelfDb, a0, 12000, t) - t0;
  // aim 0.5 dB under the source: the static prediction misses the master by ~0.4 dB (E1: >12k -25.6 vs -25.95)
  const aim = srcTopDb - 0.5;
  if (srcTopDb != null && m.above12kDb != null && top(0) > aim) {
    let lo2 = TOP_MIN, hi2 = 0;
    for (let i = 0; i < 30; i++) { const x = (lo2 + hi2) / 2; if (top(x) > aim) hi2 = x; else lo2 = x; }
    p.top12Db = +lo2.toFixed(1);
  }
  const airTxt = p.top12Db < 0 ? tr(`。12 kHz 以上が元の音源を超えないよう 12 kHz 以上を ${p.top12Db} dB（音源のシュワシュワを持ち上げない）`, `; ${p.top12Db} dB above 12 kHz so the top octave stays at the source (doesn't lift the codec swirl)`) : '';
  const reasons = [...auto.reasons, { key: 'hfLift', text: (dark ? tr(`大きい場面の 5 kHz 以上が元の音源より ${darkGap.toFixed(1)} dB 暗い（${m.above5kDb.toFixed(1)} dB、音源 ${src} dB）→ 暗めの曲でも暗くしすぎないよう 4.3 kHz 以上を ${g0} → ${p.highShelfDb} dB`,
    `The loud parts' >5 kHz share is ${darkGap.toFixed(1)} dB darker than the source (${m.above5kDb.toFixed(1)} vs ${src} dB) → shelf above 4.3 kHz ${g0} → ${p.highShelfDb} dB so a dark song doesn't end up duller than its source`) : tr(`共振・シンバル抑えのあと大きい場面の 5 kHz 以上が ${m.above5kDb.toFixed(1)} dB（目標 ${HF_TARGET} dB）→ 削りすぎた分を戻して 4.3 kHz 以上を ${g0} → ${p.highShelfDb} dB（音の輪郭）`,
    `After the resonance / cymbal control the loud parts' >5 kHz share is ${m.above5kDb.toFixed(1)} dB (target ${HF_TARGET} dB) → shelf above 4.3 kHz ${g0} → ${p.highShelfDb} dB to restore the outline`)) + airTxt }];
  return { ...out, params: p, reasons };
}
const TOP_MIN = -4;
const DARK_MAX = 3, DARK_AIM = 1.5;

// Kick guard (鳴動 E 「キックが痛い」, クリームソーダ E 「バスドラ少しパンチ強い」): the kick band's peak/RMS on the
// finished master must not exceed the source's (approved masters sat at or under it: 7.1 -> 6.7). x = Session.kickExcess
// (dB over the source). The punch attack comes down by twice the excess (it adds roughly half its dB to the crest).
export const KICK_TOL = 0.2;
export function tameKick(auto, x) {
  const dec = auto.decisions || {};
  const out = { ...auto, decisions: { ...dec, kickExcessDb: x } };
  if (!(x > KICK_TOL) || !(auto.params.punchDb > 0)) return out;
  const p = structuredClone(auto.params), p0 = p.punchDb;
  p.punchDb = +Math.max(0, p0 - 2 * x).toFixed(1);
  if (x > 1 && p.tightDb < 0) p.tightDb = +Math.min(0, p.tightDb + 0.5).toFixed(1);
  return { ...out, params: p, reasons: [...auto.reasons, { key: 'kickGuard', text: tr(`キックの「頭」が元の音源より ${x.toFixed(1)} dB 強くなった → 痛くならないようアタック強調を ${p0} → ${p.punchDb} dB`,
    `The kick hits ${x.toFixed(1)} dB harder than in the source → attack boost ${p0} → ${p.punchDb} dB so it doesn't hurt`) }] };
}

const HF_TARGET = -16.9;
const AIR_LIFT = 0.75;
const HF_OFFSET = -1.25; // renders land ~1.25 dB darker than the static prediction (fit on 5 v2 renders)

// Change (dB) in the >cut (default 5 kHz) share of a loud-frame spectrum when the high shelf (Q 0.45) is set
// to g dB and the 16 kHz air shelf to air dB.
function hfShift(spec, hz, g, air, cut = 5000, top = 0) {
  const fs = 44100, sh = [design('highshelf', fs, hz, 0.45, g), design('highshelf', fs, 16000, 0.7071, air), design('highshelf', fs, 12000, 0.7071, top)];
  const share = (fl) => {
    let hi = 0, all = 0;
    spec.hz.forEach((f, i) => {
      let e = 10 ** (spec.db[i] / 10);
      if (fl) for (const c of sh) e *= mag2(c, f, fs);
      all += e; if (f >= cut) hi += e;
    });
    return 10 * Math.log10(hi / all);
  };
  return share(true) - share(false);
}
function mag2(c, f, fs) {
  const w = 2 * Math.PI * f / fs, cs = Math.cos(w), sn = Math.sin(w), c2 = Math.cos(2 * w), s2 = Math.sin(2 * w);
  const nr = c.b0 + c.b1 * cs + c.b2 * c2, ni = -(c.b1 * sn + c.b2 * s2);
  const dr = 1 + c.a1 * cs + c.a2 * c2, di = -(c.a1 * sn + c.a2 * s2);
  return (nr * nr + ni * ni) / (dr * dr + di * di);
}

function pct(a, p) {
  const s = [...a].sort((x, y) => x - y);
  return s[Math.min(s.length - 1, Math.max(0, Math.round(p / 100 * (s.length - 1))))];
}

// ---------------------------------------------------------------- preferences
// The user's typical deviation from the auto settings, learned per slider.
export const PREF_KEYS = ['bassDb', 'lowDb', 'mudDb', 'lowMidDb', 'outlineDb', 'pointDb', 'highShelfDb', 'airDb', 'punchDb', 'tightDb', 'lowGainDb', 'presenceDb',
  'glueDepth', 'colorDrive', 'spaceMix', 'width', 'monoHz', 'targetLufs'];

export function applyPrefs(params, prefs) {
  if (!prefs) return params;
  const p = structuredClone(params);
  for (const k of PREF_KEYS) if (prefs[k] && prefs[k].n > 0) {
    const v = +(p[k] + prefs[k].offset).toFixed(2);
    // offsets learned against the old preset moves (mud -1 always, bass shelf +1) only take back a move that is
    // still there: a learned "less mud cut" never boosts 280 Hz, a learned "less low shelf" never cuts it (2026-11-29)
    p[k] = k === 'mudDb' && prefs[k].offset > 0 ? Math.min(v, Math.max(p[k], 0)) : k === 'bassDb' && prefs[k].offset < 0 ? Math.max(v, Math.min(p[k], 0)) : v;
  }
  const legacy = { high: 'dyn:dyn8k', fizz: 'dyn:shimmer' }; // ids before engine .10
  for (const d of p.dyn) {
    const id = d.id.replace(/\d+$/, ''), o = prefs['dyn:' + id] || prefs[legacy[id]];
    if (o && o.n > 0) d.depth = Math.max(0, +(d.depth + o.offset).toFixed(2));
  }
  return p;
}

export function learnPrefs(prefs = {}, auto, final, rate = 0.35) {
  const out = { ...prefs };
  const upd = (key, delta) => {
    const o = out[key] || { offset: 0, n: 0 };
    out[key] = { offset: +(o.n === 0 ? delta : o.offset * (1 - rate) + delta * rate).toFixed(3), n: o.n + 1 };
  };
  for (const k of PREF_KEYS) upd(k, final[k] - auto[k]);
  const groups = {};
  for (const d of final.dyn) {
    const a = auto.dyn.find((x) => x.id === d.id);
    if (!a) continue;
    const g = 'dyn:' + d.id.replace(/\d+$/, '');
    (groups[g] ||= []).push((d.on ? d.depth : 0) - a.depth);
  }
  for (const [g, v] of Object.entries(groups)) upd(g, v.reduce((s, x) => s + x, 0) / v.length);
  return out;
}
