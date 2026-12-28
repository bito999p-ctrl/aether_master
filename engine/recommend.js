// Copyright (c) 2026 Sonografica. All rights reserved.
// Data for the redesigned screen (2026-12-05 UI mock, _uimock/index.html):
//  - recommendFixes(): the six "この曲へのおすすめ" rows, each with a recommended level (0 = not recommended,
//    1-3 = 弱/中/強) and a one-line reason a beginner can read.
//  - moduleSummaries(): one line per chain module (what it is doing now) and how hard it works (0-100 %),
//    for the collapsed rows of the processing chain.
import { MUD_RANGE } from './prescribe.js';
import { DRIFT_SEVERE } from './lowdrift.js';
import { tr } from './i18n.js';

export const REC_ITEMS = ['muddy', 'natural', 'kick', 'harsh', 'shimmer', 'drift'];
// genres where a hard kick is the point: the kick row is never recommended there
const KICK_GENRES = new Set(['edm', 'hiphop']);
const KICK_OVER_DB = 3, KICK_SHARE = 0.05;

const mm = (t) => `${Math.floor(t / 60)}:${String(Math.round(t % 60)).padStart(2, '0')}`;
const f1 = (v) => (+v).toFixed(1);

// -> [{ id, level, why }] in REC_ITEMS order (level 0 rows have why '')
export function recommendFixes(diag, dec, { genre = null, finished = false } = {}) {
  const out = Object.fromEntries(REC_ITEMS.map((id) => [id, { id, level: 0, why: '' }]));
  const put = (id, level, why) => { if (level > out[id].level) out[id] = { id, level, why }; };

  // こもり・にごり: low-mids over the reference range (the auto pass already cuts some; this goes further)
  if (dec.muddy && dec.lowMidOverPresDb != null) {
    const over = dec.lowMidOverPresDb - MUD_RANGE[1];
    put('muddy', over >= 2 ? 3 : over >= 1 ? 2 : 1,
      tr(`低中域（125〜500 Hz）が基準より ${f1(over)} dB 多く、こもって聞こえやすい`, `Low-mids (125–500 Hz) are ${f1(over)} dB over the reference and can sound muffled`));
  }
  // 自然に・つぶさない: a dense source, or a chorus that barely lifts (a limiter that would take too much is handled
  // by the auto pass itself: Session.autoMaster lowers the target, 2026-12-06)
  if (diag.crestDb < 9) {
    put('natural', 2, tr(`元の音源がすでに詰まっています（クレスト ${f1(diag.crestDb)} dB）。音圧を上げすぎると息苦しくなりやすい`, `The source is already dense (crest ${f1(diag.crestDb)} dB); more loudness easily sounds cramped`));
  } else if (dec.sectionSpreadDb < 3 && !dec.ballad) {
    put('natural', 1, tr(`A メロとサビの音量差が ${f1(dec.sectionSpreadDb)} dB しかなく、サビが盛り上がりにくい`, `Verse and chorus differ by only ${f1(dec.sectionSpreadDb)} dB, so the chorus may not lift`));
  }
  // キックを抑える: judged by how far the hits stick out, not by how many there are
  const k = diag.kickHits;
  if (k && k.hits.length && !KICK_GENRES.has(genre)) {
    const big = k.hits.filter(([, db]) => db >= KICK_OVER_DB), share = big.length / k.hits.length;
    if (share >= KICK_SHARE) {
      const top = big.reduce((a, b) => (b[1] > a[1] ? b : a));
      put('kick', dec.kickStrong ? 2 : 1,
        tr(`ふだんより ${KICK_OVER_DB} dB 以上強い一発が ${big.length} 回（全体の ${Math.round(share * 100)}%、最大 +${f1(top[1])} dB・${mm(top[0])}）。音圧が頭打ちになりやすい`,
          `${big.length} hits are ${KICK_OVER_DB} dB or more above the usual (${Math.round(share * 100)}%, max +${f1(top[1])} dB at ${mm(top[0])}); they cap the loudness`));
    }
  }
  // 耳に痛い・刺さる. The ring branch only when the auto pass found a resonance to cut: when every 2-5 kHz peak is a
  // song note it keeps them, and the button would only turn on the 8-9 kHz cuts the auto pass left off, which closes
  // the chorus up ("ambivalence", 2026-12-05)
  const resShare = Math.max(0, ...(diag.resonances || []).map((x) => x.share));
  if (dec.highGrowthDb >= 6) {
    put('harsh', dec.highGrowthDb >= 9 ? 2 : 1, tr(`サビで高い音が ${f1(dec.highGrowthDb)} dB 急に強くなります。大きめの音量で耳に痛くなりやすい`, `The highs jump ${f1(dec.highGrowthDb)} dB in the chorus; loud playback can hurt`));
  } else if (resShare >= 0.5 && (dec.resCutHz?.length ?? 1)) {
    put('harsh', 1, tr('耳につくキンとした響き（2〜5 kHz）が鳴り続けています', 'A piercing ring (2–5 kHz) keeps sounding'));
  }
  // シャリシャリ・ザラつき: a bright source (low/high balance under 10 dB)
  if (diag.lowHighRatioDb < 10) {
    put('shimmer', diag.lowHighRatioDb < 7 ? 2 : 1, finished ? tr(`仕上がりで高音が多め（低域との差 ${f1(diag.lowHighRatioDb)} dB）で、Suno 特有のシャリシャリ感が出やすい`, `The finished sound is bright (low/high gap ${f1(diag.lowHighRatioDb)} dB) and prone to Suno's fizz`)
      : tr(`元の音源に高音が多め（低域との差 ${f1(diag.lowHighRatioDb)} dB）で、Suno 特有のシャリシャリ感が出やすい`, `The source is bright (low/high gap ${f1(diag.lowHighRatioDb)} dB) and prone to Suno's fizz`));
  }
  // 後半の低音補正: only growth of existing lows; a newly entering low layer may be arranged, so never recommended
  const d = diag.lowDrift;
  if (d && d.severity >= DRIFT_SEVERE && !d.moves.some((v) => v.kind === 'new')) {
    const first = [...d.moves].sort((a, b) => a.t0 - b.t0)[0];
    put('drift', d.severity >= DRIFT_SEVERE * 3 ? 2 : 1, tr(`${mm(first.t0)} ごろから低音（${Math.round(first.lo)}〜${Math.round(first.hi)} Hz）が増えていきます`, `From about ${mm(first.t0)} the lows (${Math.round(first.lo)}–${Math.round(first.hi)} Hz) build up`));
  }
  return REC_ITEMS.map((id) => out[id]);
}

// おすすめ judged on the finished sound (Session.recheck, 2026-12-09: 「調整後の音で判断してる？」「トーンのオンオフで
// 変わるよね」). fin = { diag, dec } of the master for the settings as they are; levels = { id: level set now }.
// natural stays on the source (the limiter always lowers the master's crest). A problem still there in the finished
// sound → recommended one step over the level already set (at most 強); gone with a fix set → that level stays,
// marked solved; gone with nothing set → not recommended. Without fin (not measured yet): the source rows.
// -> [{ id, level, why, basis: 'source' | 'finished', solved? }]
export function finishedFixes(diag, dec, fin, levels = {}, { genre = null } = {}) {
  const src = recommendFixes(diag, dec, { genre });
  if (!fin) return src.map((r) => ({ ...r, basis: 'source' }));
  const m = recommendFixes(fin.diag, { ...dec, ...fin.dec }, { genre, finished: true });
  return src.map((s, i) => {
    if (s.id === 'natural') return { ...s, basis: 'source' };
    const f = m[i], cur = levels[s.id] || 0;
    if (f.level) return { id: s.id, level: cur ? Math.min(3, cur + 1) : f.level, basis: 'finished',
      why: f.why + (cur >= 3 ? tr('（強でもまだ残っています）', ' (still there at Strong)') : cur ? tr('（いまの設定でもまだ残っています）', ' (still there with the current setting)') : '') };
    if (cur && s.level) return { id: s.id, level: cur, basis: 'finished', solved: true, why: tr('仕上がりでは解消しています', 'Solved in the finished sound') };
    return { id: s.id, level: 0, why: '', basis: 'finished' };
  });
}

// -> { [moduleId]: { text, amount (0-100), measured } } for the params as they are now (switched-off modules: 0).
// fx = Session.moduleEffects(params): what each module really changes (band level, dB). With it, amount is the
// measured change: the 99th percentile of |change| over audible band x time cells, 3 dB = 100 % (a clearly
// audible move where it acts); loud: 6 LU of limiting = 100 %. Without fx (before the measurement is back)
// amount is a rough guess from the settings and measured is false.
const sgn = (v) => (v > 0 ? '+' : v < 0 ? '−' : '±') + f1(Math.abs(v));
const pct = (v, full) => Math.max(0, Math.min(100, Math.round((Math.abs(v) / full) * 100)));
export function moduleSummaries(p, { fx = null, glueGr = null, limGr = null } = {}) {
  const off = p.off || {}, s = {};
  const meas = (id) => (fx && fx[id] ? Math.round(Math.min(1, fx[id].p99 / 3) * 100) : null);
  const set = (id, text, amount) => {
    const m = meas(id), more = fx && fx[id] && fx[id].p99 >= 0.1 ? tr(`（実測 最大 約 ${f1(fx[id].p99)} dB）`, ` (measured: up to ~${f1(fx[id].p99)} dB)`) : fx && fx[id] ? tr('（実測 ほぼ変化なし）', ' (measured: almost no change)') : '';
    s[id] = { text: off[id] ? text : text + more, amount: off[id] ? 0 : m ?? amount, measured: m != null };
  };

  // the cymbal-attack softener (hfSoftDb) is switched with this module (chain.js effective())
  const bands = (p.dyn || []).filter((b) => b.on !== false), act = bands.filter((b) => b.depth > 0.05), soft = p.hfSoftDb || 0;
  const dynTxt = [act.length ? tr(`${act.length}/${bands.length} 帯域（最大 ${f1(Math.max(...act.map((b) => b.depth)))} dB）`, `${act.length}/${bands.length} bands (max ${f1(Math.max(...act.map((b) => b.depth)))} dB)`) : '',
    soft >= 0.1 ? tr(`金物丸め ${f1(soft)} dB`, `Metal soften ${f1(soft)} dB`) : ''].filter(Boolean).join(' / ');
  set('dyn', dynTxt || tr('作動している帯域なし', 'No band active'), pct(act.reduce((a, b) => a + b.depth, 0) + soft, 12));

  const tone = [['低域', 'Lows', p.lowDb], ['こもり', 'Mud', p.mudDb], ['低中域', 'Low-mids', p.lowMidDb],
    ['輪郭', 'Outline', p.outlineDb], ['とがり', 'Point', p.pointDb], ['低音', 'Bass', p.bassDb], ['高域', 'Highs', p.highShelfDb], ['エア', 'Air', p.airDb]]
    .filter(([, , v]) => v && Math.abs(v) >= 0.1);
  // the Tone switch also covers the low cut, the section cuts and the tone-line notches (chain.js effective())
  const toneTxt = tone.slice(0, 3).map(([ja, en, v]) => tr(`${ja} ${sgn(v)} dB`, `${en} ${sgn(v)} dB`));
  if ((p.hpfHz ?? 0) > 10) toneTxt.push(tr(`ローカット ${Math.round(p.hpfHz)} Hz`, `Low cut ${Math.round(p.hpfHz)} Hz`));
  if ((p.sections || []).length) toneTxt.push(tr(`区間カット ${p.sections.length}`, `${p.sections.length} section cut${p.sections.length > 1 ? 's' : ''}`));
  if ((p.notches || []).length) toneTxt.push(tr(`ノッチ ${p.notches.length}`, `${p.notches.length} notch${p.notches.length > 1 ? 'es' : ''}`));
  set('tone', toneTxt.length ? toneTxt.join(' / ') : tr('フラット', 'Flat'),
    pct(tone.reduce((a, [, , v]) => a + Math.abs(v), 0), 8));

  const eqs = [1, 2, 3, 4].filter((i) => Math.abs(p[`eq${i}Db`] || 0) >= 0.1);
  set('eq', eqs.length ? eqs.map((i) => `${p[`eq${i}Hz`] >= 1000 ? f1(p[`eq${i}Hz`] / 1000) + 'k' : Math.round(p[`eq${i}Hz`])} ${sgn(p[`eq${i}Db`])} dB`).join(' / ') : tr('すべて 0 dB', 'All bands at 0 dB'),
    pct(eqs.reduce((a, i) => a + Math.abs(p[`eq${i}Db`]), 0), 12));

  set('gloss', tr(`量 ${Math.round(p.glossMix ?? 0)}%`, `Amount ${Math.round(p.glossMix ?? 0)}%`), pct(p.glossMix ?? 0, 150));
  set('line', tr(`線の高さ ${sgn(p.lineDb ?? 0)} dB・量 ${Math.round(p.lineMix ?? 100)}%${p.lineMore ? '・全部' : ''}`, `Line ${sgn(p.lineDb ?? 0)} dB, amount ${Math.round(p.lineMix ?? 100)}%${p.lineMore ? ', every tone' : ''}`), pct(p.lineMix ?? 100, 100) * 0.4);
  set('drift', (p.driftMix ?? 0) > 0 ? tr(`量 ${Math.round(p.driftMix)}%`, `Amount ${Math.round(p.driftMix)}%`) : tr('補正なし', 'No correction'), pct(p.driftMix ?? 0, 100));
  set('kick', (p.kickMix ?? 0) > 0 ? tr(`量 ${Math.round(p.kickMix)}%`, `Amount ${Math.round(p.kickMix)}%`) : tr('抑えない', 'Off'), pct(p.kickMix ?? 0, 100));

  const punch = [['アタック', 'Attack', p.punchDb], ['締め', 'Tight', p.tightDb], ['低域', 'Low', p.lowGainDb]].filter(([, , v]) => v && Math.abs(v) >= 0.1);
  set('punch', punch.length ? punch.map(([ja, en, v]) => tr(`${ja} ${sgn(v)} dB`, `${en} ${sgn(v)} dB`)).join(' / ') : tr('変化なし', 'No change'),
    pct(punch.reduce((a, [, , v]) => a + Math.abs(v), 0), 8));

  set('glue', glueGr != null ? tr(`GR ${f1(glueGr)} dB`, `GR ${f1(glueGr)} dB`) : tr(`深さ ${f1(p.glueDepth ?? 0)} dB・${f1(p.glueRatio)}:1`, `Depth ${f1(p.glueDepth ?? 0)} dB, ${f1(p.glueRatio)}:1`),
    pct(glueGr ?? p.glueDepth ?? 0, 4));
  set('color', tr(`倍音 ${f1(p.colorDrive ?? 0)}・空間 ${f1(p.spaceMix ?? 0)}`, `Harmonics ${f1(p.colorDrive ?? 0)}, space ${f1(p.spaceMix ?? 0)}`),
    pct((p.colorDrive ?? 0) + (p.spaceMix ?? 0), 10));
  const mono = (p.monoHz ?? 0) > 0 ? tr(`低域モノ ${Math.round(p.monoHz)} Hz 以下`, `mono below ${Math.round(p.monoHz)} Hz`) : tr('低域モノなし', 'no low mono');
  set('stereo', tr(`広がり ${sgn(p.width ?? 0)}・${mono}`, `Width ${sgn(p.width ?? 0)}, ${mono}`), pct(p.width ?? 0, 10));
  s.loud = { text: tr(`目標 ${f1(p.targetLufs)} LUFS・TP ${f1(p.ceilingDb)} dB${limGr != null ? `・GR ${f1(limGr)} dB` : ''}`, `Target ${f1(p.targetLufs)} LUFS, TP ${f1(p.ceilingDb)} dB${limGr != null ? `, GR ${f1(limGr)} dB` : ''}`),
    amount: fx && fx.loud != null ? pct(fx.loud, 6) : pct(limGr ?? p.driveDb ?? 0, limGr != null ? 6 : 15), measured: !!(fx && fx.loud != null) };
  if (fx && fx.loud != null) s.loud.text += tr(`（実測 リミッターで ${f1(fx.loud)} LU 圧縮）`, ` (measured: limiter takes ${f1(fx.loud)} LU)`);
  return s;
}
