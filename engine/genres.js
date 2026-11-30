// Copyright (c) 2026 Sonografica. All rights reserved.
// Genre presets: a base layer on top of the auto prescription. Each genre has a target
// (loudness, low/high balance, width) and a character (fixed nudges). The tone and width
// moves are sized from the diagnosis, so a song that already has the genre's balance moves less.
// Returns deltas in the spice format (applied / undone with applyDeltas).
import { tr } from './i18n.js';

const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

// hint: what it does / use: when to pick it (shown in the pickers)
// lufs: target loudness / lh: target low÷high ratio (dB, diag.lowHighRatioDb; ~12.5 = neutral)
// lh from 35 reference songs measured with diagnose (2026-11-30, D:\AIDAWData\mastering\major_refs\aether_diag_2026-11.json):
// all 12.6 / band pop 12.2 / rock 11.9 / dense J-pop & anime 10.3-12.8 / ballad 14.8 / hip-hop 20.3 / city pop & R&B 13.7-21.7.
// lufs stays a design target (the references' file loudness, -15 to -5, is normalized by the streaming players).
export const GENRES = [
  { id: 'pop', label: tr('J-POP / ポップ', 'J-Pop / Pop'), hint: tr('歌を前に、明るく聴きやすく', 'Vocals forward, bright and easy to listen to'), use: tr('歌が埋もれて聴こえる時', 'When the vocals sound buried'), lufs: -10.5, lh: 12.5,
    d: { presenceDb: 1.5, airDb: 1, highShelfDb: 0.8, mudDb: -0.5, glueRatio: 0.15, width: 5 } },
  // added 2026-11-30 from the reference categories (lh = their measured median)
  { id: 'bandpop', label: tr('バンドポップ', 'Band pop'), hint: tr('歌とバンドを両方前に、明るく厚く', 'Vocals and band both up front, bright and full'), use: tr('歌とバンドがぶつかって聴こえる時', 'When the vocals and the band clash'), lufs: -10, lh: 12.2,
    d: { presenceDb: 1, outlineDb: 0.5, glueRatio: 0.3, punchDb: 1, colorDrive: 1, width: 6 } },
  // added 2026-11-30 from the reference categories (lh = their measured median)
  { id: 'densepop', label: tr('アイドル / 音数の多いJ-POP', 'Idol / dense J-Pop'), hint: tr('音が詰まっていても声を抜けさせ、派手に', 'Vocals cut through a busy track, flashy'), use: tr('音数が多くて声が埋もれる時', 'When a busy arrangement buries the vocals'), lufs: -9.5, lh: 10.5,
    d: { presenceDb: 1.5, airDb: 1, glueRatio: 0.4, punchDb: 1.5, width: 10, 'dyn:deess': 0.5, 'dyn:fizz': 0.5 } },
  { id: 'rock', label: tr('ロック', 'Rock'), hint: tr('倍音で太く熱く、中域に厚み', 'Thick, hot harmonics and a full midrange'), use: tr('音が薄い・軽く感じる時', 'When it sounds thin or light'), lufs: -10, lh: 12,
    // cymbal bite kept (lighter crash control), 9-10 kHz fizz caught deeper instead (あー！ / vow 2026-11: a narrow
    // 9 kHz cut made the band easier to listen to than a broad treble cut)
    d: { colorDrive: 3, mudDb: 0.8, presenceDb: 0.5, airDb: -0.5, glueRatio: 0.4, glueAttack: 15, punchDb: 1.5, width: 8, 'dyn:high': -1, 'dyn:fizz': 1.5 } },
  // added 2026-11-30 from the reference categories (lh = their measured median)
  { id: 'punk', label: tr('メロコア / パンク', 'Melodic punk'), hint: tr('ギターの壁を厚く、速いビートを潰さず', 'Thick wall of guitars, fast beats kept punchy'), use: tr('勢いが足りない・ギターが細い時', 'When it lacks drive or the guitars are thin'), lufs: -9.5, lh: 12.5,
    d: { colorDrive: 2.5, glueRatio: 0.3, glueAttack: 10, punchDb: 1.5, presenceDb: 1, airDb: -0.5, width: 10, 'dyn:fizz': 1.5 } },
  // 『閉店まぎわのクリームソーダ』 G (2026-11-25, 「ヨルシカは音が丸い、Sunoはとんがってる」): outline at 1.3 kHz instead of
  // 3 kHz, 3.8 kHz down, 160/280 Hz box cut, kick transient near 0, light crash control, light tape, a little room.
  { id: 'organic', label: tr('生音・バンド（丸い音）', 'Live band (round)'), hint: tr('とがりを取って丸く、部屋で鳴るバンドの音に', 'Takes the point off: a round band playing in a room'), use: tr('Suno のバンド曲がとんがって・作り物っぽく聞こえる時', 'When a Suno band song sounds pointy or artificial'), lufs: -11.5, lh: 12.5,
    d: { outlineDb: 0.7, pointDb: -1, lowMidDb: -1, mudDb: -1, punchDb: -3.5, tightDb: 1, 'dyn:high': -2, highShelfDb: -0.5, colorDrive: -0.5, spaceMix: 1.5, glueRatio: -0.5 } },
  { id: 'edm', label: tr('EDM / ダンス', 'EDM / Dance'), hint: tr('キックと低音を強く、左右に広く', 'Strong kick and bass, wide stereo'), use: tr('ノリや迫力が足りない時', 'When it lacks groove or impact'), lufs: -9, lh: 16,
    d: { punchDb: 3, lowGainDb: 1, width: 20, monoHz: 30, airDb: 1.5, glueRatio: 0.4, spaceMix: -1, limRelease: -20 } },
  { id: 'hiphop', label: tr('ヒップホップ / トラップ', 'Hip-hop / Trap'), hint: tr('低音を太く、声を近く', 'Fat low end, close vocals'), use: tr('低音が物足りない時', 'When the bass feels weak'), lufs: -9.5, lh: 19.5,
    d: { punchDb: 2, lowDb: 1.5, presenceDb: 1.5, monoHz: 40, width: -10, airDb: -0.5, spaceMix: -1.5, 'dyn:deess': 1 } },
  // added 2026-11-30 from the reference categories (lh = their measured median)
  { id: 'citypop', label: tr('シティポップ / R&B', 'City pop / R&B'), hint: tr('低音を温かく、声を近く、詰めすぎない', 'Warm low end, close vocals, not squeezed'), use: tr('冷たい・せわしなく感じる時', 'When it feels cold or restless'), lufs: -11, lh: 15,
    d: { colorDrive: 1.5, glueRatio: 0.2, glueAttack: 20, spaceMix: 1.5, airDb: 0.5, punchDb: -1, presenceDb: 0.5, 'dyn:high': -1 } },
  { id: 'anison', label: tr('アニソン / ボカロ', 'Anime / Vocaloid'), hint: tr('高域をきらびやかに、華やかに', 'Sparkling, glamorous highs'), use: tr('こもって聴こえる時', 'When it sounds muffled'), lufs: -9.5, lh: 11.5,
    d: { presenceDb: 1.5, airDb: 2, highShelfDb: 1, glueRatio: 0.4, width: 12, colorDrive: 1, 'dyn:fizz': 1 } },
  { id: 'ballad', label: tr('バラード', 'Ballad'), hint: tr('余韻を豊かに、抑揚を残す', 'Rich tails, dynamics kept'), use: tr('詰まって息苦しく感じる時', 'When it feels cramped and breathless'), lufs: -13, lh: 14.5,
    d: { glueRatio: -0.2, spaceMix: 4, spaceDecay: 0.8, punchDb: -2, limRelease: 80, presenceDb: 1, airDb: 0.5, colorDrive: -1 } },
  { id: 'acoustic', label: tr('アコースティック / ジャズ', 'Acoustic / Jazz'), hint: tr('加工感を抑えて自然に', 'Natural, little processing'), use: tr('音がきつい・作り物っぽい時', 'When it sounds harsh or artificial'), lufs: -14, lh: 11,
    d: { glueRatio: -0.25, colorDrive: -2, spaceMix: 3, punchDb: -2, tightDb: 1, mudDb: 0.5, airDb: 1, width: 8 } },
  { id: 'lofi', label: tr('Lo-fi / チル', 'Lo-fi / Chill'), hint: tr('高域を丸く、温かく', 'Rounded, warm highs'), use: tr('シャリシャリして耳が痛い時', 'When the fizzy highs hurt'), lufs: -12, lh: 15,
    d: { highShelfDb: -3, airDb: -3, colorDrive: 4, mudDb: 1, width: -20, spaceMix: 2, punchDb: -1.5, glueRatio: 0.3 } },
];

// Best guess from the diagnosis (shown as ★ 推定)
export function guessGenre(diag, dec) {
  if (dec.is808) return 'hiphop';
  if (dec.ballad) return 'ballad';
  if (dec.bpm >= 118 && diag.lowHighRatioDb >= 14 && !dec.sparseDrums) return 'edm';
  if (dec.sparseDrums && diag.crestDb >= 13) return 'acoustic';
  if (dec.dense && diag.lowHighRatioDb < 11.5) return 'densepop'; // packed and bright like the dense J-pop references (median lh 10.3)
  return 'pop';
}

// ctx = { diag, dec, p (current params) } -> { deltas, notes }
export function genreDeltas(g, { diag, dec, p }) {
  const out = { ...g.d }, notes = [];
  const add = (k, v) => { out[k] = +((out[k] || 0) + v).toFixed(2); };

  // tone: move toward the genre's low/high balance, sized by how far the song is from it
  const e = g.lh - diag.lowHighRatioDb;
  if (Math.abs(e) >= 1) {
    add('bassDb', clamp(0.45 * e, -3, 3));
    add('highShelfDb', clamp(-0.35 * e, -2.5, 2.5));
    notes.push(e > 0 ? tr(`この曲は${g.label}の目安より高域寄り → 低域を足して高域を少し抑える`, `Brighter than the ${g.label} reference → more lows, slightly fewer highs`)
      : tr(`この曲は${g.label}の目安より低域寄り → 低域を控えて高域を少し足す`, `Heavier than the ${g.label} reference → fewer lows, slightly more highs`));
  } else notes.push(tr(`低域と高域のバランスはすでに${g.label}の目安どおり → 音色はほぼそのまま`, `Low/high balance already matches ${g.label} → tone left almost as is`));

  // loudness: a very dynamic source is not pushed all the way to a loud genre's target
  let lufs = g.lufs;
  if (diag.crestDb >= 15 && lufs > -11) { lufs = -11; notes.push(tr('抑揚がとても大きい曲なので、音圧は -11 LUFS までに留める（潰れ防止）', 'Very dynamic song, so loudness stops at -11 LUFS (to avoid squashing)')); }
  add('targetLufs', lufs - p.targetLufs);
  // dense source: additive character (tape, room, kick) at half strength so it stays clear
  if (dec.dense) for (const k of ['colorDrive', 'spaceMix', 'punchDb']) if (out[k] > 0) out[k] = +(out[k] / 2).toFixed(2);

  // width: less for an already-wide song, more for a narrow one
  if (out.width > 0) {
    if (diag.highSideDb > -4) { out.width = +(out.width / 2).toFixed(1); notes.push(tr('すでにステレオが広いので、広げ幅は半分', 'Already wide, so widening is halved')); }
    else if (diag.highSideDb < -12) { out.width = +(out.width * 1.5).toFixed(1); notes.push(tr('ステレオが狭めなので、少し多めに広げる', 'Fairly narrow, so it is widened a little more')); }
  }
  // punch: sparse drums have little attack to shape
  if (out.punchDb > 0 && dec.sparseDrums) { out.punchDb = +(out.punchDb / 2).toFixed(1); notes.push(tr('ドラムが少ない曲なので、パンチは控えめ', 'Few drums, so punch is kept light')); }
  return { deltas: out, notes };
}
