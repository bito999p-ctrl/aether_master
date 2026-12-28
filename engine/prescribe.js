// Copyright (c) 2026 Sonografica. All rights reserved.
// Diagnosis -> slider settings ("処方箋"). 2-mix port of chain_j.auto_prescription:
// same rules and lessons, with stem-specific moves replaced by mix-level ones.
import { DEFAULTS, boostAt, magDb, MAX_NOTCH, CLAR_LO_HZ, CLAR_HI_HZ } from './chain.js';
import { design } from './filters.js';
import { tr } from './i18n.js';

const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const REF_LUFS = -14; // the chain works on audio trimmed to this level

const TUNE_CENTS = 15, NOTE_CAP = 9, NOTE_MAX = 3;
const BAND_DEF = { high: 8000, fizz: 9500, deess: 7000, top: 11300, hat: 10000 };
const kHz = (hz) => `${+(hz / 1000).toFixed(1)}k`;

export function prescribe(d) {
  const bh = { ...BAND_DEF, ...(d.bandHz || {}) };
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
  // 2026-12-07 (プリン, user 「迫力とか厚さは犠牲になってない？」→「聴いてOKなら入れて」): the 32 Hz HPF took 0.8 dB off a
  // 20-60 Hz band already 3.4 dB under the majors' median. Sub under the median -> 25 Hz, like an 808.
  const ex0 = d.excess || null, sub0 = ex0 ? ex0.bands[0].shareDb - ex0.bands[0].medianDb : 0, subUnder = !!ex0 && sub0 < 0;
  p.hpfHz = is808 || subUnder ? 25 : 32;
  why('hpfHz', is808 ? tr(`ベースの最低音が低い（p10 ${bp.f0p10} Hz）→ HPF を 25 Hz まで下げて最低音を残す`, `Very low bass notes (p10 ${bp.f0p10} Hz) → HPF lowered to 25 Hz to keep them`)
    : subUnder ? tr(`20–60 Hz が一般的な楽曲の中央値より ${(-sub0).toFixed(1)} dB 少ない → HPF は 25 Hz（重低音を削らない）`, `20–60 Hz is ${(-sub0).toFixed(1)} dB under typical masters → HPF at 25 Hz (keep the sub)`)
    : tr('32 Hz 以下の不要な超低域をカット', 'Cut unneeded sub-bass below 32 Hz'));
  // Band shares vs the majors (analyze.excessProfile). Fixed preset moves (280 Hz -1 always, +1 shelf below 90 Hz)
  // are gone: only bands that stick out get cut, and the lows are lifted only where they are clearly thin
  // (AIDAW excess_cuts, 2026-11-29 「帯域で決め打ちで下げるんじゃなくて、出ているところを削る」).
  const ex = d.excess || null;
  const bandOf = (hz) => ex && ex.bands.find((b) => hz >= b.lo && hz < b.hi);
  const overDb = (b) => b.shareDb - b.medianDb; // > 0: above the majors' median
  p.lowHz = Math.round(d.lowPeakHz);
  const coreBand = bandOf(p.lowHz), coreOver = coreBand ? overDb(coreBand) : 0, coreHeavy = !!coreBand && coreOver >= -BROAD_MARGIN;
  // lift the core only where it is clearly thin (under median - margin), by the deficit, at most +1 dB
  const coreLift = coreBand ? +Math.min(1, -coreOver - BROAD_MARGIN).toFixed(1) : 0;
  p.lowDb = movingBass || sparseDrums || dense || coreHeavy || coreLift < 0.2 ? 0 : coreLift;
  why('lowDb', p.lowDb ? tr(`低域の芯（${p.lowHz} Hz 付近）が一般的な楽曲より ${(-coreOver).toFixed(1)} dB 少ない → +${p.lowDb} dB`, `The low-end core (around ${p.lowHz} Hz) is ${(-coreOver).toFixed(1)} dB under typical masters → +${p.lowDb} dB`)
    : !coreBand && !movingBass && !sparseDrums ? tr('低域の帯域バランスを測れなかった → 低域ベルなし', 'Low band balance could not be measured → no low bell') : (movingBass ? tr('ベースの音程が大きく動く → 固定ベルは音ごとのムラになるので入れない', 'Bass notes move a lot → no fixed bell (it would make notes uneven)')
    : coreHeavy ? tr(`低域の芯（${p.lowHz} Hz 付近）は一般的な楽曲の範囲内（中央値比 ${overDb(coreBand) >= 0 ? '+' : ''}${overDb(coreBand).toFixed(1)} dB）→ 持ち上げない`, `The low-end core (around ${p.lowHz} Hz) is within the typical range (vs median ${overDb(coreBand) >= 0 ? '+' : ''}${overDb(coreBand).toFixed(1)} dB) → no lift`)
    : tr('ドラムが少ない → 低域ベルなし', 'Few drums → no low bell')));
  p.mudHz = 280; p.mudDb = 0;
  // broad excess: loud-only bells on the bands above the reference p90 + 1 dB (35 songs, 9 genres; majors are a range, not a target),
  // by the excess, at most -2 dB. Above 4 kHz the shelf solve and the cymbal / fizz / 11k controls already
  // measure against typical masters, so only 20 Hz-4 kHz is handled here.
  const overTop = (b) => b.shareDb - (b.p90Db ?? b.medianDb + BROAD_MARGIN - BROAD_TOP_MARGIN); // > 0: above the p90
  const broad = ex ? ex.bands.filter((b) => b.hi <= 4000 && overTop(b) - BROAD_TOP_MARGIN >= BROAD_MIN) : [];
  const broadBells = broad.map((b) => {
    const hz = Math.round(Math.sqrt(b.lo * b.hi)), depth = +Math.min(BROAD_CAP, overTop(b) - BROAD_TOP_MARGIN).toFixed(1);
    return { id: `band${hz}`, label: tr(`出すぎ ${b.lo}–${b.hi} Hz`, `Excess ${b.lo}–${b.hi} Hz`), hz, q: b.lo < 60 ? 1.0 : 1.4, depth, ratio: 1.5, att: 10, rel: 150, on: true };
  });
  if (!ex) why('mudDb', tr('帯域バランスを測れなかった → 帯域カットなし', 'Band balance could not be measured → no band cuts'));
  else if (broadBells.length) why('band', tr(`基準の範囲（35 曲の上位 10 % +${BROAD_TOP_MARGIN} dB）を超えて出ている帯域だけ、大きい瞬間に超えた分を削る: ${broad.map((b, i) => `${b.lo}–${b.hi} Hz 上限比 +${overTop(b).toFixed(1)} dB → ${-broadBells[i].depth} dB`).join(' / ')}`,
    `Only bands above the reference range (top 10 % of 35 songs +${BROAD_TOP_MARGIN} dB) are cut, by the excess, at loud moments: ${broad.map((b, i) => `${b.lo}–${b.hi} Hz +${overTop(b).toFixed(1)} dB over the top → ${-broadBells[i].depth} dB`).join(' / ')}`));
  else why('band', tr('20 Hz〜4 kHz に一般的な楽曲の範囲を超えて出ている帯域はない → 帯域カットなし', 'Nothing in 20 Hz–4 kHz sticks out beyond the typical range → no band cuts'));
  // muffled (こもり, 2026-11-30 「こもってる…に反応できる？」): the low-mids (125-500 Hz) against the presence (1-4 kHz).
  // Over the reference range's top (p90 of the 35): the mud bell cuts the excess at the band that sticks out more,
  // minus what the broad bells already take there, at most MUD_CAP. In range: no mud cut.
  const mudRatio = ex ? lowMidOverPresence(ex.bands) : null;
  if (mudRatio != null) {
    const mudOver = mudRatio - MUD_RANGE[1];
    const lmBands = ex.bands.filter((b) => b.lo >= 125 && b.hi <= 500), worst = lmBands.reduce((a, b) => (overDb(b) > overDb(a) ? b : a));
    const taken = Math.max(0, ...broadBells.filter((x) => x.hz >= worst.lo && x.hz < worst.hi).map((x) => x.depth));
    const cut = mudOver >= 0.3 ? +Math.min(MUD_CAP, mudOver - taken).toFixed(1) : 0;
    if (cut >= 0.3) {
      p.mudHz = Math.round(Math.sqrt(worst.lo * worst.hi) / 5) * 5; p.mudDb = -cut;
      why('mudDb', tr(`低中域（125〜500 Hz）がプレゼンス（1〜4 kHz）より ${mudRatio.toFixed(1)} dB 多く、基準の範囲（${MUD_RANGE[0]}〜${MUD_RANGE[1]} dB）を ${mudOver.toFixed(1)} dB 超えている（こもり）→ 出ている ${worst.lo}–${worst.hi} Hz の ${p.mudHz} Hz を ${p.mudDb} dB${taken ? `（帯域カット ${taken} dB 分を差し引き）` : ''}`,
        `Low-mids (125–500 Hz) are ${mudRatio.toFixed(1)} dB over the presence (1–4 kHz), ${mudOver.toFixed(1)} dB above the reference range (${MUD_RANGE[0]} to ${MUD_RANGE[1]} dB; muffled) → ${p.mudDb} dB at ${p.mudHz} Hz in the band that sticks out (${worst.lo}–${worst.hi} Hz)${taken ? ` (less the ${taken} dB band cut)` : ''}`));
    } else why('mudDb', tr(`低中域（125〜500 Hz）とプレゼンス（1〜4 kHz）の差 ${mudRatio.toFixed(1)} dB は基準の範囲内（上限 ${MUD_RANGE[1]} dB）${mudOver >= 0.3 ? 'で、残りは帯域カットが受け持つ' : ''} → こもりカットなし`,
      `Low-mids (125–500 Hz) vs presence (1–4 kHz): ${mudRatio.toFixed(1)} dB, within the reference range (up to ${MUD_RANGE[1]} dB)${mudOver >= 0.3 ? ', the band cut covers the rest' : ''} → no mud cut`));
  }
  // clarity lift (2026-12-07): presence share toward the 35 majors (clarityLift); ballads keep their darkness
  if (!ballad) clarityLift(d.loudSpec, p, d.fs || 44100, why, d.clarShares);
  else why('clarity', tr('バラード → 輪郭（2〜8 kHz）の持ち上げなし', 'Ballad → no outline (2–8 kHz) lift'));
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
  // Only when the kick is softer than the reference range (kick-band peak/RMS under its p10), by the shortfall.
  // Measured on loudness-locked masters, punch adds only ~PUNCH_PER_UNIT dB of kick crest per dB, so a real
  // shortfall usually reaches the cap. The old tiers stay as caps: 808 (keeps the 808 body), dense,
  // sparse drums / ballads. In range: no punch, no tightening (tameKick still guards the master).
  const kc = d.kickCrestDb, kShort = kc == null ? 0 : KICK_RANGE[0] - kc;
  const pCap = is808 ? 3 : dense || sparseDrums || ballad ? 1.5 : 4;
  // Over the range top (キック強すぎ, 2026-11-30): nothing here. The limiter alone takes 0.5-1.5 dB off the kick crest,
  // so tameKick judges the finished master and softens the attack only if that is still over the range.
  const kOver = kc == null ? 0 : kc - KICK_RANGE[1];
  p.punchDb = kShort > 0 ? +clamp(Math.round(kShort / PUNCH_PER_UNIT * 2) / 2, 0.5, pCap).toFixed(1) : 0;
  p.tightDb = sparseDrums || ballad || p.punchDb < 0 ? 0 : +(-0.375 * p.punchDb).toFixed(2);
  p.lowGainDb = dense || sparseDrums || ballad || p.punchDb < 0 ? 0 : +(0.25 * p.punchDb).toFixed(2);
  // cymbal attacks (2026-12-01, 愚者愚者ハッピーエンド 0:54 「金物の音が尖ってる」; user chose 4 dB of the trials).
  // Keyed on jumps of the band above 5 kHz, so it works whatever the level caps say; ringing and tone stay.
  // Sized per song (2026-12-02, 「ちゃんと必要なものだけに絞ってる？」): by the share of time a 4 dB softener would take
  // more than 2 dB off. Under HF_HIT_LO % → off; HF_HIT_HI % and over (愚者 3.1 %) → the full HF_SOFT_DB.
  const hp = d.hfHitPct;
  p.hfSoftDb = hp == null ? HF_SOFT_DB : Math.round(clamp((hp - HF_HIT_LO) / (HF_HIT_HI - HF_HIT_LO), 0, 1) * HF_SOFT_DB * 2) / 2;
  const hpTxt = hp == null ? '' : hp.toFixed(1);
  why('hfSoftDb', hp == null
    ? tr(`5 kHz より上の音の立ち上がり（金物のアタック）だけを最大 ${HF_SOFT_DB} dB 丸める。鳴り続ける部分と音色はそのまま`,
      `Only the first few ms of each hit above 5 kHz (cymbal attacks) are rounded, up to ${HF_SOFT_DB} dB; sustained sound and tone are left alone`)
    : p.hfSoftDb === 0
      ? tr(`金物の鋭いアタックが少ない（曲の ${hpTxt} %）→ 金物のアタックは丸めない`, `Few sharp cymbal attacks (${hpTxt} % of the song) → cymbal attacks left alone`)
      : tr(`金物の鋭いアタックが曲の ${hpTxt} % → 5 kHz より上の立ち上がりだけを最大 ${p.hfSoftDb} dB 丸める（${HF_HIT_HI} % 以上で ${HF_SOFT_DB} dB）。鳴り続ける部分と音色はそのまま`,
        `Sharp cymbal attacks in ${hpTxt} % of the song → only hit onsets above 5 kHz rounded, up to ${p.hfSoftDb} dB (${HF_SOFT_DB} dB from ${HF_HIT_HI} %); sustained sound and tone left alone`));
  const capWhy = is808 ? tr('808 の胴鳴りを残すため上限 3', '808: capped at 3 to keep the 808 body') : dense ? tr('密な音源なので上限 1.5', 'dense source: capped at 1.5')
    : sparseDrums || ballad ? tr('ドラムがまばら／バラードなので上限 1.5、余韻は締めない', 'sparse drums / ballad: capped at 1.5, tails not tightened') : tr('上限 4', 'cap 4');
  why('punchDb', kc == null ? tr('キックの強さを測れなかった → パンチなし', 'Kick strength could not be measured → no punch')
    : kShort > 0 ? tr(`キック帯域（150 Hz 以下）のピーク/RMS ${kc.toFixed(2)} dB が基準の範囲（${KICK_RANGE[0]}〜${KICK_RANGE[1]} dB）より ${kShort.toFixed(2)} dB 弱い → 150 Hz 以下だけアタック +${p.punchDb} dB・余韻 ${p.tightDb} dB（${capWhy}）`,
      `Kick band (below 150 Hz) peak/RMS ${kc.toFixed(2)} dB is ${kShort.toFixed(2)} dB under the reference range (${KICK_RANGE[0]}–${KICK_RANGE[1]} dB) → attack +${p.punchDb} dB below 150 Hz only, tails ${p.tightDb} dB (${capWhy})`)
    : kOver >= 0.1 ? tr(`キック帯域（150 Hz 以下）のピーク/RMS ${kc.toFixed(2)} dB が基準の範囲（${KICK_RANGE[0]}〜${KICK_RANGE[1]} dB）より ${kOver.toFixed(2)} dB 強い（キック強め）→ パンチは足さない。仕上がりのマスターでまだ範囲の上限を超えていたら、150 Hz 以下のアタックを抑える`,
      `Kick band (below 150 Hz) peak/RMS ${kc.toFixed(2)} dB is ${kOver.toFixed(2)} dB over the reference range (${KICK_RANGE[0]}–${KICK_RANGE[1]} dB; kick too strong) → no punch; if the finished master is still over the range top, the attack below 150 Hz is softened`)
    : tr(`キック帯域（150 Hz 以下）のピーク/RMS ${kc.toFixed(2)} dB は基準の範囲（${KICK_RANGE[0]}〜${KICK_RANGE[1]} dB）内 → パンチ・締めなし`, `Kick band (below 150 Hz) peak/RMS ${kc.toFixed(2)} dB is within the reference range (${KICK_RANGE[0]}–${KICK_RANGE[1]} dB) → no punch or tightening`));

  // highs: no static shelf on the source. The finished master's loud-part >5 kHz / >12 kHz shares are checked
  // against the range of the user's approved masters (liftHigh): above it a loud-only broad bell ('bright') cuts
  // the excess, below it (or far darker than the source) the shelf / air shelf lift the deficit. In range: nothing.
  p.highShelfDb = 0; p.airDb = 0;
  // shelf corners follow the song (2026-11-30 「シェルフも固定に見える」): the high shelf starts at the lowest of the
  // 2-4k / 4-8k / 8-16k bands that is under the majors' median in an unbroken run from the top (lo x 1.25), so a lift
  // only reaches the bands that are short. Nothing short: 4300 Hz as before.
  p.highHz = ex ? highCorner(ex.bands.slice(6, 9).map(overDb)) : 4300;
  // +1 dB shelf below 90 Hz only when the lows are clearly thin (both 20-60 and 60-125 Hz under the median - margin)
  const thin = ex && ex.bands.slice(0, 2).every((b) => overDb(b) < -BROAD_MARGIN);
  // by the shortfall beyond the margin (the smaller of the two bands), 0.5 dB steps, at most BASS_CAP
  const lowShort = thin ? Math.min(-overDb(ex.bands[0]), -overDb(ex.bands[1])) - BROAD_MARGIN : 0;
  p.bassDb = is808 || !thin ? 0 : +clamp(Math.round(lowShort * 2) / 2, 0.5, BASS_CAP).toFixed(1);
  // low shelf corner: up to the highest low band carrying at least half of the largest shortfall (boost) / excess (tameLow)
  // (no boost: 90 Hz; tameLow picks its own corner for a cut)
  p.bassHz = ex && p.bassDb > 0 ? lowCorner(ex.bands.slice(0, 2).map((b) => -overDb(b))) : 90;
  why('bassDb', is808 ? tr('808 の低域はそのまま', '808 low end left as is')
    : thin ? tr(`低域が基準の範囲より少ない（20–60 Hz ${overDb(ex.bands[0]).toFixed(1)} dB、60–125 Hz ${overDb(ex.bands[1]).toFixed(1)} dB、範囲の下端から ${lowShort.toFixed(1)} dB 不足）→ ${p.bassHz} Hz 以下をシェルフで +${p.bassDb} dB`, `Lows under the reference range (20–60 Hz ${overDb(ex.bands[0]).toFixed(1)} dB, 60–125 Hz ${overDb(ex.bands[1]).toFixed(1)} dB, ${lowShort.toFixed(1)} dB short of its lower end) → +${p.bassDb} dB shelf below ${p.bassHz} Hz`)
    : tr('低域は一般的な楽曲の範囲内 → 低域シェルフなし', 'Lows within the typical range → no low shelf'));

  // dynamic bells (loud-moment only)
  const dyn = [];
  {
    // Cymbals: one DynBand class, two settings. A single bell for both (9 kHz Q0.6, cuts added)
    // missed YK's hats at ~10 kHz (+0.5 dB stab), so crash and hat keep their own bands:
    // - crash (here): the band's loudest 15% are mostly crash / ride wash, which rings for 1-2 s, so
    //   3 dB (1.5 for bright sources) at 8 kHz with a 200 ms release holds through the ring (YK/E1 A/B 2026-09-29
    //   chose 4; eased to 3 with AIR_LIFT in .11, A/B 2026-09-29: .10 read darker than typical masters);
    // - hat (added by tameAir, after the master measurement): each hit that jumps 1 dB over the
    //   10 kHz band's average gets up to its cap, let go over ~300 ms, quiet hats included.
    // depth set by tameAir from the master's crash peaks (CRASH_CAP); starts off so the measurement sees the song as is
  // Timing (2026-11-30, Awaken Revolution 「シュワシュワ」): att 5 / rel 200 made the bell follow each cymbal swell, so the
  // 8-12 kHz level wobbled 5 ms to 5 ms (sd vs the source on the loud 30 %: 0.70 dB, 0.48 with the bells off). Release
  // only is slowed (8k 400 ms, 9.5k 250 ms; attack kept): 0.66 there, no harshness cap worse on 10 songs. Slower attacks
  // (10 ms) gave 0.64 but let hi-hat hits up to -12.1 dB (cap -12); the 11k top bell stays 2 / 80 (slowed, its surge
  // went over TOP_CAP on 3 of 10 songs). The calibrated threshold keeps the depth.
  // Second pass (11-30.5, same song at 2:27, swish still heard on the master only): the hat stage's 40 ms release
  // dipped 10 kHz on every hit, and the 9.5k fizz bell's 2 ms attack grabbed each hit. Hat frel 40 -> 300 ms and fizz
  // att 2 -> 5 ms: 2:20-2:35 wobble 0.52 -> 0.25 dB, loud 30 % 0.66 -> 0.56; hat peaks stay under HAT_CAP on 10 songs
  // (worst loop_demo -12.3), crest / crash / top within +0.8 dB of before, none over a cap it was under.
  // Third pass (11-30.6, swish still heard at 2:40 in the app; the 11-30.5 test clip had kept the old calibration, so
  // its fizz cut was shallower than the engine's): with the threshold recalibrated, the 9.5k and 8k bells crossing it
  // on and off were the rest. Fizz att 200 / rel 3000 (moves per passage, not per hit), 8k rel 2000 (attack 5 kept:
  // a 100 ms attack let 11k surges to 4.5 on the melocore song). 2:30-2:50 wobble 0.40 -> 0.26 (bells off 0.14),
  // 2:20-2:35 0.36 -> 0.23; 10 songs: hat, crash, crest within +0.4 dB, top surge up to TOP_CAP 4.3 on 2 songs.
    dyn.push({ id: 'high', label: tr(`シンバル抑え (${kHz(bh.high)})`, `Cymbal control (${kHz(bh.high)})`), hz: bh.high, q: 0.5, depth: 0, ratio: 1.5, att: 5, rel: 2000, on: false });
  }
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
  // No key found: a peak within TUNE_CENTS of the peaks' common tuning is still a note (synced with the local chain's
  // reso_cut, 2026-12-05: on 3 songs all 12 accompaniment peaks sat within +-10 cents of equal temperament).
  const fp = (d.fixedPeaks || []).filter((r) => r.promDb >= 4 && r.persist >= 0.15);
  const offs = fp.map((r) => noteOf(r.hzExact || r.hz).cents).sort((a, b) => a - b);
  const tune = offs.length >= 3 ? offs[offs.length >> 1] : 0;
  const songNote = (r) => { const n = noteOf(r.hzExact || r.hz);
    if (ex) return ex.scale.includes(n.pc) && Math.abs(n.cents) <= NOTE_CENTS ? n : null;
    return offs.length >= 3 && Math.abs(n.cents - tune) <= TUNE_CENTS ? n : null; };
  const kept = [];
  const peaks = [];
  let nk = 0;
  for (const r of fp.sort((a, b) => b.promDb - a.promDb)) {
    const n = songNote(r);
    if (n) {
      kept.push(`${r.hz} Hz = ${NAMES[n.pc]}${n.oct}`);
      // a note that stands far out is kept but its excess over NOTE_CAP is taken down at loud moments (max NOTE_MAX)
      if (r.promDb > NOTE_CAP) dyn.push({ id: `note${nk++}`, label: tr(`出すぎた音 ${r.hz} Hz`, `Over-prominent note ${r.hz} Hz`), hz: r.hz, q: 8,
        depth: +clamp(r.promDb - NOTE_CAP, 0.5, NOTE_MAX).toFixed(1), ratio: 3, att: 5, rel: 80, on: true });
      continue;
    }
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
  // harsh bins: only when the highs grow more than HARSH_GROWTH dB into the loud parts, by the excess
  // (1 dB at the threshold, +0.5 dB per dB over it, at most 3). Ballads too: no blanket off (2026-11-29).
  if (growthHigh >= HARSH_GROWTH && d.harshBins.length) {
    const hd = +clamp(1 + 0.5 * (growthHigh - HARSH_GROWTH), 1, 3).toFixed(1);
    d.harshBins.forEach((b, i) => {
      dyn.push({ id: `harsh${i}`, label: tr(`刺さり ${b.hz} Hz`, `Harshness ${b.hz} Hz`), hz: b.hz, q: 3, depth: hd, ratio: 4, att: 3, rel: 100, on: true });
    });
    why('harsh', tr(`サビなど大きい場面で高域が ${growthHigh.toFixed(1)} dB 伸びる（目安 ${HARSH_GROWTH} dB まで）→ 超えた分に応じて ${d.harshBins.map((b) => b.hz + ' Hz').join(' / ')} を大きい瞬間だけ ${hd} dB 狭くカット（シェルフで削ると遠くなるので使わない）`, `Highs grow ${growthHigh.toFixed(1)} dB in loud parts such as the chorus (typical up to ${HARSH_GROWTH} dB) → narrow ${hd} dB cuts at ${d.harshBins.map((b) => b.hz + ' Hz').join(' / ')} at loud moments only, by the excess (no shelf, which would sound distant)`));
  }
  // Suno fizz: metallic hash centred around 9-10 kHz (cymbals / vocal air). Narrow and loud-only,
  // so the top keeps its sheen the rest of the time; deepened by the master measurement (tameAir).
  // depth set by tameAir from the master's 9-10 kHz share / spikes (was a fixed 1 dB, 2 dB on bright sources)
  dyn.push({ id: 'fizz', label: tr(`シャリシャリ抑え (${kHz(bh.fizz)})`, `Fizz control (${kHz(bh.fizz)})`), hz: bh.fizz, q: 2, depth: 0, ratio: 3, att: 200, rel: 3000, on: false });
  const sibDepth = ballad || brightSource ? 0 : 1.5;
  dyn.push({ id: 'deess', label: tr('歯擦音', 'Sibilance'), hz: bh.deess, q: 2, depth: sibDepth, ratio: 3, att: 1, rel: 50, on: sibDepth > 0 });
  // over-bright highs: depth set by liftHigh from the master's loud >5 kHz share; starts off
  dyn.push({ id: 'bright', label: tr('明るすぎる高域を抑える (7k)', 'Over-bright highs (7k)'), hz: 7000, q: 0.5, depth: 0, ratio: 1.5, att: 10, rel: 250, on: false });
  why('deess', sibDepth ? tr('歯擦音（6〜8 kHz）を速いアタックで軽く抑える', 'Light, fast-attack control of sibilance (6–8 kHz)') : tr('明るい／暗い音源なので歯擦音処理はオフ（艶を守る）', 'Bright/dark source, so sibilance control is off (keeps the sheen)'));
  // broad excess bells first (the slowest, lowest bands), then the rest
  p.dyn = [...broadBells, ...dyn];

  // vocals / image
  Object.assign(p, stereoByRange(d, why));

  // glue / colour / space
  // Glue is set like a mastering engineer sets a bus compressor: by the amount on the loud parts
  // (Session.calibrate solves the threshold per song), at 2:1 so it moves with the music instead of
  // sitting at a constant 1-1.5 dB like the old fixed -20 dB / 1.25:1 did on flat Suno mixes.
  // Songs whose sections differ get more (it evens them out); dense sources and ballads get less.
  p.glueRatio = dense ? 1.5 : 2; p.glueAttack = 30;
  // 2026-11-29 (excess only): glue only when the sections differ more than the reference range (section loudness
  // p95-p5 over its p90), by the excess, at most GLUE_CAP. In range: no glue (the threshold solve sees depth 0).
  const sOver = spread - SECTION_RANGE[1];
  p.glueDepth = sOver > 0 ? +clamp(Math.round(sOver * 2) / 2, 0.5, GLUE_CAP).toFixed(1) : 0;
  p.glueRelPeak = +(beat / 4).toFixed(1); p.glueRelRms = +(beat / 2).toFixed(1);
  why('glue', sOver > 0
    ? tr(`セクション間の音量差 ${spread.toFixed(1)} dB が基準の範囲（${SECTION_RANGE[0]}〜${SECTION_RANGE[1]} dB）を ${sOver.toFixed(1)} dB 超える → グルーで大きい所を ${p.glueDepth} dB 抑える（${p.glueRatio}:1、上限 ${GLUE_CAP} dB、リリースは ${bpm.toFixed(1)} BPM に同期 ${p.glueRelPeak} / ${p.glueRelRms} ms）`,
      `Section loudness spread ${spread.toFixed(1)} dB is ${sOver.toFixed(1)} dB over the reference range (${SECTION_RANGE[0]}–${SECTION_RANGE[1]} dB) → glue takes ${p.glueDepth} dB off the loud parts (${p.glueRatio}:1, cap ${GLUE_CAP} dB, releases synced to ${bpm.toFixed(1)} BPM: ${p.glueRelPeak} / ${p.glueRelRms} ms)`)
    : tr(`セクション間の音量差 ${spread.toFixed(1)} dB は基準の範囲（${SECTION_RANGE[0]}〜${SECTION_RANGE[1]} dB）内 → グルーなし`, `Section loudness spread ${spread.toFixed(1)} dB is within the reference range (${SECTION_RANGE[0]}–${SECTION_RANGE[1]} dB) → no glue`));
  // tape: only for a waveform spikier than the reference range (micro-crest over its p90), by the excess.
  // Measured on the loudness-locked master: each drive unit lowers the micro-crest by only ~0.02-0.04 dB,
  // so it is capped at TAPE_CAP and only rounds off part of a large excess. In range: no tape.
  const mc = d.microCrestDb, mcOver = mc == null ? 0 : mc - MC_RANGE[1];
  p.colorDrive = mcOver > 0 ? +clamp(Math.round(mcOver / TAPE_PER_UNIT * 2) / 2, 0.5, TAPE_CAP).toFixed(1) : 0;
  why('colorDrive', mc == null ? tr('波形の尖り（50 ms のピーク/RMS）を測れなかった → テープなし', 'Waveform spikiness (50 ms peak/RMS) could not be measured → no tape')
    : mcOver > 0 ? tr(`波形の尖り（50 ms のピーク/RMS）${mc.toFixed(2)} dB が基準の範囲（${MC_RANGE[0]}〜${MC_RANGE[1]} dB）を ${mcOver.toFixed(2)} dB 超える → テープ ${p.colorDrive}（1 あたり約 0.03 dB しか丸まらないので上限 ${TAPE_CAP}、音量は自動で合わせる）`,
      `Waveform spikiness (50 ms peak/RMS) ${mc.toFixed(2)} dB is ${mcOver.toFixed(2)} dB over the reference range (${MC_RANGE[0]}–${MC_RANGE[1]} dB) → tape ${p.colorDrive} (each unit rounds off only ~0.03 dB, so capped at ${TAPE_CAP}; level auto-matched)`)
    : tr(`波形の尖り（50 ms のピーク/RMS）${mc.toFixed(2)} dB は基準の範囲（${MC_RANGE[0]}〜${MC_RANGE[1]} dB）内 → テープなし`, `Waveform spikiness (50 ms peak/RMS) ${mc.toFixed(2)} dB is within the reference range (${MC_RANGE[0]}–${MC_RANGE[1]} dB) → no tape`));
  // space: no measure of how wet the source is responds to the 3.5 % room (gap fill and micro-crest stay within
  // 0.05 dB up to 8 %), so there is no measured shortfall to make up → none. The knob stays for taste.
  p.spaceMix = 0; p.spacePredelay = +(beat / 4).toFixed(1); p.spaceDecay = ballad ? 1.8 : 1.2;
  why('spaceMix', tr('原音の響きが基準の範囲より足りないと示す測定がない（薄い空間を足しても隙間の埋まり方・波形の尖りはほぼ変わらない）→ 空間は足さない。好みで足す場合はつまみで', 'No measurement shows the source short of room sound against the reference range (a light room barely changes gap fill or spikiness) → no space added. Add it by taste with the knob'));

  // abrupt (cut-off) ending: a short room tail after the cut on export only; the song body is untouched
  p.endTail = d.endAbrupt ? 1.5 : 0;
  if (d.endAbrupt) why('endTail', tr('曲の最後がブツッと切れている → 書き出し時に最後の 0.45 秒だけから作った短い残響（500 Hz 以上、1.5 秒）を切れ目のあとに足す（曲本体は変えない）',
    'The song ends with a hard cut → on export, a short room tail (above 500 Hz, 1.5 s) made from the last 0.45 s only is added after the cut (the song itself is unchanged)'));

  const decisions = { bandHz: bh, bpm: +bpm.toFixed(1), is808, dense, movingBass, subBass, brightSource, veryDark, ballad, sparseDrums,
    kickStrong: kc != null && kc - KICK_RANGE[1] >= 0.1, muddy: mudRatio != null && mudRatio - MUD_RANGE[1] >= 0.3, lowMidOverPresDb: mudRatio,
    highGrowthDb: +growthHigh.toFixed(1), sectionSpreadDb: +spread.toFixed(1), endAbrupt: !!d.endAbrupt, srcKickCrestDb: d.kickCrestDb ?? null, srcMicroCrestDb: d.microCrestDb ?? null,
    srcHfDb: d.hfLoud ? +d.hfLoud.above5kDb.toFixed(1) : null,
    bandOverDb: ex ? Object.fromEntries(ex.bands.map((b) => [`${b.lo}-${b.hi}`, +overDb(b).toFixed(1)])) : null,
    scale: ex ? ex.scale.map((c) => NAMES[c]) : null, songNotesKept: kept, resCutHz: peaks.map((r) => r.hz), sectionRises: secItems };
  return { params: p, reasons, decisions };
}

// lift lows only under median - 2 dB; cut only beyond p90 + 1 dB (same rule as excess_cuts.py since 2026-11-30); ignore cuts under 0.5 dB
const BROAD_MARGIN = 2, BROAD_TOP_MARGIN = 1, BROAD_CAP = 2, BROAD_MIN = 0.5;
const NOTE_CENTS = 20;
const HARSH_GROWTH = 6, BASS_CAP = 1.5;
const SECTION_RANGE = [2.39, 8.81], GLUE_CAP = 2.5; // section-loudness spread p10/p90 of the reference masters (dB)
export const KICK_RANGE = [8.21, 12.17], PUNCH_PER_UNIT = 0.05; // kick crest p10/p90 of the reference masters (dB)
const HF_SOFT_DB = 4; // cymbal-attack softener, max dB per hit (user's pick of the 2026-12-01 trials)
const HF_HIT_LO = 0.5, HF_HIT_HI = 3; // % of 10 ms blocks over 2 dB: below LO → off, from HI → HF_SOFT_DB
// softening: kick crest drop per dB of negative attack on loudness-locked masters (2026-11-30: -6 dB -> -0.54 / -0.51 dB
// on two songs, so ~0.09), at most -KICK_SOFT_MAX
export const KICK_SOFT_EFF = 0.09, KICK_SOFT_MAX = 4;
// Clarity lift (2026-12-07, プリン 「明瞭さがメジャーより小さい、フィルターがかかってる感じ」). The local chain (chain_j
// presence.py, approved F) found Suno sources far under the majors at 2-8 kHz; source-relative fixes alone were
// 「そこまで差は感じない」. Static bells at CLAR_LO_HZ / CLAR_HI_HZ, placed before the dyn bells (resonance / de-ess / bright
// bells and the later >5 kHz checks still act on what the lift brings up).
// Measured as a share of 250 Hz-16 kHz, not of the whole song (2026-12-07.2, user OK): as a share of the total, a
// bass-heavy song (house, hip-hop) looks short of outline only because its lows fill the total (hip-hop majors' 2-4 kHz
// share is 5.6 dB under the 35's median), so it would be lifted for nothing; without the lows the gap is 1.5 dB.
// (Against the 500-1000 Hz mids was tried first: a boxy song like プリン then asked for 4 dB more 4-8 kHz than the
// approved sound.) Aims (35 majors, per-song): 1-2k -> P50, 2-4k and 4-8k -> P10 (2-4k was P50 until 2026-12-08) (the band Suno grain sits in).
// Only a shortfall over CLAR_DEAD starts a lift (small genre differences are left alone); lift only, capped.
// 2026-12-08.1 (port of the local chain's J, user: 「J版は良く聞こえていい、こっちで正解」 on プリン and both クリームソーダ):
// 2-4k aim P50 -9.1 -> P10 -12.0. Local H at P50 was 「高音のキンキン」, a mid aim still read 「少し機械っぽい」; P10 = J.
export const CLAR_AIM = { '1000-2000': -6.8, '2000-4000': -12.0, '4000-8000': -16.9 }, CLAR_LO_MAX = 6, CLAR_HI_MAX = 5, CLAR_DEAD = 1;
const CLAR_MID = '250-16000'; // the reference total (lows below 250 Hz left out)
export function clarityShares(spec, p, fs) {
  const e = { all: 0, [CLAR_MID]: 0, '1000-2000': 0, '2000-4000': 0, '4000-8000': 0 };
  spec.hz.forEach((f, i) => {
    if (f < 20 || f >= 16000) return;
    // the clarity bells are not in boostAt (they run pre-chain on tonal bins): add their full curve for the prediction
    const cl = (p.clarLoDb ? magDb(design('peaking', fs, CLAR_LO_HZ, 0.8, p.clarLoDb), f, fs) : 0) + (p.clarHiDb ? magDb(design('peaking', fs, CLAR_HI_HZ, 0.9, p.clarHiDb), f, fs) : 0);
    const v = 10 ** ((spec.db[i] + boostAt(p, f, fs) + cl) / 10); e.all += v;
    if (f >= 250) e[CLAR_MID] += v;
    if (f >= 1000 && f < 2000) e['1000-2000'] += v;
    else if (f >= 2000 && f < 4000) e['2000-4000'] += v; else if (f >= 4000 && f < 8000) e['4000-8000'] += v;
  });
  const o = {}; for (const k of [CLAR_MID, ...Object.keys(CLAR_AIM)]) o[k] = 10 * Math.log10(e[k] / e.all); return o;
}
// band share of 250 Hz-16 kHz (dB)
export function clarityRel(s) {
  if (!s || s[CLAR_MID] == null) return null;
  const o = {}; for (const k of Object.keys(CLAR_AIM)) o[k] = s[k] - s[CLAR_MID]; return o;
}
// meas = the source's shares measured like the majors (analyze.bandShares); the 1/6-oct loud spectrum only predicts the
// change a lift makes (its frames are normalised one by one, so its own shares sit a few dB off the majors' method).
export function clarityLift(spec, p, fs, why, meas) {
  if (!spec || !spec.hz || !spec.hz.length) return;
  const base = clarityShares(spec, p, fs), off = {};
  for (const k of Object.keys(base)) off[k] = meas && meas[k] != null ? meas[k] - base[k] : 0;
  const rel = (q) => { const s = clarityShares(spec, q, fs); for (const k in s) s[k] += off[k]; return clarityRel(s); };
  const r0 = rel(p);
  const shortLo = Math.max(CLAR_AIM['2000-4000'] - r0['2000-4000'], CLAR_AIM['1000-2000'] - r0['1000-2000']), shortHi = CLAR_AIM['4000-8000'] - r0['4000-8000'];
  let lo = 0, hi = 0;
  const useLo = shortLo > CLAR_DEAD, useHi = shortHi > CLAR_DEAD;
  for (let it = 0; it < 40 && (useLo || useHi); it++) {
    const r = rel({ ...p, clarLoDb: lo, clarHiDb: hi });
    const dLo = useLo ? Math.max(0, CLAR_AIM['2000-4000'] - r['2000-4000'], CLAR_AIM['1000-2000'] - r['1000-2000']) : 0, dHi = useHi ? Math.max(0, CLAR_AIM['4000-8000'] - r['4000-8000']) : 0;
    if (dLo < 0.1 && dHi < 0.1) break;
    lo = Math.min(CLAR_LO_MAX, lo + 0.5 * dLo); hi = Math.min(CLAR_HI_MAX, hi + 0.5 * dHi);
  }
  p.clarLoDb = +lo.toFixed(1); p.clarHiDb = +hi.toFixed(1); p.clarUse = { lo: useLo, hi: useHi };
  const r1 = rel(p), f1 = (v) => v.toFixed(1);
  const list = (r) => Object.keys(CLAR_AIM).map((k) => `${k} ${f1(r[k])}`).join(' / ');
  if (p.clarLoDb >= 0.3 || p.clarHiDb >= 0.3) why('clarity', tr(
    `輪郭の帯域（大きい場面、250 Hz 以上に占める割合 ${list(r0)} dB）がメジャー 35 曲の目標（${list(CLAR_AIM)} dB）より ${CLAR_DEAD} dB 以上少ない → ${CLAR_LO_HZ / 1000} kHz を +${p.clarLoDb} dB、${CLAR_HI_HZ / 1000} kHz を +${p.clarHiDb} dB（抑える処理より前で持ち上げ）→ ${list(r1)} dB`,
    `Outline bands (loud parts, share of 250 Hz+: ${list(r0)} dB) are over ${CLAR_DEAD} dB under the 35 majors' aim (${list(CLAR_AIM)} dB) → +${p.clarLoDb} dB at ${CLAR_LO_HZ / 1000} kHz, +${p.clarHiDb} dB at ${CLAR_HI_HZ / 1000} kHz (lifted before the taming stages) → ${list(r1)} dB`));
  else why('clarity', tr(`輪郭の帯域（250 Hz 以上に占める割合 ${list(r0)} dB）はメジャーの目標から ${CLAR_DEAD} dB 以内 → 持ち上げなし`, `Outline bands (share of 250 Hz+: ${list(r0)} dB) are within ${CLAR_DEAD} dB of the majors' aim → no lift`));
}

// Re-measure on the finished master (release rule 2): the lift was solved before the bells, glue, colour and limiter, and
// on the full curve while tonallift.js lifts only the tonal bins. So the fit goes both ways for a band that was lifted
// (clarUse): by (aim - measured) x CLAR_EFF, within 0..cap; 1-2 kHz may go up to its P90 (CLAR_12_TOP).
export const CLAR_EFF = 1.4, CLAR_12_TOP = -4.9; // 1-2 kHz P90 of the 35 (share of 250-16k): the 2.8k bell may push it up to there
export function trimClarity(auto, m) {
  const r = clarityRel(m);
  if (!r) return auto;
  const p = structuredClone(auto.params), lo0 = p.clarLoDb, hi0 = p.clarHiDb;
  const use = p.clarUse || { lo: lo0 > 0, hi: hi0 > 0 };
  const top12 = r['1000-2000'] - CLAR_12_TOP, dLo = Math.max(r['2000-4000'] - CLAR_AIM['2000-4000'], top12 > 0 ? top12 : -Infinity), dHi = r['4000-8000'] - CLAR_AIM['4000-8000'];
  if (use.lo && Math.abs(dLo) > 0.3) p.clarLoDb = +Math.min(CLAR_LO_MAX, Math.max(0, lo0 - dLo * CLAR_EFF)).toFixed(1);
  if (use.hi && Math.abs(dHi) > 0.3) p.clarHiDb = +Math.min(CLAR_HI_MAX, Math.max(0, hi0 - dHi * CLAR_EFF)).toFixed(1);
  const dec = { ...auto.decisions, clarMasterRel: r };
  if (p.clarLoDb === lo0 && p.clarHiDb === hi0) return { ...auto, decisions: dec };
  const f1 = (v) => v.toFixed(1);
  return { ...auto, decisions: dec, params: p, reasons: [...auto.reasons, { key: 'clarityTrim', text: tr(
    `仕上がりで測り直して輪郭の帯域を目標に合わせる（250 Hz 以上に占める割合 2〜4k ${f1(r['2000-4000'])} / 4〜8k ${f1(r['4000-8000'])} dB）→ 持ち上げを ${CLAR_LO_HZ / 1000} kHz +${p.clarLoDb} dB、${CLAR_HI_HZ / 1000} kHz +${p.clarHiDb} dB に`,
    `Re-measured on the finished master, outline bands fitted to the aim (share of 250 Hz+: 2–4k ${f1(r['2000-4000'])} / 4–8k ${f1(r['4000-8000'])} dB) → lift set to +${p.clarLoDb} dB at ${CLAR_LO_HZ / 1000} kHz, +${p.clarHiDb} dB at ${CLAR_HI_HZ / 1000} kHz`) }] };
}

// low-mids (125-500 Hz) minus presence (1-4 kHz), loud 30 %: p10/p90 of the 35 reference songs (dB)
export const MUD_RANGE = [-1.3, 8.1], MUD_CAP = 2;
export function lowMidOverPresence(bands) {
  const e = (lo, hi) => bands.filter((b) => b.lo >= lo && b.hi <= hi).reduce((s, b) => s + 10 ** (b.shareDb / 10), 0);
  const lm = e(125, 500), pr = e(1000, 4000);
  return lm > 0 && pr > 0 ? +(10 * Math.log10(lm / pr)).toFixed(2) : null;
}
const MC_RANGE = [8.73, 9.78], TAPE_PER_UNIT = 0.03, TAPE_CAP = 3; // micro-crest p10/p90 of the reference masters (dB)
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
const TOP_MIN = -4; // floor of the 12 kHz guard (top12Db); dropped by mistake in 2093359, restored 2026-11-30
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
  const bh = { ...BAND_DEF, ...(dec.bandHz || {}) };
  const e = Math.min(3, x.shareDb), k = x.spikeDb, tx = x.topDb || 0;
  const cx = x.crashDb ?? -99, hx = x.hatDb ?? -99;
  // ballads (2026-11-29, excess only): no blanket off. Their 9-10 kHz share is mostly vocal air, so only spikes,
  // crash / hat peaks and 11k surges over the reference range count, and no floor is applied.
  const share = e > 0.5 && !dec.ballad, spike = k > 0.3, air = (share || spike) && !dec.veryDark;
  const top = tx > 0, floor = dec.ballad ? 0 : HF_FLOOR;
  const out = { ...auto, decisions: { ...dec, airExcessDb: +e.toFixed(1), airSpikeDb: +k.toFixed(1), topSurgeDb: +(TOP_CAP + tx).toFixed(1),
    crashPeakDb: +(CRASH_CAP + cx).toFixed(1), hatPeakDb: +(HAT_CAP + hx).toFixed(1) } };
  const p = structuredClone(auto.params), reasons = [...auto.reasons];
  const fz = p.dyn.find((y) => y.id === 'fizz');
  if (fz) {
    fz.depth = +Math.max(floor, air ? Math.min(3, spike ? 3 : e) : 0).toFixed(1); fz.on = fz.depth > 0;
    const why = [share && tr(`9〜10 kHz の量が一般的な楽曲の上限より ${e.toFixed(1)} dB 多い`, `9–10 kHz level ${e.toFixed(1)} dB above the upper end of typical masters`),
      spike && tr(`9〜10 kHz の瞬間的な突き出しが一般的な楽曲の上限より ${k.toFixed(1)} dB 強い`, `9–10 kHz spikes ${k.toFixed(1)} dB above the upper end of typical masters`)].filter(Boolean).join(tr('／', ' / '));
    reasons.push({ key: 'fizz', text: air
      ? why + tr(` → シャリシャリ抑えを ${fz.depth} dB に（大きい瞬間だけ）`, ` → fizz control ${fz.depth} dB (loud moments only)`)
      : fz.depth > 0 ? tr(`9〜10 kHz の量も突き出しも一般的な楽曲の範囲内 → シャリシャリ抑えは最小の ${fz.depth} dB だけ（大きい瞬間だけ）`, `9–10 kHz level and spikes within the typical range → fizz control only ${fz.depth} dB (loud moments only)`)
      : tr('9〜10 kHz の突き出しは基準の範囲内（バラードはこの帯域の量は声の空気感なので見ない）→ シャリシャリ抑えなし', '9–10 kHz spikes within the reference range (on ballads the band level is vocal air, so it is not used) → no fizz control') });
  }
  const hi = p.dyn.find((y) => y.id === 'high');
  if (hi) {
    hi.depth = +Math.min(CRASH_MAX, Math.max(floor, cx)).toFixed(1); hi.on = hi.depth > 0;
    const pk = (CRASH_CAP + cx).toFixed(1);
    reasons.push({ key: 'high', text: cx > 0
      ? tr(`大きい所のシンバルのピーク（6〜11 kHz、${pk} dB）が基準（${CRASH_CAP} dB）を ${cx.toFixed(1)} dB 超える → 鳴っている間だけ ${kHz(bh.high)} 付近を ${hi.depth} dB 抑える`,
        `Cymbal peaks on the loud parts (6–11 kHz, ${pk} dB) ${cx.toFixed(1)} dB over the reference range (${CRASH_CAP} dB) → ${hi.depth} dB around ${kHz(bh.high)} while they ring`)
      : hi.depth > 0 ? tr(`シンバルのピーク（${pk} dB）は基準内（${CRASH_CAP} dB）→ シンバル抑えは最小の ${hi.depth} dB だけ`,
        `Cymbal peaks (${pk} dB) within the reference range (${CRASH_CAP} dB) → cymbal control only ${hi.depth} dB`)
      : tr(`シンバルのピーク（${pk} dB）は基準内（${CRASH_CAP} dB）→ シンバル抑えなし`, `Cymbal peaks (${pk} dB) within the reference range (${CRASH_CAP} dB) → no cymbal control`) });
  }
  if (top) {
    const depth = +Math.min(4, Math.max(1.5, 6 * tx)).toFixed(1), surge = (TOP_CAP + tx).toFixed(1);
    p.dyn.push({ id: 'top', label: tr(`高域のざらつき抑え (${kHz(bh.top)})`, `Top-end grit control (${kHz(bh.top)})`), hz: bh.top, q: 1.5, depth, ratio: 3, att: 2, rel: 80, on: true });
    reasons.push({ key: 'top', text: tr(`大きい所で 10.5〜12.5 kHz が波打つように突き出る（${surge} dB、目安 ${TOP_CAP} dB 以下）→ ${kHz(bh.top)} 付近を大きい瞬間だけ ${depth} dB 抑える（高域全体は削らないのでこもらない）`,
      `10.5–12.5 kHz surges on the loud parts (${surge} dB, typical ≤ ${TOP_CAP} dB) → ${depth} dB around ${kHz(bh.top)} at loud moments only (the rest of the top is kept, so it doesn't dull)`) });
  }
  // hi-hat band last: after the 11k bell it catches what is left; per-hit cap = how far the hats stick out
  const hpk = (HAT_CAP + hx).toFixed(1);
  if (hx > 0) {
    const cap = +Math.min(HAT_MAX, Math.max(1, hx)).toFixed(1);
    p.dyn.push({ id: 'hat', label: tr(`ハイハット抑え (${kHz(bh.hat)})`, `Hi-hat control (${kHz(bh.hat)})`), hz: bh.hat, q: 0.8, depth: 0, ratio: 1.5, att: 5, rel: 200,
      fast: 6, sens: 1, fratio: 4, frel: 300, cap, on: true });
    reasons.push({ key: 'hat', text: tr(`ハイハットの一打（7.5〜13 kHz、${hpk} dB）が基準（${HAT_CAP} dB）を ${hx.toFixed(1)} dB 超える → 一打ごとに ${kHz(bh.hat)} 付近を最大 ${cap} dB 抑え、約 0.3 秒かけて戻す`,
      `Hi-hat hits (7.5–13 kHz, ${hpk} dB) ${hx.toFixed(1)} dB over the reference range (${HAT_CAP} dB) → up to ${cap} dB per hit around ${kHz(bh.hat)}, let go over about 0.3 s`) });
  } else reasons.push({ key: 'hat', text: tr(`ハイハットの一打（${hpk} dB）は基準内（${HAT_CAP} dB）→ ハイハット抑えなし`, `Hi-hat hits (${hpk} dB) within the reference range (${HAT_CAP} dB) → no hi-hat control`) });
  return { ...out, params: p, reasons };
}

// High bells off by default (2026-12-01, 白昼夢ミューート 「面で圧が強い」「平面みたい」): the 8k / 9.5k / 11k loud-only
// bells held the 8-12 kHz band down so its up-and-down movement (10 ms level, p99 - median) was 3.3 dB under the
// source; with them off it was within 0.3 dB. Faster releases made it worse (-4.2), slower attacks barely helped
// (-3.0), mid-only bells kept the movement low and sounded phasey. The user chose the bells-off version (cymbal
// attacks still rounded by HfSoft). They stay in the list with their measured depth, switched off, so a song that
// still clanks can turn them on. Runs after every other high decision, which were measured with the bells in.
// 10-12.5 kHz over 8-10 kHz (2026-12-02, 「10kあたりがずっと痛い」): majors fall off above 10 kHz (35 songs:
// 10-12.5k share minus 8-10k share p10 / p50 / p90 = -3.3 / -1.9 / +0.6, max +1.5); 8 of 12 Suno sources rise
// (白昼夢 +2.3, loop demo 2 +4.1). A static Q4 bell at 10.5 kHz cut down to the majors' median: on 白昼夢 a
// -4 dB cut sounded better than notching only the codec tone lines (「他の高音が綺麗に聞こえた」).
export const TEN_AIM = -1.9, TEN_MAX = 4, TEN_HZ = 10500, TEN_Q = 4;
function tenTilt(spec, p, fs) {
  let a = 0, b = 0;
  spec.hz.forEach((f, i) => { const e = 10 ** ((spec.db[i] + boostAt(p, f, fs)) / 10); if (f >= 8000 && f < 10000) a += e; else if (f >= 10000 && f < 12500) b += e; });
  return a > 0 && b > 0 ? 10 * Math.log10(b / a) : null;
}
export function tameTen(auto, spec, fs) {
  if (!spec) return auto;
  const p = structuredClone(auto.params);
  const t0 = tenTilt(spec, p, fs);
  if (t0 == null || t0 <= TEN_AIM + 0.3) return { ...auto, decisions: { ...auto.decisions, tenTiltDb: t0 == null ? null : +t0.toFixed(1) } };
  Object.assign(p, { eq4Hz: TEN_HZ, eq4Q: TEN_Q });
  let lo = 0, hi = TEN_MAX;
  for (let i = 0; i < 30; i++) { const x = (lo + hi) / 2; p.eq4Db = -x; if (tenTilt(spec, p, fs) < TEN_AIM) hi = x; else lo = x; }
  p.eq4Db = -(+hi.toFixed(1));
  return { ...auto, params: p, decisions: { ...auto.decisions, tenTiltDb: +t0.toFixed(1) }, reasons: [...auto.reasons, { key: 'eq4', text: tr(
    `大きい場面で 10〜12.5 kHz が 8〜10 kHz より ${t0.toFixed(1)} dB（一般的な楽曲は ${TEN_AIM} dB、高い方へ下がっていく）→ 10.5 kHz を広めに ${hi.toFixed(1)} dB 下げる（ずっと鳴っている 10k の痛さを取る）`,
    `Loud-part 10-12.5 kHz sits ${t0.toFixed(1)} dB vs 8-10 kHz (typical masters ${TEN_AIM} dB, falling) → static ${hi.toFixed(1)} dB bell at 10.5 kHz (Q4)`) }] };
}
// Codec tone lines around 10 kHz (2026-12-02, 「10kあたりがずっと痛い」): Suno sources carry steady pure
// lines at round frequencies (9200, 9600, 10368, 11200, 11600, 12200, 12400 Hz ...) standing +6-14 dB over their
// ±150 Hz neighbourhood in most loud frames, at the same frequencies in songs of different keys (not song notes:
// most sit 20-48 cents off the scale). The user compared, on 白昼夢 and loop demo 2: a broad Q4 -4 dB bell at
// 10.5 kHz, the same plus a sharp 12k cut, and only sharp cuts (Q15, -8 dB) on the strongest line near 10.4k and
// near 12.3k (PIN_ZONES); the sharp cuts won (5 of 5 songs). Then the user asked to cut every such line
// ("同じような線があれば削る", without a listening test). The zone picks keep the approved Q15 cut; every other
// line from PIN_LO to PIN_HI gets a narrower Q40 cut (Q15 on all of them averaged -5 dB over 9-13 kHz on
// Awaken: a broad darkening, not a line cut). Lines closer than PIN_GAP to an earlier pick are covered by it.
// 2026-12-02.6 (user 「広くて無駄なとこを削ってるんだったらもっと細く」): zone picks Q15 -> Q40 too. Measured on 10 zone
// lines: the line itself drops -8.0 dB either way (lines drift sd <= 5 Hz), the +-700 Hz around it -2.8 -> -1.0 dB.
// 2026-12-02.7 (おんなじ: 11616 / 12800 Hz left 「シャリシャリ」 around 2:20; the user picked the clip that cut them too):
// part-song lines (tonelines.js toneScan .section) are picked after the whole-song lines, PIN_GAP 300 -> 150 Hz
// (300 was set for the old Q15 bells, which covered their neighbours; a Q40 bell is ~250 Hz wide at -3 dB, so a
// line 200 Hz away stayed, e.g. Awaken 10366 next to 10200), MAX_NOTCH 8 -> 10.
// Songs without lines keep tameTen's broad bell.
// 2026-12-02.8 (「シャリシャリ系徹底的になくしたい」): a Q40 -8 dB bell lowers the line and its ±150 Hz alike, so the line
// still stood out of its lowered floor (おんなじ 9200 Hz: +11 -> +7 dB). Q120 -12 dB takes the lines down to their floor
// (+1 dB or under on 14 lines) and costs about the same overall: on 13 songs 1.0-1.3x the old 8-16 kHz loss with
// about twice the lines. Range 9-13k -> 8-16k, up to 24 cuts (chain.js MAX_NOTCH).
// 2026-12-02.10 (user on .9: 「やっぱり残る」「Q15の頃が良かった、分析幅は維持したまま」): cut shape back to the ear-approved one
// (zone picks Q15 -8 dB, other lines Q40 -8 dB); detection and the 8-16k range stay as on .8, gap 300 and at most 10 cuts (24 at gap 150 took 9-13k down 6.5 dB on 3 songs). The Q40 / Q120
// changes of .6 / .8 were chosen on numbers; do not narrow these again without the user hearing it.
// Smooth line (2026-12-02.11): the lines are no longer cut with bells; lineceil.js cuts the source down to a smooth line
// before the chain. The picks only go to the reasons and decide that tameTen is not needed.
export const PIN_ZONES = [[10000, 10800], [11900, 12700]], PIN_Q = 15, PIN_DB = -8;
export const PIN_LO = 8000, PIN_HI = 16000, PIN_GAP = 300, LINE_Q = 40;
export function pinTen(auto, lines, section = []) {
  if (!(lines && lines.length) && !(section && section.length)) return auto;
  const inBand = (l) => l.hz >= PIN_LO && l.hz < PIN_HI;
  const byProm = [...(lines || [])].filter(inBand).sort((x, y) => y.promDb - x.promDb);
  const secProm = [...(section || [])].filter(inBand).sort((x, y) => y.promDb - x.promDb).map((l) => ({ ...l, section: true }));
  const picks = PIN_ZONES.map(([a, b]) => byProm.find((l) => l.hz >= a && l.hz < b)).filter(Boolean).map((l) => ({ ...l, q: PIN_Q }));
  for (const l of [...byProm, ...secProm]) {
    if (picks.length >= MAX_NOTCH) break;
    if (!picks.some((q) => Math.abs(q.hz - l.hz) < PIN_GAP)) picks.push({ ...l, q: LINE_Q });
  }
  if (!picks.length) return auto;
  picks.sort((x, y) => x.hz - y.hz);
  const list = picks.map((l) => `${l.hz} Hz（+${l.promDb} dB${l.section ? '、曲の一部' : ''}）`).join('・');
  return { ...auto, decisions: { ...auto.decisions, tenLines: picks }, reasons: [...auto.reasons, { key: 'lineDb', text: tr(
    `鳴り続ける高い音程の線 ${list} → 8〜16k になめらかな線を引き、線より上に出た音のうち 50 Hz おきに並ぶもの（Suno に多い）だけを線まで削る（足りないときは「シャリシャリ取り」の「細い音を全部削る」をオン）`,
    `Steady codec tone lines at ${picks.map((l) => `${l.hz} Hz (+${l.promDb} dB${l.section ? ', part of the song' : ''})`).join(', ')} → a smooth line is drawn over 8-16 kHz; of the tones above it, those on a 50 Hz grid (common in Suno songs) are cut down to it (not enough? turn on "Cut every thin tone" in the Tone-line cleaner)`) }] };
}
const HIGH_BELLS = ['high', 'fizz', 'top'];
export function restHighBells(auto) {
  const p = structuredClone(auto.params);
  let n = 0;
  for (const d of p.dyn) if (HIGH_BELLS.includes(d.id) && d.on) { d.on = false; n++; }
  if (!n) return auto;
  return { ...auto, params: p, reasons: [...auto.reasons, { key: 'dyn', text: tr(
    '高域のベル（8k・9.5k・11k）は最初はオフ（高音の動きが平らになり面で圧が出るため。金物のアタックは金物丸めで抑える）。カンカンが気になる曲はオンにできる',
    'High bells (8k / 9.5k / 11k) start off (they flattened the highs into a wall; cymbal attacks are rounded by the softener). Turn them on if a song still clanks') }] };
}

// Highs by range (2026-11-29, 「出すぎた分だけ」): no static shelf on the source. Measured on the finished master
// (m = Session.masterHf, every bell in) against the loud-part shares of the user's 34 approved masters (p10..p90;
// ballads have their own, darker range):
// - >5 kHz over the range: the loud-only 'bright' bell (7 kHz, Q 0.5) takes the excess (trimBright refits it once);
// - under the range, or DARK_MAX dB darker than the source: the high shelf (corner from highCorner) lifts the deficit (at most HF_LIFT_MAX).
//   Ballads / very dark songs keep their character: only taken back to DARK_AIM under the source;
// - >12 kHz under its range: the 16 kHz air shelf (at most AIR_MAX);
// - the top octave carries Suno's codec swirl (シュワシュワ, E1 .12): after a lift a 12 kHz shelf (top12Db) keeps
//   >12 kHz under the source.
export const HF_RANGE = { lo: -22.9, hi: -15.1 }, HF_RANGE_BALLAD = { lo: -28.6, hi: -19.4 };
export const AIR_LO = -30.5, AIR_LO_BALLAD = -36.3;
export const HF_LIFT_MAX = 4, BRIGHT_MAX = 4, BRIGHT_EFF = 0.7, AIR_MAX = 2;
const sgn = (v) => `${v > 0 ? '+' : ''}${(+v).toFixed(1)}`;

// Stereo by range: the source's side/mid ratios against the user's approved masters (p10..p90, duplicates removed).
// The master chain before the stereo stage is linked, so the source's image is the master's image.
// - spread (mean side/mid of 500-2k, 2-4.5k, 4.5-14k): under the range -> width up to the low edge (not when the
//   song already cancels in mono), over it -> width down to the high edge;
// - lows (30-150 Hz side/mid) over the range: mono below a cutoff that grows with the excess;
// - 2-4.5 kHz side over the range (wide guitars around the vocal): the M/S presence bell by the excess.
export const SPREAD_RANGE = { lo: -9.8, hi: -3.3 }, LOW_SIDE_HI = -14.3, PRES_SIDE_HI = -0.8;
export const WIDTH_UP_MAX = 25, WIDTH_DOWN_MAX = 20, WIDEN_CORR_MIN = 0.2, PRESENCE_MAX = 1.5;
export function stereoByRange(d, why) {
  const o = { width: 0, monoHz: 0, presenceDb: 0 };
  const f1 = (v) => (+v).toFixed(1);
  // presence
  const pe = d.presSideDb != null ? d.presSideDb - PRES_SIDE_HI : -1;
  if (pe >= 0.3) {
    o.presenceDb = +Math.min(PRESENCE_MAX, pe).toFixed(1);
    why('presenceDb', tr(`2〜4.5 kHz の左右の広がり（中央比 ${f1(d.presSideDb)} dB）が基準の範囲の上限（${PRES_SIDE_HI} dB）より ${f1(pe)} dB 広い → 中央（ボーカル）の 3 kHz を ${sgn(o.presenceDb)} dB、サイドを ${sgn(-o.presenceDb / 2)} dB`,
      `2–4.5 kHz side level (${f1(d.presSideDb)} dB vs mid) ${f1(pe)} dB over the reference range (${PRES_SIDE_HI} dB) → ${sgn(o.presenceDb)} dB at 3 kHz in the centre (vocal), ${sgn(-o.presenceDb / 2)} dB on the sides`));
  } else why('presenceDb', tr(`2〜4.5 kHz の左右の広がり（中央比 ${f1(d.presSideDb ?? 0)} dB）は基準の範囲内（上限 ${PRES_SIDE_HI} dB）→ 中央の持ち上げなし`,
    `2–4.5 kHz side level (${f1(d.presSideDb ?? 0)} dB vs mid) within the reference range (up to ${PRES_SIDE_HI} dB) → no centre lift`));
  // lows
  const le = d.lowSideDb - LOW_SIDE_HI;
  if (le >= 0.3) {
    o.monoHz = Math.min(150, Math.max(80, Math.round((60 + 20 * le) / 10) * 10));
    why('monoHz', tr(`低域（30〜150 Hz）の左右の広がり（中央比 ${f1(d.lowSideDb)} dB）が基準の範囲の上限（${LOW_SIDE_HI} dB）より ${f1(le)} dB 広い → ${o.monoHz} Hz 以下をモノラルに`,
      `Low-end (30–150 Hz) side level (${f1(d.lowSideDb)} dB vs mid) ${f1(le)} dB over the reference range (${LOW_SIDE_HI} dB) → mono below ${o.monoHz} Hz`));
  } else why('monoHz', tr(`低域（30〜150 Hz）の左右の広がり（中央比 ${f1(d.lowSideDb)} dB）は基準の範囲内（上限 ${LOW_SIDE_HI} dB）→ モノラル化なし`,
    `Low-end (30–150 Hz) side level (${f1(d.lowSideDb)} dB vs mid) within the reference range (up to ${LOW_SIDE_HI} dB) → no mono fold`));
  // spread
  if (d.midSideDb == null || d.presSideDb == null) return o;
  const sp = (d.midSideDb + d.presSideDb + d.highSideDb) / 3, R = SPREAD_RANGE, c5 = d.corrP5 ?? 1;
  const pct = (db) => Math.round((10 ** (db / 20) - 1) * 100);
  const rng = `${R.lo}〜${R.hi} dB`, rngEn = `${R.lo} to ${R.hi} dB`;
  if (sp < R.lo - 0.3 && c5 < WIDEN_CORR_MIN) {
    why('width', tr(`ステレオの広がり（500 Hz〜14 kHz、中央比 ${f1(sp)} dB）は基準の範囲（${rng}）より狭いが、モノラルで打ち消し合う場面がある（相関 ${c5.toFixed(2)}）→ 広げない`,
      `Stereo spread (500 Hz–14 kHz, ${f1(sp)} dB vs mid) under the reference range (${rngEn}), but parts cancel in mono (correlation ${c5.toFixed(2)}) → not widened`));
  } else if (sp < R.lo - 0.3) {
    o.width = Math.min(WIDTH_UP_MAX, pct(R.lo - sp));
    why('width', tr(`ステレオの広がり（500 Hz〜14 kHz、中央比 ${f1(sp)} dB）が基準の範囲（${rng}）より ${f1(R.lo - sp)} dB 狭い → ステレオ幅 +${o.width}%`,
      `Stereo spread (500 Hz–14 kHz, ${f1(sp)} dB vs mid) ${f1(R.lo - sp)} dB under the reference range (${rngEn}) → stereo width +${o.width}%`));
  } else if (sp > R.hi + 0.3) {
    o.width = Math.max(-WIDTH_DOWN_MAX, pct(R.hi - sp));
    why('width', tr(`ステレオの広がり（500 Hz〜14 kHz、中央比 ${f1(sp)} dB）が基準の範囲（${rng}）より ${f1(sp - R.hi)} dB 広い → ステレオ幅 ${o.width}%`,
      `Stereo spread (500 Hz–14 kHz, ${f1(sp)} dB vs mid) ${f1(sp - R.hi)} dB over the reference range (${rngEn}) → stereo width ${o.width}%`));
  } else why('width', tr(`ステレオの広がり（500 Hz〜14 kHz、中央比 ${f1(sp)} dB）は基準の範囲内（${rng}）→ ステレオ幅はそのまま`,
    `Stereo spread (500 Hz–14 kHz, ${f1(sp)} dB vs mid) within the reference range (${rngEn}) → stereo width unchanged`));
  return o;
}
const brightReason = (hf, R, depth, aim = R.hi) => ({ key: 'hfCut', text: aim > R.hi
  ? tr(`大きい場面の 5 kHz 以上の比率 ${hf.toFixed(1)} dB が基準の範囲（${R.lo}〜${R.hi} dB）より多い → 元の音源より ${SRC_DARK} dB 暗い ${aim.toFixed(1)} dB まで、7 kHz 付近を大きい瞬間だけ ${depth} dB 抑える（それ以上は暗くしない）`,
    `Loud-part share above 5 kHz ${hf.toFixed(1)} dB, over the reference range (${R.lo} to ${R.hi} dB) → ${depth} dB around 7 kHz at loud moments only, down to ${aim.toFixed(1)} dB (${SRC_DARK} dB under the source, no darker)`)
  : tr(`大きい場面の 5 kHz 以上の比率 ${hf.toFixed(1)} dB が基準の範囲（${R.lo}〜${R.hi} dB）より ${(hf - R.hi).toFixed(1)} dB 多い → 7 kHz 付近を大きい瞬間だけ ${depth} dB 抑える`,
    `Loud-part share above 5 kHz ${hf.toFixed(1)} dB, ${(hf - R.hi).toFixed(1)} dB over the reference range (${R.lo} to ${R.hi} dB) → ${depth} dB around 7 kHz at loud moments only`) });
export function liftHigh(auto, m, spec, srcTopDb) {
  const dec = auto.decisions || {};
  const R = dec.ballad ? HF_RANGE_BALLAD : HF_RANGE, airLo = dec.ballad ? AIR_LO_BALLAD : AIR_LO;
  const keepDark = dec.ballad || dec.veryDark, src = dec.srcHfDb, hf = m.above5kDb;
  const out = { ...auto, decisions: { ...dec, masterHfDb: +hf.toFixed(1), masterTopDb: m.above12kDb != null ? +m.above12kDb.toFixed(1) : null } };
  if (!spec) return out;
  const p = structuredClone(auto.params), reasons = [...auto.reasons], g0 = p.highShelfDb, a0 = p.airDb;
  let changed = false;
  const b = p.dyn.find((y) => y.id === 'bright');
  // 2026-11-30 (「グルー無効だとこもる」: loud-only cuts act almost all the time on flat, loud songs): the range
  // trim never takes the loud >5 kHz more than SRC_DARK dB under the source. Harshness caps (tameAir, crash,
  // hat, spike bells) are separate and still cut what they find.
  const brightAim = src != null && !keepDark ? Math.max(R.hi, src - SRC_DARK) : R.hi;
  if (hf > brightAim + 0.3 && b) {
    const need = (hf - brightAim) / BRIGHT_EFF;
    let lo = 0, hi = BRIGHT_MAX;
    for (let i = 0; i < 30; i++) { const x = (lo + hi) / 2; if (-bellShift(spec, b.hz, b.q, x) > need) hi = x; else lo = x; }
    b.depth = +hi.toFixed(1); b.on = true; changed = true;
    out.decisions.brightAimDb = brightAim;
    reasons.push(brightReason(hf, R, b.depth, brightAim));
  } else {
    const darkGap = src != null ? src - hf : 0, ref = src != null ? Math.min(src, R.hi) : R.hi;
    let aim = null;
    // dark songs / ballads keep their character, but not under the reference range's floor (こもり, 2026-11-30):
    // below R.lo they are lifted to it, like any other song
    if (keepDark) { if (darkGap >= DARK_MAX) aim = src - DARK_AIM; if (hf < R.lo - 0.3) aim = Math.max(aim ?? -Infinity, R.lo); }
    else if (hf < Math.max(R.lo, ref - DARK_MAX)) aim = Math.max(R.lo, ref - DARK_AIM);
    // the master's own cuts took the loud >5 kHz more than SRC_DARK dB under the source: lift back to that
    if (!keepDark && src != null && darkGap > SRC_DARK + 0.3) aim = Math.max(aim ?? -Infinity, src - SRC_DARK);
    if (aim != null && aim - hf >= 0.3) {
      const miss = aim - hf, d0 = hfShift(spec, p.highHz, g0, a0);
      let lo = g0, hi = g0 + HF_LIFT_MAX;
      for (let i = 0; i < 30; i++) { const x = (lo + hi) / 2; if (hfShift(spec, p.highHz, x, a0) - d0 > miss) hi = x; else lo = x; }
      const g = +((lo + hi) / 2).toFixed(1);
      if (g - g0 >= 0.2) {
        p.highShelfDb = g; changed = true;
        out.decisions.liftAimDb = +aim.toFixed(2); out.decisions.liftBaseDb = g0;
        reasons.push({ key: 'hfLift', text: hf < R.lo
          ? tr(`大きい場面の 5 kHz 以上の比率 ${hf.toFixed(1)} dB が基準の範囲の下限（${R.lo} dB）より暗い → ${khz(p.highHz)} kHz 以上を ${sgn(g)} dB`, `Loud-part share above 5 kHz ${hf.toFixed(1)} dB, under the reference range (${R.lo} dB) → ${sgn(g)} dB above ${khz(p.highHz)} kHz`)
          : tr(`大きい場面の 5 kHz 以上が元の音源より ${darkGap.toFixed(1)} dB 暗い（${hf.toFixed(1)} dB、音源 ${src} dB）→ ${khz(p.highHz)} kHz 以上を ${sgn(g)} dB`, `Loud-part share above 5 kHz ${darkGap.toFixed(1)} dB darker than the source (${hf.toFixed(1)} vs ${src} dB) → ${sgn(g)} dB above ${khz(p.highHz)} kHz`) });
      }
    }
    if (!changed && keepDark) reasons.push({ key: 'highShelfDb', text: tr(`バラード・暗めの曲で、大きい場面の 5 kHz 以上（${hf.toFixed(1)} dB）は元の音源（${src ?? '?'} dB）より ${DARK_MAX} dB 以上暗くなっていない → 高域シェルフなし（曲の暗さを残す）`, `Ballad / dark song: the loud parts above 5 kHz (${hf.toFixed(1)} dB) are not ${DARK_MAX} dB darker than the source (${src ?? '?'} dB) → no high shelf (keeps its dark character)`) });
    else if (!changed) reasons.push({ key: 'highShelfDb', text: tr(`大きい場面の 5 kHz 以上の比率 ${hf.toFixed(1)} dB は基準の範囲内（${R.lo}〜${R.hi} dB）→ 高域シェルフなし`, `Loud-part share above 5 kHz ${hf.toFixed(1)} dB within the reference range (${R.lo} to ${R.hi} dB) → no high shelf`) });
  }
  if (m.above12kDb != null) {
    const t0 = hfShift(spec, p.highHz, g0, a0, 12000);
    const top = (a, t) => m.above12kDb + hfShift(spec, p.highHz, p.highShelfDb, a, 12000, t) - t0;
    const t1 = top(a0, 0);
    // dark songs / ballads: only against their own source, like the >5 kHz lift
    const darkTop = keepDark && srcTopDb != null;
    // normal songs: also never more than SRC_DARK dB under the source above 12 kHz (still under it: no swirl lift)
    const srcGapTop = !keepDark && srcTopDb != null && t1 < srcTopDb - SRC_DARK - 0.3;
    // ... and, like the >5 kHz lift, not under the reference range's floor
    const darkSrc = darkTop && t1 < srcTopDb - DARK_MAX, darkFloor = darkTop && t1 < airLo - 0.3;
    const airAim = darkTop ? Math.max(darkSrc ? srcTopDb - DARK_AIM : -Infinity, darkFloor ? airLo : -Infinity)
      : srcGapTop ? Math.max(airLo, srcTopDb - SRC_DARK) : airLo;
    if (darkTop ? darkSrc || darkFloor : (t1 < airLo - 0.3 || srcGapTop)) {
      let lo = a0, hi = a0 + AIR_MAX;
      for (let i = 0; i < 30; i++) { const x = (lo + hi) / 2; if (top(x, 0) > airAim) hi = x; else lo = x; }
      const a = +((lo + hi) / 2).toFixed(1);
      if (a - a0 >= 0.2) {
        p.airDb = a; changed = true;
        reasons.push({ key: 'airDb', text: (darkTop && !darkFloor) || (srcGapTop && t1 >= airLo - 0.3)
          ? tr(`大きい場面の 12 kHz 以上が元の音源より ${(srcTopDb - t1).toFixed(1)} dB 暗い（${t1.toFixed(1)} dB、音源 ${srcTopDb.toFixed(1)} dB）→ 16 kHz 以上を ${sgn(a)} dB`, `Loud-part share above 12 kHz ${(srcTopDb - t1).toFixed(1)} dB darker than the source (${t1.toFixed(1)} vs ${srcTopDb.toFixed(1)} dB) → ${sgn(a)} dB above 16 kHz`)
          : tr(`大きい場面の 12 kHz 以上の比率 ${t1.toFixed(1)} dB が基準の範囲の下限（${airLo} dB）より少ない → 16 kHz 以上を ${sgn(a)} dB`, `Loud-part share above 12 kHz ${t1.toFixed(1)} dB, under the reference range (${airLo} dB) → ${sgn(a)} dB above 16 kHz`) });
      }
    } else if (srcTopDb != null && p.highShelfDb > g0 && t1 > srcTopDb - 0.5) {
      // aim 0.5 dB under the source: the static prediction misses the master by ~0.4 dB (E1: >12k -25.6 vs -25.95)
      let lo = TOP_MIN, hi = 0;
      for (let i = 0; i < 30; i++) { const x = (lo + hi) / 2; if (top(p.airDb, x) > srcTopDb - 0.5) hi = x; else lo = x; }
      p.top12Db = +lo.toFixed(1); changed = true;
      reasons.push({ key: 'top12Db', text: tr(`高域を上げると 12 kHz 以上が元の音源を超える → 12 kHz 以上を ${p.top12Db} dB（音源のシュワシュワを持ち上げない）`, `The lift would put >12 kHz over the source → ${p.top12Db} dB above 12 kHz (doesn't lift the codec swirl)`) });
    }
    if (p.airDb === a0 && darkTop) reasons.push({ key: 'airDb', text: tr(`バラード・暗めの曲で、大きい場面の 12 kHz 以上（${t1.toFixed(1)} dB）は元の音源（${srcTopDb.toFixed(1)} dB）より ${DARK_MAX} dB 以上暗くなっていない → エアーなし`, `Ballad / dark song: the loud parts above 12 kHz (${t1.toFixed(1)} dB) are not ${DARK_MAX} dB darker than the source (${srcTopDb.toFixed(1)} dB) → no air shelf`) });
    else if (p.airDb === a0) reasons.push({ key: 'airDb', text: tr(`大きい場面の 12 kHz 以上の比率 ${t1.toFixed(1)} dB は基準の範囲内（下限 ${airLo} dB）→ エアーなし`, `Loud-part share above 12 kHz ${t1.toFixed(1)} dB within the reference range (low end ${airLo} dB) → no air shelf`) });
  }
  return changed ? { ...out, params: p, reasons } : { ...out, reasons };
}

// One refit of the bright bell on the master (its loud-only effect is not a static share shift):
// depth scaled by what is still over the aim / what the first depth achieved.
export function trimBright(auto, m) {
  const dec = auto.decisions || {};
  const b0 = auto.params.dyn.find((y) => y.id === 'bright');
  const hf = m.above5kDb, out = { ...auto, decisions: { ...dec, brightHfDb: +hf.toFixed(1) } };
  if (!b0 || !b0.on || dec.brightAimDb == null) return out;
  const got = dec.masterHfDb - hf, want = dec.masterHfDb - dec.brightAimDb;
  if (got < 0.1 || Math.abs(hf - dec.brightAimDb) < 0.3) return out;
  const p = structuredClone(auto.params), b = p.dyn.find((y) => y.id === 'bright');
  b.depth = +Math.min(BRIGHT_MAX, b0.depth * want / got).toFixed(1);
  if (Math.abs(b.depth - b0.depth) < 0.2) return out;
  const R = dec.ballad ? HF_RANGE_BALLAD : HF_RANGE;
  return { ...out, params: p, reasons: [...auto.reasons.filter((r) => r.key !== 'hfCut'), brightReason(dec.masterHfDb, R, b.depth)] };
}
const DARK_MAX = 3, DARK_AIM = 1.5, SRC_DARK = 1;

// Refit of the >5 kHz lift on the finished master (2026-12-02.9, おんなじ 「キンキンいってる」: the lift was solved before
// the bells / notches settled, the final master ended 2.8 dB brighter than measured then, 0.8 dB over the source, and
// the user picked the version with no lift). Only lowers the shelf, toward the aim the lift was made for.
export function trimLift(auto, m, spec) {
  const dec = auto.decisions || {}, aim = dec.liftAimDb, g = auto.params.highShelfDb, g0 = dec.liftBaseDb ?? 0;
  if (aim == null || !spec || g <= g0 || m.above5kDb <= aim + 0.3) return auto;
  const p = structuredClone(auto.params), over = m.above5kDb - aim, d1 = hfShift(spec, p.highHz, g, p.airDb);
  let lo = g0, hi = g;
  for (let i = 0; i < 30; i++) { const x = (lo + hi) / 2; if (d1 - hfShift(spec, p.highHz, x, p.airDb) > over) lo = x; else hi = x; }
  const n = +hi.toFixed(1);
  if (g - n < 0.2) return auto;
  p.highShelfDb = n;
  if (p.top12Db < 0) p.top12Db = +(p.top12Db * (n - g0) / (g - g0)).toFixed(1);
  const none = n <= 0.05, text = none
    ? tr(`仕上がりの 5 kHz 以上は持ち上げなくても元の音源に近い明るさ → 高域シェルフなし`, `The finished master is close to the source above 5 kHz without a lift → no high shelf`)
    : tr(`仕上がりで測り直すと 5 kHz 以上が明るすぎる → ${khz(p.highHz)} kHz 以上の持ち上げを ${sgn(n)} dB に`, `Re-measured on the finished master, above 5 kHz is too bright → ${khz(p.highHz)} kHz lift to ${sgn(n)} dB`);
  return { ...auto, params: p, reasons: [...auto.reasons.filter((r) => r.key !== 'hfLift'), { key: none ? 'highShelfDb' : 'hfLift', text }] };
}

// Kick guard (鳴動 E 「キックが痛い」, クリームソーダ E 「バスドラ少しパンチ強い」): the kick band's peak/RMS on the
// finished master must not exceed the source's (approved masters sat at or under it: 7.1 -> 6.7). x = Session.kickExcess
// (dB over the source). The punch attack comes down by twice the excess (it adds roughly half its dB to the crest).
export const KICK_TOL = 0.2;
// Also never over the reference range's top (2026-11-30 「キック強すぎ」): limit = min(source, range top) + KICK_TOL.
// The attack goes down by over / KICK_SOFT_EFF (into a negative attack when the kick is over the range), at most -KICK_SOFT_MAX.
export function tameKick(auto, x) {
  const dec = auto.decisions || {};
  const out = { ...auto, decisions: { ...dec, kickExcessDb: x } };
  const src = dec.srcKickCrestDb;
  if (src == null || !(x > -20)) return out;
  const mk = src + x, limit = Math.min(src, KICK_RANGE[1]) + KICK_TOL, over = mk - limit;
  out.decisions.masterKickCrestDb = +mk.toFixed(2);
  if (!(over > 0)) return out;
  const p = structuredClone(auto.params), p0 = p.punchDb;
  // a positive punch: back by twice the excess first (it adds roughly half its dB to the crest); below 0 only over the range
  let np = p0 > 0 ? Math.max(0, p0 - 2 * Math.max(0, mk - (src + KICK_TOL))) : p0;
  const rangeOver = mk - (KICK_RANGE[1] + KICK_TOL);
  if (rangeOver > 0) np = Math.min(np, (p0 > 0 ? 0 : p0) - rangeOver / KICK_SOFT_EFF);
  np = +Math.max(-KICK_SOFT_MAX, np).toFixed(1);
  if (Math.abs(np - p0) < 0.2) return out;
  p.punchDb = np;
  if (np <= 0) { p.tightDb = 0; p.lowGainDb = Math.min(0, p.lowGainDb); } else if (x > 1 && p.tightDb < 0) p.tightDb = +Math.min(0, p.tightDb + 0.5).toFixed(1);
  const text = rangeOver > 0
    ? tr(`仕上がりのキック（150 Hz 以下のピーク/RMS ${mk.toFixed(2)} dB）が基準の範囲の上限（${KICK_RANGE[1]} dB）を超えた → アタックを ${p0} → ${np} dB`,
      `The master's kick (below 150 Hz peak/RMS ${mk.toFixed(2)} dB) is over the reference range's top (${KICK_RANGE[1]} dB) → attack ${p0} → ${np} dB`)
    : tr(`キックの「頭」が元の音源より ${x.toFixed(1)} dB 強くなった → 痛くならないようアタック強調を ${p0} → ${np} dB`,
      `The kick hits ${x.toFixed(1)} dB harder than in the source → attack boost ${p0} → ${np} dB so it doesn't hurt`);
  return { ...out, params: p, reasons: [...auto.reasons, { key: 'kickGuard', text }] };
}


// Overall low/high balance of the finished master (「低音が強すぎる」, 2026-11-30): whole-song 20-250 Hz over 4-16 kHz
// (diagnose's lowHighRatioDb, measured again on the loudness-locked master). Over the reference range's top (P90 of
// 22 songs without hip-hop / ballads / city pop; ballads: P90 of the 9 ballad + city pop songs) by >= LH_TOL, and only
// when the source's lows themselves sit above the majors' median (a song that is merely dark is liftHigh's job), the
// low shelf goes down by the excess, at most LH_CAP. 808 / pitched sub: skipped (hip-hop's range is its own).
export const LH_TOP = 13.85, LH_TOP_BALLAD = 19.96, LH_TOL = 0.3, LH_CAP = 2;
export function tameLow(auto, lh, spec) {
  const dec = auto.decisions || {};
  const out = { ...auto, decisions: { ...dec, masterLowHighDb: lh == null ? null : +lh.toFixed(1) } };
  if (lh == null || !spec || dec.is808) return out;
  const top = dec.ballad ? LH_TOP_BALLAD : LH_TOP, over = lh - top;
  const bo = dec.bandOverDb || {}, ov = [bo['20-60'] ?? 0, bo['60-125'] ?? 0, bo['125-250'] ?? 0];
  if (!(over >= LH_TOL)) return out;
  if (!(Math.max(...ov) > 0)) {
    return { ...out, reasons: [...auto.reasons, { key: 'bassDb', text: tr(`仕上がりの低域/高域の比 ${lh.toFixed(1)} dB は基準の範囲の上限（${top} dB）を超えるが、低域そのものは一般的な楽曲の中央値以下 → 低域は下げない（高域の不足は高域シェルフ側で判断）`,
      `The master's low/high ratio ${lh.toFixed(1)} dB is over the reference range's top (${top} dB), but the lows themselves are not above the typical median → lows left as is (the highs are the high shelf's call)`) }] };
  }
  const p = structuredClone(auto.params), g0 = p.bassDb || 0;
  const hz = lowCorner(ov), want = Math.min(over, LH_CAP);
  let lo = -LH_CAP, hi = 0; // lowShift falls as g falls: find the cut that takes `want` dB off the ratio
  for (let i = 0; i < 30; i++) { const x = (lo + hi) / 2; if (lowShift(spec, hz, g0, x) < -want) lo = x; else hi = x; }
  const g = +((lo + hi) / 2).toFixed(1);
  if (g > -0.2) return out;
  p.bassHz = hz; p.bassDb = +(g0 + g).toFixed(1);
  out.decisions.lowCutDb = g;
  // 2026-12-07 (プリン: 20-60 Hz 3.4 dB under the majors' median, the 200 Hz shelf took another 1 dB off it): the cut is for
  // 60-250 Hz over the median; a sub already under it gets what the shelf takes at 40 Hz back (bell 40 Hz Q1.2, at most
  // +LH_CAP), when the low bell is free.
  let subBack = 0;
  if (ov[0] < 0 && !(p.lowDb > 0)) {
    const at40 = magDb(design('lowshelf', 44100, hz, 0.7071, p.bassDb), 40, 44100) - (g0 ? magDb(design('lowshelf', 44100, hz, 0.7071, g0), 40, 44100) : 0);
    subBack = +Math.min(LH_CAP, Math.max(0, -at40)).toFixed(1);
    if (subBack >= 0.3) { p.lowHz = 40; p.lowDb = subBack; out.decisions.subBackDb = subBack; }
  }
  const text = tr(`仕上がりの低域/高域の比（曲全体の 20–250 Hz と 4–16 kHz）${lh.toFixed(1)} dB が基準の範囲の上限（${top} dB）より ${over.toFixed(1)} dB 多い → ${hz} Hz 以下のシェルフを ${g} dB（最大 −${LH_CAP}）`,
    `The master's low/high ratio (whole song, 20–250 Hz over 4–16 kHz) ${lh.toFixed(1)} dB is ${over.toFixed(1)} dB over the reference range's top (${top} dB) → shelf below ${hz} Hz ${g} dB (at most −${LH_CAP})`)
    + (p.lowHz === 40 && p.lowDb === subBack && subBack >= 0.3 ? tr(`。20–60 Hz は中央値より ${(-ov[0]).toFixed(1)} dB 少ないので、40 Hz を +${subBack} dB 戻す`, `; 20–60 Hz is ${(-ov[0]).toFixed(1)} dB under the median, so +${subBack} dB back at 40 Hz`) : '');
  return { ...out, params: p, reasons: [...auto.reasons, { key: 'bassDb', text }] };
}
// Change (dB) in the 20-250 Hz over 4-16 kHz ratio of a spectrum when the low shelf at hz goes from g0 to g0 + g dB.
function lowShift(spec, hz, g0, g) {
  const fs = 44100, c0 = design('lowshelf', fs, hz, 0.7071, g0), c1 = design('lowshelf', fs, hz, 0.7071, g0 + g);
  const ratio = (c) => {
    let lo = 0, hi = 0;
    spec.hz.forEach((f, i) => { const e = 10 ** (spec.db[i] / 10) * mag2(c, f, fs); if (f >= 20 && f < 250) lo += e; else if (f >= 4000 && f < 16000) hi += e; });
    return 10 * Math.log10(lo / hi);
  };
  return ratio(c1) - ratio(c0);
}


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
// Change (dB) in the >cut share when a DynBand-style bell (1 + (g-1)·bandpass) sits at depth dB, statically.
function bellShift(spec, hz, q, depth, cut = 5000) {
  const fs = 44100, c = design('bandpass', fs, hz, q), g = 10 ** (-depth / 20);
  let a0 = 0, h0 = 0, a1 = 0, h1 = 0;
  spec.hz.forEach((f, i) => {
    const e = 10 ** (spec.db[i] / 10), [r, im] = resp(c, f, fs), x = 1 + (g - 1) * r, y = (g - 1) * im, e1 = e * (x * x + y * y);
    a0 += e; a1 += e1; if (f >= cut) { h0 += e; h1 += e1; }
  });
  return 10 * Math.log10(h1 / a1) - 10 * Math.log10(h0 / a0);
}
function resp(c, f, fs) {
  const w = 2 * Math.PI * f / fs, cs = Math.cos(w), sn = Math.sin(w), c2 = Math.cos(2 * w), s2 = Math.sin(2 * w);
  const nr = c.b0 + c.b1 * cs + c.b2 * c2, ni = -(c.b1 * sn + c.b2 * s2), dr = 1 + c.a1 * cs + c.a2 * c2, di = -(c.a1 * sn + c.a2 * s2), dd = dr * dr + di * di;
  return [(nr * dr + ni * di) / dd, (ni * dr - nr * di) / dd];
}
function mag2(c, f, fs) {
  const w = 2 * Math.PI * f / fs, cs = Math.cos(w), sn = Math.sin(w), c2 = Math.cos(2 * w), s2 = Math.sin(2 * w);
  const nr = c.b0 + c.b1 * cs + c.b2 * c2, ni = -(c.b1 * sn + c.b2 * s2);
  const dr = 1 + c.a1 * cs + c.a2 * c2, di = -(c.a1 * sn + c.a2 * s2);
  return (nr * nr + ni * ni) / (dr * dr + di * di);
}

// Shelf corners from the source's band deviations (dB vs the majors' median, loud 30 %).
// Low: o = [20-60, 60-125, 125-250] deviation in the shelf's direction (> 0 = what the shelf fixes); the corner sits at
// 0.8 x the top of the highest band carrying >= half of the largest one (48 / 100 / 200 Hz). Nothing to fix: 90 Hz.
export const LOW_CORNERS = [48, 100, 200], HIGH_CORNERS = [3000, 5000, 8000];
export function lowCorner(o) {
  const mx = Math.max(...o);
  if (!(mx > 0)) return 90;
  let k = 0; o.forEach((v, i) => { if (v >= 0.5 * mx) k = i; });
  return LOW_CORNERS[k];
}
// High: o = [2-4k, 4-8k, 8-16k] deviation (< 0 = short). The unbroken run of short bands from the top decides the
// corner: only 8-16k short -> 8 kHz, 4-16k -> 5 kHz, 2-16k -> 3 kHz. Top band not short: 4300 Hz as before.
export function highCorner(o) {
  let k = o.length;
  while (k > 0 && o[k - 1] < 0) k--;
  return k === o.length ? 4300 : HIGH_CORNERS[k];
}
const khz = (hz) => +(hz / 1000).toFixed(1);

function pct(a, p) {
  const s = [...a].sort((x, y) => x - y);
  return s[Math.min(s.length - 1, Math.max(0, Math.round(p / 100 * (s.length - 1))))];
}

// ---------------------------------------------------------------- preferences
// The user's typical deviation from the auto settings, learned per slider.
export const PREF_KEYS = ['bassDb', 'lowDb', 'mudDb', 'lowMidDb', 'outlineDb', 'pointDb', 'highShelfDb', 'airDb', 'punchDb', 'tightDb', 'lowGainDb', 'hfSoftDb', 'presenceDb',
  'glueDepth', 'colorDrive', 'spaceMix', 'width', 'monoHz', 'targetLufs'];

export function applyPrefs(params, prefs) {
  if (!prefs) return params;
  const p = structuredClone(params);
  for (const k of PREF_KEYS) if (prefs[k] && prefs[k].n > 0) {
    const v = +(p[k] + prefs[k].offset).toFixed(2);
    // offsets learned against the old preset moves (mud -1 always, bass shelf +1) only take back a move that is
    // still there: a learned "less mud cut" never boosts 280 Hz, a learned "less low shelf" never cuts it (2026-11-29)
    // (a learned "less punch" likewise never softens the attack below 0: punchDb < 0 only comes from the kick measurement)
    p[k] = k === 'mudDb' && prefs[k].offset > 0 ? Math.min(v, Math.max(p[k], 0)) : (k === 'bassDb' || k === 'punchDb') && prefs[k].offset < 0 ? Math.max(v, Math.min(p[k], 0)) : v;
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
