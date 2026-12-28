// UI: decode -> worker (analyze / auto / loudness lock / export) + worklet (live preview).
import { learnPrefs } from './engine/prescribe.js';
import { GROUPS, DYN_ROWS } from './engine/controls.js';
import { moduleSummaries, finishedFixes, REC_ITEMS } from './engine/recommend.js';
import { MasterChain, DEFAULTS } from './engine/chain.js';
import { Spectrum } from './spectrum.js';
import { EqGraph, BAND_COL } from './eqgraph.js';
import { AXES, FIXES, MAX_LEVEL, recommend, applyDeltas, describe, stepEffect } from './engine/spices.js';
import { GENRES, guessGenre, genreDeltas } from './engine/genres.js';
import { ENGINE_VERSION } from './engine/version.js';
import { LANG, tr, setLang } from './engine/i18n.js';

const FS = 44100;
const $ = (id) => document.getElementById(id);
$('engineVer').textContent = tr(`エンジン ${ENGINE_VERSION}`, `Engine ${ENGINE_VERSION}`);
translateStatic();

const SLIDER_KEYS = [['', DYN_ROWS], ...GROUPS].flatMap(([, rows]) => rows.map((r) => r[0]));

const store = {
  get(k, d) { try { return JSON.parse(localStorage.getItem(k)) ?? d; } catch { return d; } },
  set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch { /* private mode */ } },
};

let ctx, node, worker, spec;
const eqChain = new MasterChain(FS); // main-thread copy, only for drawing the EQ curve
let fileName = 'master', duration = 0;
let diag, rawAuto, lastAuto, start, cur;
let playing = false, bypass = false;
const rows = {}; // key -> {row, input, val}

// ------------------------------------------------------------------ setup
async function ensureAudio() {
  if (ctx) return;
  ctx = new AudioContext({ sampleRate: FS });
  await ctx.audioWorklet.addModule(new URL('./worklet.js', import.meta.url));
  node = new AudioWorkletNode(ctx, 'master-processor', { numberOfInputs: 0, outputChannelCount: [2] });
  node.connect(ctx.destination);
  spec = new Spectrum($('spec'), ctx, node);
  node.port.onmessage = (e) => e.data.type === 'meter' && onMeter(e.data);
  worker = new Worker(new URL(`./worker.js?lang=${LANG}`, import.meta.url), { type: 'module' });
  worker.onmessage = (e) => onWorker(e.data);
}

async function loadFile(file) {
  await ensureAudio();
  setReady(false); // no playback until analysis is done (otherwise the raw file sounds like the master)
  fileName = file.name.replace(/\.[^.]+$/, '');
  status(tr(`読み込み中: ${file.name}`, `Loading: ${file.name}`));
  // the copies are handed over (transferred), not cloned: iPhone Safari reloads the page when one tab holds too many
  // copies of the song (2026-12-05)
  let buf = await ctx.decodeAudioData(await file.arrayBuffer());
  const ch = (c) => buf.getChannelData(Math.min(c, buf.numberOfChannels - 1)).slice();
  duration = buf.duration;
  let L = ch(0), R = ch(1);
  node.port.postMessage({ type: 'load', L, R }, [L.buffer, R.buffer]);
  L = ch(0); R = ch(1); buf = null;
  worker.postMessage({ type: 'load', L, R, fs: FS, prefs: store.get('am5.prefs', {}) }, [L.buffer, R.buffer]);
  status(tr('解析中…', 'Analysing…'));
  busy(tr('解析中…', 'Analysing…'));
}

// ------------------------------------------------------------------ worker
let solveBusy = false, solveQueued = false, solveTimer = 0, exportFormat = '';
function onWorker(m) {
  if (m.type === 'progress') { progress(m.f); busy(m.text ? `${m.text}…` : m.stage === tr('ラウドネス', 'Loudness') ? tr('ラウドネスを合わせています…', 'Matching loudness…') : `${m.stage}${tr('中…', '…')}`, m.f); return status(`${m.stage} ${Math.round(m.f * 100)}%`); }
  if (m.type === 'error') { console.error(m.message); status(tr('エラー: ', 'Error: ') + m.message.split('\n')[0]); solveBusy = false; busy(null); return; }
  if (m.type === 'line') return node.port.postMessage({ type: 'swap', L: m.L, R: m.R }, [m.L.buffer, m.R.buffer]); // the source after the smooth line: what the preview plays
  if (m.type === 'analyzed') {
    diag = m.diag; lastAuto = m.auto; rawAuto = m.auto.params; start = { ...m.params, off: {} }; // late low end: on when the auto pass found a clear case; otherwise the standard strength waits behind the switch
    if (!(start.driftMix > 0)) Object.assign(start, { driftMix: 100, off: { drift: true } });
    if (!(start.kickMix > 0)) { start.kickMix = 60; start.off = { ...start.off, kick: true }; } // kick control: always there, off until the user wants it
    driftRep = null; driftKey = '';
    fin = null; finKey = ''; finWant = '';
    cur = structuredClone(start); solvedAt = targetKey();
    spiceLv = {}; spiceStack = {}; genre = null; history = []; $('undo').disabled = true;
    buildUI(m.auto); renderSpices(); spiceMsg('');
    spec.setLtas(m.ltas);
    pushParams();
    for (const id of ['main', 'transport', 'viz', 'expGroup', 'presetWrap']) $(id).classList.remove('hidden');
    $('drop').classList.add('hidden');
    setReady(true);
    busy(null);
    status(`${fileName} — ${tr('準備完了', 'ready')}`);
    askDrift();
  } else if (m.type === 'effects') {
    fxBusy = false; busy(null); $('measureFx').disabled = false;
    if (m.key === fxKeyOf()) { lastFx = m.fx; fxKey = m.key; status(`${fileName} — ${tr('効き量を実測しました', 'effects measured')}`); }
    showSums();
  } else if (m.type === 'rechecked') {
    finBusy = false;
    if (m.key === finWant) { fin = m.fin; finKey = m.key; }
    renderFixCard();
    if (fxKeyOf() !== finKey) scheduleRecheck(300);
  } else if (m.type === 'drift') {
    if (m.key === driftKey) { driftRep = m.rep; showDrift(); }
  } else if (m.type === 'solved') {
    solveBusy = false;
    cur.driveDb = m.params.driveDb;
    sendBypass(); // target may have changed: keep the matched A/B level in step
    spec.setLtas(m.ltas);
    cur.punchMakeupDb = m.params.punchMakeupDb;
    cur.glueThr = m.params.glueThr; // the glue amount is solved into a threshold: without this the slider did nothing
    for (const d of cur.dyn) { const s = m.params.dyn.find((x) => x.id === d.id); if (s) d.thr = s.thr; }
    pushParams();
    askDrift();
    if (solveQueued) { solveQueued = false; sendSolve(); } else {
      $('solving').textContent = ''; busy(null);
      // the target is past what the limiter can reach on this song (drive at its 24 dB stop, 2026-12-05)
      status(m.reach ? `${fileName} — ${tr(`この曲の上限は約 ${m.reach.lufs} LUFS（目標 ${cur.targetLufs} には届きません）`,
        `This song tops out near ${m.reach.lufs} LUFS (target ${cur.targetLufs} out of reach)`)}`
        : `${fileName} — ${tr('準備完了', 'ready')}`);
    }
  } else if (m.type === 'rendered') {
    $('qc').textContent = `${tr('書き出し', 'Exported')}: ${m.fs / 1000} kHz / ${m.qc.lufs} LUFS / ${m.qc.truePeakDb} dBTP`;
    busy(null);
    saveExport(m.L, m.R, exportFormat, m.fs);
    status(`${fileName} — ${tr('書き出し完了', 'export done')}`);
  }
}
function requestSolve() {
  clearTimeout(solveTimer);
  $('solving').textContent = tr('調整中…', 'Adjusting…');
  busy(tr('調整中…', 'Adjusting…'));
  solveTimer = setTimeout(() => (solveBusy ? (solveQueued = true) : sendSolve()), 300);
}
// the loudness target itself always re-solves the limiter drive; the lock only decides
// whether other edits are followed back to the target
let solvedAt = '';
const targetKey = () => `${cur.targetLufs}|${cur.ceilingDb}`;
function sendSolve() {
  solveBusy = true;
  const lock = $('lock').checked || targetKey() !== solvedAt;
  solvedAt = targetKey();
  $('solving').textContent = lock ? tr('ラウドネス合わせ中…', 'Matching loudness…') : tr('調整中…', 'Adjusting…');
  busy($('solving').textContent);
  worker.postMessage({ type: 'solve', params: cur, lockLoudness: lock });
}
function pushParams() {
  node.port.postMessage({ type: 'params', params: cur });
  eqChain.setParams(cur);
  spec.setEq((f) => eqChain.staticGainAt(f));
  showSums();
  scheduleRecheck();
}

// ------------------------------------------------------------------ transport / A-B
let ready = false;
function setReady(on) {
  ready = on;
  if (!on) setPlaying(false);
  $('play').disabled = $('ab').disabled = !on;
  document.body.classList.toggle('busy', !on);
}
function setPlaying(on) {
  if (on && !ready) return;
  playing = on;
  if (on) ctx.resume();
  node.port.postMessage({ type: on ? 'play' : 'pause' });
  $('play').classList.toggle('on', on);
}
// A/B: the untouched source. With the loudness lock on it plays at the master's target loudness
// (source integrated LUFS -> target), so only the tone differs; with the lock off, at its original level.
const abMatched = () => !!($('lock').checked && diag && cur);
function sendBypass() {
  const gainDb = abMatched() ? cur.targetLufs - diag.lufs : 0;
  node.port.postMessage({ type: 'bypass', on: bypass, gainDb });
}
function toggleAB() {
  bypass = !bypass;
  $('ab').classList.toggle('ab-on', bypass);
  spec.bypass = bypass;
  $('mBig').classList.toggle('b', bypass);
  sendBypass();
}

const fmtT = (s) => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, '0')}`;
let seeking = false;
function onMeter(m) {
  if (!seeking && duration) {
    $('pos').value = m.pos / duration; $('pos').style.setProperty('--p', (100 * m.pos / duration).toFixed(2) + '%');
    $('time').textContent = `${fmtT(m.pos)} / ${fmtT(duration)}`;
  }
  const db = (v) => (v <= -69 ? '-inf' : v.toFixed(1));
  const gr = (v) => (Math.abs(v) < 0.05 ? '0.0' : (-Math.abs(v)).toFixed(1));
  const pct = (v, range) => Math.max(0, Math.min(100, (100 * v) / range)) + '%';
  $('mS').textContent = db(m.shortTerm);
  $('mM').textContent = db(m.momentary);
  $('mP').textContent = db(m.peakDb);
  $('mP').style.color = m.peakDb > -0.5 ? 'var(--red)' : '';
  $('bP').style.width = pct(m.peakDb + 30, 30);
  $('mG').textContent = gr(m.glue); $('bG').style.width = pct(Math.abs(m.glue), 8);
  $('mL').textContent = gr(m.limiter); $('bL').style.width = pct(Math.abs(m.limiter), 8);
  $('mTarget').textContent = bypass ? (abMatched() ? tr('原音（音量をそろえて再生中）', 'Original (loudness-matched)') : tr('原音を再生中', 'Playing original')) : `${tr('目標', 'Target')} ${cur.targetLufs.toFixed(1)} LUFS`;
  (cur?.dyn || []).forEach((d, i) => {
    const el = rows['dyn:' + d.id]?.gr; if (!el) return;
    el.firstChild.style.width = pct(m.dyn[i], 6); el.title = m.dyn[i] > 0.05 ? `${tr('今', 'Now')} -${m.dyn[i].toFixed(1)} dB` : '';
  });
  for (const [k, v] of [['glue', m.glue], ['kick', m.kick || 0], ['limiter', m.limiter]]) {
    const mm = modMeters[k]; if (!mm) continue;
    mm.bar.style.width = pct(Math.abs(v), 8); mm.val.textContent = gr(v);
  }
}

// ------------------------------------------------------------------ UI
// processing toast (bottom-left): text while busy, null hides it; f = 0..1 adds a percentage
function busy(t, f) {
  const el = $('busy');
  if (t == null) { el.classList.remove('on'); return; }
  el.querySelector('.bt').textContent = t;
  el.querySelector('.bp').textContent = f == null ? '' : `${Math.round(f * 100)}%`;
  el.querySelector('.bar').style.width = f == null ? '0' : `${Math.round(f * 100)}%`;
  el.classList.add('on');
}
function status(t) { $('status').textContent = t; $('status').parentElement.title = t; if (!/%$/.test(t)) progress(null); }
function progress(f) { $('prog').style.width = f == null ? '0' : `${Math.round(f * 100)}%`; }

// ------------------------------------------------------------------ detail rack
// Each module is a card with its own colour, a live meter where there is one, and a reset.
const MODS = {
  dyn: { id: 'dyn', color: '#ff6b9a', sub: tr('大きい瞬間だけ効くEQと、金物の立ち上がり丸め。赤いバーが今効いている量', 'EQ that acts only at loud moments, plus the cymbal attack softener. The red bar shows how much it is working now') },
  [tr('トーン', 'Tone')]: { id: 'tone', color: '#62d98b', sub: tr('曲全体の音色（常にかかるEQ、輪郭の持ち上げ込み）', 'Overall tone (always-on EQ, outline lift included)'),
    hint: tr('ON：メジャーに寄せる ／ OFF：原曲を活かす', 'ON: toward the majors / OFF: keep the source') },
  [tr('手動EQ（特定の帯域を削る・足す）', 'Manual EQ (cut or boost a band)')]: { id: 'eq', title: tr('手動EQ', 'Manual EQ'), color: '#c58bff', sub: tr('特定の帯域をピンポイントで削る・足す', 'Cut or boost a specific band precisely'), wide: true },
  [tr('後半の低音補正', 'Late low-end control')]: { id: 'drift', title: tr('後半の低音補正', 'Late low-end control'), color: '#ffc38a', wide: true, sub: tr('後半で低音だけが大きくなる曲の、増えた低音だけを下げる。スイッチの ON / OFF で聴き比べ', 'Takes down only the lows that grow late in the song. Compare with the switch') },
  [tr('磨き上げ（高域のざらつきをならす）', 'Polish (smooths a grainy top)')]: { id: 'gloss', title: tr('磨き上げ', 'Polish'), color: '#e6b8ff', sub: tr('配信・生成音源の高域のざらつき（チリチリ・シュワシュワ）を周波数ごとにならし、なめらかにする。音の明るさは変えない（反映に十数秒）', 'Evens out the grainy, chirpy top of streamed or AI-generated audio, bin by bin, for a smoother, glossier sound. Does not change the brightness (takes some seconds)') },
  [tr('シャリシャリ取り（なめらかな線）', 'Tone-line cleaner (smooth line)')]: { id: 'line', title: tr('シャリシャリ取り', 'Tone-line cleaner'), color: '#9fd0ff', sub: tr('8〜16k のキンキンした細い音だけを、なめらかな線まで削る（反映に十数秒）', 'Cuts only the shrill thin tones at 8-16 kHz down to a smooth line (takes some seconds)') },
  [tr('キックを抑える', 'Kick control')]: { id: 'kick', title: tr('キックを抑える', 'Kick control'), color: '#ff9f7a', wide: true, meter: 'kick', sub: tr('強すぎるキックだけを下げる。スイッチの ON / OFF で聴き比べ', 'Takes down only the kicks that are too strong. Compare with the ON / OFF switch') },
  [tr('パンチ', 'Punch')]: { id: 'punch', color: '#ff8a5b', sub: tr('キックとベースの立ち上がり', 'Attack of kick and bass') },
  [tr('グルー', 'Glue')]: { id: 'glue', color: '#58c4ff', sub: tr('全体をまとめるコンプ', 'Compressor that glues the mix together'), meter: 'glue' },
  [tr('カラー／空間', 'Colour / Space')]: { id: 'color', color: '#f6d365', sub: tr('テープの温かさと響き', 'Tape warmth and room') },
  [tr('ステレオ', 'Stereo')]: { id: 'stereo', color: '#7ee0d0', sub: tr('広がりと真ん中の存在感', 'Width and centre presence') },
  [tr('ラウドネス', 'Loudness')]: { sum: 'loud', color: '#ffb03b', sub: tr('目標の音量に合わせるリミッター', 'Limiter that reaches the target loudness'), meter: 'limiter' },
};
const modMeters = {}; // 'glue' | 'limiter' -> { bar, val }
const mods = []; // built modules, for power / dirty refresh
let eqGraph = null;

function makeModule(parent, meta, fallbackTitle) {
  const el = document.createElement('section');
  el.className = 'mod' + (meta.wide ? ' wide' : '');
  el.style.setProperty('--mc', meta.color);
  el.innerHTML = `<header>${meta.id ? `<button class="pwr" role="switch" title="${tr('このモジュールをON／OFF（OFFで素通し）', 'Turn this module on/off (off = bypass)')}"></button>` : '<i class="led"></i>'}<div class="mt"><b>${meta.title || fallbackTitle}${meta.hint ? `<em class="mhint">${meta.hint}</em>` : ''}</b><small>${meta.sub}</small></div>`
    + (meta.meter ? '<div class="mm"><span class="k">GR</span><span class="bar"><i></i></span><span class="v">0.0</span></div>' : '')
    + `<button class="mreset" title="${tr('このモジュールをオートに戻す', 'Reset this module to auto')}">↺ ${tr('オート', 'Auto')}</button></header><div class="mbody"></div>`;
  parent.append(el);
  el.querySelector('.mt').append(Object.assign(document.createElement('div'), { className: 'msum', innerHTML: '<span class="sbar"><i></i></span><span class="sv"></span><span class="st"></span>' }));
  const mod = { el, body: el.querySelector('.mbody'), rows: [], id: meta.id, sum: meta.sum || meta.id };
  mods.push(mod);
  if (meta.id) el.querySelector('.pwr').onclick = () => { snapshot(); setOff(meta.id, !cur.off?.[meta.id]); };
  el.querySelector('header').addEventListener('click', (e) => { if (!e.target.closest('button, input, a')) el.classList.toggle('mopen'); });
  if (meta.meter) modMeters[meta.meter] = { bar: el.querySelector('.mm i'), val: el.querySelector('.mm .v') };
  el.querySelector('.mreset').onclick = () => {
    snapshot();
    for (const r of mod.rows) { r.set(r.autoVal); if (r.dyn) r.dyn.on = r.autoOn; }
    if (mod.id && cur.off) { if (start.off?.[mod.id]) cur.off[mod.id] = true; else delete cur.off[mod.id]; }
    refreshUI(); pushParams(); requestSolve();
  };
  return mod;
}
const updMod = (mod) => {
  const off = !!(mod.id && cur.off?.[mod.id]);
  mod.el.classList.toggle('bypassed', off);
  if (mod.id === 'drift' && driftMod === mod) showDrift();
  if (mod.id === 'kick' && kickMod === mod) showKick();
  mod.el.classList.toggle('dirty', off !== !!(mod.id && start.off?.[mod.id]) || mod.rows.some((r) => r.row.classList.contains('changed')));
};
// switch modules off (bypass) / on; values are kept, the engine just runs them flat
function setOff(ids, off) {
  cur.off = { ...cur.off };
  for (const id of [].concat(ids)) { if (off) cur.off[id] = true; else delete cur.off[id]; }
  refreshUI(); renderSpices(); pushParams(); requestSolve();
}
const MOD_IDS = ['tone', 'eq', 'gloss', 'line', 'drift', 'kick', 'dyn', 'punch', 'glue', 'color', 'stereo'];

// A fader: label / value on top, a track filled from 0 (or the minimum) with a tick at the auto value.
// log: frequency faders move on a log scale (input position 0..1000)
// why: the auto pass moved this fader off its neutral value (label in cyan, the reasons in the tooltip)
function fader(mod, key, label, min, max, step, unit, get, set, autoVal, { log, dyn, parent, why } = {}) {
  const toPos = (v) => (log ? Math.round(1000 * Math.log(v / min) / Math.log(max / min)) : v);
  const fromPos = (x) => (log ? Math.round(min * Math.pow(max / min, x / 1000)) : x);
  const frac = (v) => Math.min(1, Math.max(0, (toPos(v) - toPos(min)) / (toPos(max) - toPos(min))));
  const zero = !log && min < 0 && max > 0 ? frac(0) : 0;
  const onOff = !min && max === 1 && step === 1 && ((v) => (v ? tr('オン', 'On') : tr('オフ', 'Off'))); // a switch, not an amount
  const autoTxt = onOff ? onOff(autoVal) : `${+(+autoVal).toFixed(2)}${unit}`;
  const row = document.createElement('div'); row.className = 'fd' + (why ? ' auto' : '');
  const top = document.createElement('div'); top.className = 'fd-top';
  let cb = null, gr = null;
  if (dyn) {
    cb = Object.assign(document.createElement('input'), { type: 'checkbox', className: 'sw', checked: dyn.on, title: tr('オン／オフ', 'On / off') });
    cb.onchange = () => { snapshot(); dyn.on = cb.checked; show(); pushParams(); requestSolve(); };
    top.append(cb);
  }
  const lab = Object.assign(document.createElement('span'), { className: 'l', textContent: label, title: tr(`${label}（ダブルクリックでオートに戻す）`, `${label} (double-click to reset to auto)`) + (why ? '\n\n' + tr('自動設定で変更: ', 'Set by the auto pass: ') + why : '') });
  top.append(lab);
  if (dyn) { gr = document.createElement('span'); gr.className = 'grb'; gr.innerHTML = '<i></i>'; top.append(gr); }
  const reset = Object.assign(document.createElement('button'), { className: 'rs', textContent: '↺', title: tr(`オートに戻す（${autoTxt}）`, `Reset to auto (${autoTxt})`) });
  const val = document.createElement('span'); val.className = 'val';
  top.append(reset, val);
  const trk = document.createElement('div'); trk.className = 'fd-trk';
  const input = Object.assign(document.createElement('input'), { type: 'range', min: toPos(min), max: toPos(max), step: log ? 1 : step, value: toPos(get()) });
  const tick = document.createElement('i'); tick.className = 'tick';
  trk.append(input, tick);
  row.append(top, trk);
  const fmtV = (v) => {
    if (onOff) return onOff(v);
    const s = +(+v).toFixed(step < 0.1 ? 2 : step < 1 ? 1 : 0);
    return `${zero > 0 && s > 0 ? '+' : ''}${s}${unit ? ' ' + unit : ''}`;
  };
  const r = { row, input, get, set, toPos, autoVal, dyn, autoOn: dyn ? start.dyn.find((x) => x.id === dyn.id)?.on ?? true : true, gr, cb };
  const show = () => {
    const v = get(), p = frac(v);
    val.textContent = fmtV(v);
    input.style.setProperty('--a', Math.min(zero, p)); input.style.setProperty('--b', Math.max(zero, p));
    tick.style.setProperty('--t', frac(autoVal));
    row.classList.toggle('changed', Math.abs(v - autoVal) > 1e-6 || (!!dyn && dyn.on !== r.autoOn));
    row.classList.toggle('off', !!dyn && !dyn.on);
    updMod(mod);
  };
  r.show = show;
  const toAuto = () => { snapshot(); set(autoVal); if (dyn) { dyn.on = r.autoOn; cb.checked = dyn.on; } input.value = toPos(autoVal); show(); pushParams(); requestSolve(); };
  input.addEventListener('pointerdown', snapshot);
  input.addEventListener('keydown', snapshot);
  input.oninput = () => { set(fromPos(+input.value)); show(); pushParams(); requestSolve(); };
  reset.onclick = toAuto; lab.ondblclick = toAuto;
  (parent || mod.body).append(row);
  rows[key] = r; mod.rows.push(r);
  show();
  return r;
}

// Reasons the auto pass gave for a key ('' if none).
const whyOf = (auto, key) => auto.reasons.filter((r) => r.key === key).map((r) => r.text).join(' / ');
// The auto pass changed this control: its value is off the neutral default.
// A frequency or Q whose band gain is 0 changes nothing, so it only counts with its gain.
const GAIN_OF = { bassHz: 'bassDb', lowHz: 'lowDb', mudHz: 'mudDb', highHz: 'highShelfDb', eq1Hz: 'eq1Db', eq1Q: 'eq1Db', eq2Hz: 'eq2Db', eq2Q: 'eq2Db', eq3Hz: 'eq3Db', eq3Q: 'eq3Db', eq4Hz: 'eq4Db', eq4Q: 'eq4Db' };
function autoWhy(auto, key) {
  const a = auto.params;
  if (GAIN_OF[key] && !a[GAIN_OF[key]]) return '';
  const moved = key === 'lineDb' ? auto.reasons.some((r) => r.key === 'lineDb')
    : typeof DEFAULTS[key] === 'number' && typeof a[key] === 'number' && Math.abs(a[key] - DEFAULTS[key]) > 1e-6
      && !(/Db$/.test(key) && a[key] === 0); // a gain the auto pass set to 0 (“no cut needed”) is not a change to the sound
  return moved ? whyOf(auto, key) || tr('この曲に合わせて自動で調整', 'adjusted for this song by the auto pass') : '';
}

// ---- late low-end control: verdict, before / after, three strengths, fine sliders folded away
let driftRep = null, driftKey = '', driftMod = null;
const DRIFT_SET = [[tr('弱め', 'Light'), [65]], [tr('標準', 'Standard'), [100]], [tr('強め', 'Strong'), [135]]];
const DRIFT_KEYS = ['driftMix'];
let driftHome = null;
function placeDrift() {} // (2026-12-05) one page: both cards stay in their chain place
// kick control: off until switched on (from the suggestions or its chain row)
let kickMod = null, kickHome = null;
const KICK_SET = [[tr('弱め', 'Light'), 30], [tr('標準', 'Standard'), 60], [tr('強め', 'Strong'), 100]];
// these two rows also carry a one-line verdict (small.ezs)
function ezRow(mod) {
  mod.el.querySelector('.mt').append(Object.assign(document.createElement('small'), { className: 'ezs' }));
}
const ezText = (mod, t) => { const s = mod.el.querySelector('.ezs'); if (s) s.textContent = t; };
function buildKick(mod, defs) {
  const was = kickMod?.el.classList.contains('ezopen');
  kickMod = mod; ezRow(mod); mod.el.classList.toggle('ezopen', !!was);
  kickHome = document.createComment('kick'); mod.el.before(kickHome);
  mod.body.classList.add('drift', 'kick');
  mod.body.innerHTML = '<div class="dv"></div><div class="db"></div><div class="dk"></div>';
  for (const [name, v] of KICK_SET) {
    const b = Object.assign(document.createElement('button'), { textContent: name });
    b.onclick = () => { snapshot(); cur.kickMix = v; setOff('kick', false); };
    mod.body.querySelector('.db').append(b);
  }
  for (const [key, label, min, max, step, unit] of defs) fader(mod, key, label, min, max, step, unit, () => cur[key], (v) => { cur[key] = v; }, start[key], { parent: mod.body.querySelector('.dk') });
  showKick();
}
function showKick() {
  const q = (c) => kickMod.body.querySelector(c), off = !!cur.off?.kick, k = diag?.kickHits;
  KICK_SET.forEach(([, v], i) => q('.db').children[i].classList.toggle('on', !off && Math.abs(cur.kickMix - v) < 1e-6));
  const mm = (t) => `${Math.floor(t / 60)}:${String(Math.floor(t % 60)).padStart(2, '0')}`;
  const big = k ? k.hits.filter(([, v]) => v > 2).length : 0, top = k ? k.hits.reduce((a, b) => (b[1] > a[1] ? b : a)) : null;
  const head = !k ? tr('この曲ではキックを見つけられませんでした', 'No kicks found in this song')
    : big ? tr(`ふだんより 2 dB 以上強い一発が ${big} 回（最大 +${top[1].toFixed(1)} dB、${mm(top[0])}）`, `${big} hits are 2 dB or more above the usual (max +${top[1].toFixed(1)} dB at ${mm(top[0])})`)
      : tr('飛び出した一発は見つかりませんでした', 'No hit stands out');
  ezText(kickMod, !k ? head : big ? tr(`強い一発が ${big} 回（${mm(top[0])} など）`, `${big} strong hits (e.g. ${mm(top[0])})`) : tr('強い一発なし', 'No strong hits'));
  q('.dv').innerHTML = `<b class="lv${big ? 1 : 0}">${head}</b><span>${off ? tr('今は OFF（音は変わっていません）', 'OFF now (sound unchanged)') : tr('今は ON。弱め＝飛び出した一発だけ、強め＝キック全体を抑えます', 'ON now. Light = only the hits that stand out, Strong = all kicks')}</span>`;
}
function askDrift() {
  const key = JSON.stringify(DRIFT_KEYS.map((k) => cur[k]));
  if (key === driftKey) return;
  driftKey = key;
  worker.postMessage({ type: 'drift', key, params: { driftMix: cur.driftMix } });
}
function buildDrift(mod, defs) {
  const was = driftMod?.el.classList.contains('ezopen');
  driftMod = mod; ezRow(mod); mod.el.classList.toggle('ezopen', !!was);
  driftHome = document.createComment('drift'); mod.el.before(driftHome);
  mod.body.classList.add('drift');
  mod.body.innerHTML = `<div class="dv"></div><div class="db"></div><div class="sum"></div><div class="dl"></div><div class="dh"></div><details><summary>${tr('細かく調整する', 'Fine adjustment')}</summary><div class="df"></div></details><button class="more"></button>`;
  const more = mod.body.querySelector('.more'), lab = () => { more.textContent = mod.el.classList.contains('open') ? tr('▲ たたむ', '▲ Less') : tr('▼ グラフと細かい調整', '▼ Graphs and fine adjustment'); };
  more.onclick = () => { mod.el.classList.toggle('open'); lab(); }; lab();
  for (const [name, v] of DRIFT_SET) {
    const b = Object.assign(document.createElement('button'), { textContent: name });
    b.onclick = () => { // choosing a strength also switches it on
      snapshot();
      DRIFT_KEYS.forEach((k, i) => { cur[k] = v[i]; });
      setOff('drift', false);
    };
    mod.body.querySelector('.db').append(b);
  }
  for (const [key, label, min, max, step, unit] of defs) {
    fader(mod, key, label, min, max, step, unit, () => cur[key], (v) => { cur[key] = v; }, start[key], { parent: mod.body.querySelector('.df') });
  }
  showDrift();
}
let driftView = 'a';
// time x frequency: red = more than the first half, blue = less; or how much ON takes away
function drawDriftMap() {
  const h = driftMod.body.querySelector('.dh'), m = driftRep.map;
  const views = [['a', tr('元', 'Source')], ['b', tr('ON のとき', 'When ON')], ['d', tr('削った量', 'Removed')]];
  h.innerHTML = `<p>${tr('時間ごとの周波数の強さ', 'Strength by time and frequency')}</p><div class="vb">${views.map(([k, n]) => `<button data-k="${k}" class="${k === driftView ? 'on' : ''}">${n}</button>`).join('')}<span class="key"></span></div><canvas></canvas><small></small>`;
  h.querySelectorAll('button').forEach((b) => { b.onclick = () => { driftView = b.dataset.k; drawDriftMap(); }; });
  const diff = driftView === 'd', M = diff ? m.b.map((v, i) => v.map((x, t) => x - m.a[i][t])) : m[driftView], max = diff ? 6 : 12;
  h.querySelector('.key').textContent = diff ? tr('青いほど多く削る（最大 6 dB の目盛り）', 'Bluer = more removed (scale to 6 dB)') : tr('赤＝前半の大きい部分より増えた　青＝減った（±12 dB の目盛り）', 'Red = above the first-half loud parts, blue = below (±12 dB)');
  const c = h.querySelector('canvas'), x = c.getContext('2d'), W = 540, H = 230, L = 44, B = 20, R = M.length, T = M[0].length, cw = (W - L - 10) / T, ch = (H - B) / R, k = 2;
  c.width = W * k; c.height = H * k; x.scale(k, k);
  const col = (v) => { const t = Math.min(1, Math.abs(v) / max), p = v > 0 ? [232, 84, 72] : [66, 134, 235]; return `rgb(${[27, 31, 40].map((z, i) => Math.round(z + (p[i] - z) * t)).join(',')})`; };
  for (let b = 0; b < R; b++) for (let t = 0; t < T; t++) { x.fillStyle = col(M[b][t]); x.fillRect(L + t * cw, H - B - (b + 1) * ch, cw + 0.4, ch + 0.4); }
  x.fillStyle = '#8a91a0'; x.font = '12px sans-serif'; x.textAlign = 'right';
  const hz = (f) => (f >= 1000 ? `${(f / 1000).toFixed(1)}k` : Math.round(f)), mm = (s) => `${Math.floor(s / 60)}:${String(Math.round(s % 60)).padStart(2, '0')}`;
  m.fc.forEach((f, b) => { if (b % 3 === 0) x.fillText(hz(f), L - 5, H - B - (b + 0.5) * ch + 4); });
  x.textAlign = 'center'; for (let s = 0; s < T * m.step; s += 60) x.fillText(mm(s), L + s / m.step * cw + (s ? 0 : 10), H - 5);
  x.strokeStyle = '#e9ecf3'; x.setLineDash([4, 4]); x.beginPath(); x.moveTo(L + T / 2 * cw, 0); x.lineTo(L + T / 2 * cw, H - B); x.stroke();
  const tip = h.querySelector('small');
  tip.textContent = tr('点線より右が後半。カーソルを合わせると数値が出ます', 'Right of the dashed line = second half. Hover for values');
  c.onmousemove = (e) => {
    const r = c.getBoundingClientRect(), t = Math.floor(((e.clientX - r.left) / r.width * W - L) / cw), b = Math.floor((H - B - (e.clientY - r.top) / r.height * H) / ch);
    if (M[b] && M[b][t] != null) tip.textContent = `${mm(t * m.step)}　${hz(m.fc[b])} Hz　${M[b][t] > 0 ? '+' : ''}${M[b][t].toFixed(1)} dB`;
  };
}
function showDrift() {
  if (!driftMod) return;
  const q = (c) => driftMod.body.querySelector(c), r = driftRep, off = !!cur.off?.drift;
  DRIFT_SET.forEach(([, v], i) => q('.db').children[i].classList.toggle('on', !off && DRIFT_KEYS.every((k, j) => Math.abs(cur[k] - v[j]) < 1e-6)));
  if (!r) { ezText(driftMod, tr('調べています…', 'Checking…')); q('.dv').textContent = tr('この曲を調べています…', 'Checking this song…'); q('.dl').innerHTML = q('.dh').innerHTML = q('.sum').textContent = ''; return; }
  const isNew = r.moves.some((v) => v.kind === 'new'), lvl = r.severity >= 250 ? 2 : r.severity >= 100 ? 1 : 0;
  const mm = (t) => `${Math.floor(t / 60)}:${String(Math.round(t % 60)).padStart(2, '0')}`, sg = (v) => (v > 0 ? '+' : '') + v.toFixed(1);
  const head = isNew ? tr('途中から新しい低音が入っています', 'A new low layer enters mid-song')
    : [tr('この曲には必要なさそうです', 'Probably not needed for this song'), tr('低音が少し増えています。気になるときだけ使ってください', 'The lows grow a little. Use it only if it bothers you'), tr('後半で低音だけが大きくなっています', 'Only the lows grow in the second half')][lvl];
  ezText(driftMod, isNew ? tr('途中から新しい低音あり', 'A new low layer enters') : [tr('この曲は不要そう', 'Probably not needed'), tr('少し増えています', 'Grows a little'), tr('後半で低音だけ増えています', 'Only the lows grow')][lvl]);
  q('.dv').innerHTML = `<b class="lv${isNew ? 1 : lvl}">${head}</b><span>${off ? tr('今は OFF（音は変わっていません）。数字は ON にしたときの予想です', 'OFF now (sound unchanged). The figures show what ON would do') : r.moves.length ? tr('今は ON。増えた低音だけを下げています（音量は調整しません）', 'ON now: only the grown lows are taken down (level is not ridden)') : tr('今は ON ですが、下げる所がないので音は変わりません', 'ON, but there is nothing to take down')}</span>${isNew ? `<span>${tr('意図した楽器なら OFF のままに。余計な低音なら ON にしてください', 'Leave it off if the instrument is intended; switch on if it is unwanted')}</span>` : ''}`;
  drawDriftMap();
  const row = (a, b, c) => { const m = Math.max(6, b), w = (v) => Math.min(100, Math.max(0, v) / m * 100); return `<div class="dr"><span>${a}</span><em><i style="width:${w(b)}%;background:#f0803c"></i><i style="width:${w(c)}%;background:#5aa9ff"></i></em><b>${sg(b)} → ${sg(c)} dB</b></div>`; };
  const w = [...r.moves].sort((u, v) => v.body - u.body)[0];
  q('.sum').textContent = w ? `${tr('低音', 'Lows')} ${w.lo}–${w.hi} Hz　${mm(w.t0)}–${mm(w.t1)}　${sg(w.body)} → ${sg(w.after)} dB` : '';
  const top = [...r.moves].sort((u, v) => u.cut * (u.t1 - u.t0) - v.cut * (v.t1 - v.t0)).slice(0, 3);
  q('.dl').innerHTML = `<p>${top.length ? tr('前半と比べた低音の増え方（中域の増えを差し引いた値。0 に近いほど前半と同じ）', 'Low-end growth against the first half, beyond the mids (0 = same)') : tr('前半と比べて目立って増えた低音はありません', 'No low band grew noticeably')}</p>` + top.map((v) => row(`${tr('低音', 'Lows')} ${v.lo}–${v.hi} Hz　${mm(v.t0)}–${mm(v.t1)}`, v.body, v.after)).join('');
}

function buildUI(auto) {
  const opened = new Set(mods.filter((m) => m.el.classList.contains('mopen')).map((m) => m.sum));
  const g = $('groups'); g.innerHTML = ''; mods.length = 0;
  for (const k of Object.keys(rows)) delete rows[k];
  // dynamic bells first: they are the per-song part
  const md = makeModule(g, MODS.dyn, tr('ダイナミックEQ', 'Dynamic EQ'));
  for (const d of cur.dyn) {
    const a = start.dyn.find((x) => x.id === d.id);
    const k = a.fast ? 'fast' : 'depth'; // the hi-hat band's amount is its jump detector
    fader(md, 'dyn:' + d.id, d.label, 0, 6, 0.1, 'dB', () => d[k], (v) => { d[k] = v; }, a[k], { dyn: d, why: a.on !== false && a[k] > 0 ? whyOf(auto, 'dyn:' + d.id) || tr('この曲用に自動で入れた帯域', 'band added for this song by the auto pass') : '' });
  }
  for (const [key, label, min, max, step, unit] of DYN_ROWS)
    fader(md, key, label, min, max, step, unit, () => cur[key], (v) => { cur[key] = v; }, start[key], { why: autoWhy(auto, key) });
  for (const [title, defs] of GROUPS) {
    const meta = MODS[title] || { color: '#858d9e', sub: '' };
    const mod = makeModule(g, meta, title);
    if (title === GROUPS[1][0]) { buildEq(mod, defs, auto); continue; }
    if (meta.id === 'drift') { buildDrift(mod, defs); continue; }
    if (meta.id === 'kick') { buildKick(mod, defs); continue; }
    for (const [key, label, min, max, step, unit, log] of defs) {
      fader(mod, key, label, min, max, step, unit, () => cur[key], (v) => { cur[key] = v; }, start[key], { log, why: autoWhy(auto, key) });
    }
  }
  for (const m of mods) m.el.classList.toggle('mopen', opened.has(m.sum));
  $('reasons').innerHTML = auto.reasons.map((r) => `<li>${r.text} <span class="k">${r.key}</span></li>`).join('');
  const dcs = auto.decisions;
  const flags = [dcs.is808 && '808', dcs.ballad && tr('バラード', 'ballad'), dcs.brightSource && tr('明るい音源', 'bright source'), dcs.veryDark && tr('暗い音源', 'dark source'),
    dcs.sparseDrums && tr('ドラム少なめ', 'sparse drums'), dcs.movingBass && tr('ベース音程大', 'moving bass'),
    dcs.kickStrong && tr('キック強め', 'strong kick'), dcs.muddy && tr('こもり気味', 'muddy')].filter(Boolean);
  $('diag').innerHTML = `${tr('元音源', 'Source')} ${diag.lufs.toFixed(1)} LUFS / ${diag.truePeakDb.toFixed(1)} dBTP / ${tr('クレスト', 'crest')} ${diag.crestDb.toFixed(1)} dB / LRA ${diag.lra.toFixed(1)}<br>`
    + `BPM ${dcs.bpm} / ${tr('低域÷高域', 'low÷high')} ${diag.lowHighRatioDb.toFixed(1)} dB / ${tr('ベース', 'bass')} f0 ${diag.bassProfile.f0p10}–${diag.bassProfile.f0p90} Hz<br>`
    + `${tr('判定', 'Flags')}: ${flags.join(tr('・', ', ')) || tr('標準', 'standard')}`;
  refreshPresets();
}

const fmtHz = (f) => (f >= 1000 ? `${+(f / 1000).toFixed(f < 10000 ? 2 : 1)}k` : `${Math.round(f)}`) + 'Hz';
// manual EQ: the graph + band tabs, with the selected band's three faders below
function buildEq(mod, defs, auto) {
  const cv = document.createElement('canvas'); cv.className = 'eqg';
  const tabs = document.createElement('div'); tabs.className = 'btabs';
  mod.body.classList.add('eqbody');
  mod.body.append(cv, tabs);
  const groups = [];
  for (let k = 1; k <= 4; k++) {
    const t = document.createElement('button'); t.style.setProperty('--bc', BAND_COL[k - 1]);
    t.onclick = () => eqGraph.select(k);
    tabs.append(t);
    const box = document.createElement('div'); box.className = 'bfaders';
    mod.body.append(box);
    for (const [key, label, min, max, step, unit, log] of defs.filter((d) => d[0].startsWith(`eq${k}`))) {
      fader(mod, key, label.replace(/^(バンド\d |Band \d )/, ''), min, max, step, unit, () => cur[key], (v) => { cur[key] = v; }, start[key], { log, parent: box, why: autoWhy(auto, key) });
    }
    groups.push({ t, box, k });
  }
  const sync = (sel) => {
    for (const { t, box, k } of groups) {
      box.classList.toggle('hidden', k !== sel); t.classList.toggle('on', k === sel);
      const db = cur[`eq${k}Db`];
      t.innerHTML = `<b>${k}</b> ${fmtHz(cur[`eq${k}Hz`])} <span>${db > 0 ? '+' : ''}${db.toFixed(1)} dB</span>`;
    }
  };
  const prev = eqGraph?.sel || 1;
  eqGraph = new EqGraph(cv, {
    chain: eqChain,
    get: (k) => cur[k],
    begin: snapshot,
    change: (k, v) => { cur[k] = v; rows[k].input.value = rows[k].toPos(v); rows[k].show(); pushParams(); requestSolve(); sync(eqGraph.sel); eqGraph.draw(); },
    select: sync,
  });
  eqGraph.sel = prev; eqGraph.sync = () => sync(eqGraph.sel);
  sync(prev);
}

function refreshUI() {
  for (const r of Object.values(rows)) {
    r.input.value = r.toPos(r.get());
    if (r.cb) r.cb.checked = r.dyn.on;
    r.show();
  }
  for (const m of mods) updMod(m);
  if (eqGraph) { eqGraph.sync(); eqGraph.draw(); }
}

// One line per module card: what it does now and how much it changes the sound (engine/recommend.js).
// After 効き量を実測 the amount is measured (Session.moduleEffects); until the settings change again.
// Before that, or after a change, it is a guess from the settings, marked 目安.
let lastFx = null, fxKey = '', fxBusy = false;
const fxKeyOf = () => (cur ? JSON.stringify({ ...cur, glueThr: 0, punchMakeupDb: 0, dyn: cur.dyn.map(({ thr, ...d }) => d) }) : '');
function showSums() {
  if (!cur) return;
  const fx = fxKey && fxKey === fxKeyOf() ? lastFx : null, sums = moduleSummaries(cur, { fx });
  for (const m of mods) {
    const s = sums[m.sum], box = m.el.querySelector('.msum');
    if (!box) continue;
    box.hidden = !s;
    if (!s) continue;
    box.querySelector('.sbar i').style.width = `${s.amount}%`;
    box.querySelector('.sv').textContent = `${s.amount}%${s.measured ? '' : tr('（目安）', ' (est.)')}`;
    box.querySelector('.st').textContent = s.text;
    box.title = s.text + '\n' + (s.measured ? tr('効き量：実際に音が変わった量（3 dB の変化で 100 %）', 'Effect: how much the sound really changed (3 dB = 100 %)')
      : tr('効き量の目安（設定値から）。「効き量を実測」で実際の変化量になります', 'Estimated from the settings. Press "Measure effects" for the real change'));
  }
}
function measureFx() {
  if (!cur || fxBusy) return;
  if (solveBusy) { status(tr('音量合わせが終わってから測ります', 'Measure after the loudness match finishes')); return; }
  fxBusy = true; $('measureFx').disabled = true;
  busy(tr('効き量を測っています（10〜20 秒）…', 'Measuring effects (10–20 s)…'));
  worker.postMessage({ type: 'effects', key: fxKeyOf(), params: cur });
}

// ------------------------------------------------------------------ spice menu + undo
let spiceLv = {}, spiceStack = {}, genre = null, history = []; // genre: { id, done }
function snapshot() {
  history.push(structuredClone({ cur, spiceLv, spiceStack, genre }));
  if (history.length > 60) history.shift();
  $('undo').disabled = false;
}
function undo() {
  const h = history.pop(); if (!h) return;
  ({ cur, spiceLv, spiceStack, genre } = h);
  buildUI(lastAuto); renderSpices(); pushParams(); requestSolve();
  spiceMsg(tr('1つ前に戻しました', 'Undone'));
  $('undo').disabled = !history.length;
}
function spiceMsg(t) { $('spiceMsg').textContent = t; }
// spiceLv: axis id -> -3..+3, fix id -> 0..3. spiceStack[id]: applied deltas of the current side.
const AXIS = Object.fromEntries(AXES.map((x) => [x.id, x]));
const FIX = Object.fromEntries(FIXES.map((x) => [x.id, x]));
const ctxOf = () => ({ diag, dec: lastAuto.decisions, p: cur });
function popStep(id) {
  const done = spiceStack[id].pop();
  spiceLv[id] -= Math.sign(spiceLv[id]);
  return applyDeltas(cur, done, -1);
}
function pushStep(id, side, dir) {
  const done = applyDeltas(cur, side.step(ctxOf()));
  (spiceStack[id] ||= []).push(done);
  spiceLv[id] = (spiceLv[id] || 0) + dir;
  return done;
}
function afterSpice(msg) { refreshUI(); renderSpices(); pushParams(); requestSolve(); spiceMsg(msg); }
function tapAxis(id, dir) {
  const ax = AXIS[id], lv = spiceLv[id] || 0, side = dir > 0 ? ax.right : ax.left;
  if (lv * dir >= MAX_LEVEL) { spiceMsg(tr(`「${side.label}」はこれ以上強くできません。もっと欲しいときは処理チェーンで`, `"${side.label}" is at maximum. Use the chain for more`)); return; }
  snapshot();
  if (lv * dir < 0) {
    const back = dir > 0 ? ax.left : ax.right;
    const done = popStep(id);
    afterSpice(tr(`${ax.title}: 「${back.label}」を1段戻しました（${describe(done, cur)}）`, `${ax.title}: "${back.label}" one step back (${describe(done, cur)})`));
  } else {
    const done = pushStep(id, side, dir);
    afterSpice(`${ax.title}: ${side.label}${tr(`（${Math.abs(spiceLv[id])}段目）`, ` (step ${Math.abs(spiceLv[id])})`)}… ${describe(done, cur) || tr('変化なし（スライダーが上限です）', 'no change (sliders at their limit)')}
${tr('聴くポイント', 'Listen for')}: ${side.listen}`);
  }
}
function tapFix(id) {
  const fx = FIX[id];
  if ((spiceLv[id] || 0) >= MAX_LEVEL) { spiceMsg(tr(`「${fx.label}」はこれ以上強くできません`, `"${fx.label}" is at maximum`)); return; }
  snapshot();
  const done = pushStep(id, fx, 1);
  afterSpice(`${fx.label}${tr(`（${spiceLv[id]}段目）`, ` (step ${spiceLv[id]})`)}… ${describe(done, cur) || tr('変化なし（スライダーが上限です）', 'no change (sliders at their limit)')}
${tr('聴くポイント', 'Listen for')}: ${fx.listen}`);
}
function clearSpice(id) {
  snapshot();
  while (spiceLv[id]) popStep(id);
  afterSpice(tr('解除しました', 'Removed'));
}
// Genre: a base layer under the spices. Switching removes the previous genre's exact deltas first.
function pickGenre(id) {
  snapshot();
  if (genre) applyDeltas(cur, genre.done, -1);
  const g = GENRES.find((x) => x.id === id);
  if (!g || genre?.id === id) { genre = null; return afterSpice(tr('ジャンルを外しました（自動設定＋スパイスのまま）', 'Genre removed (auto settings + spices kept)')); }
  const { deltas, notes } = genreDeltas(g, ctxOf());
  genre = { id, done: applyDeltas(cur, deltas) };
  afterSpice(`${tr('ジャンル', 'Genre')}: ${g.label} … ${describe(genre.done, cur) || tr('変化なし', 'no change')}\n${notes.join(' / ')}`);
}
// ---- suggestions card: six "something bothers me" rows, each オフ / 弱 / 中 / 強 (engine/recommend.js says which
// ones this song needs, how strong and why). harsh / muddy / shimmer are spice fixes; natural = loudness ◀;
// kick and drift switch those two modules and pick their strength.
const LV_NAMES = [tr('オフ', 'Off'), tr('弱', 'Light'), tr('中', 'Med'), tr('強', 'Strong')];
const FIX_ROWS = [
  { id: 'muddy', label: FIX.muddy.label, hint: FIX.muddy.hint },
  { id: 'natural', label: AXIS.loud.left.label, hint: AXIS.loud.left.hint },
  { id: 'kick', label: tr('キックを抑える', 'Tame the kick'), hint: tr('強すぎる一発だけを抑えて、音圧の頭打ちを防ぐ', 'Takes down only the hits that are too strong, so they do not cap the loudness') },
  { id: 'harsh', label: FIX.harsh.label, hint: FIX.harsh.hint },
  { id: 'shimmer', label: FIX.shimmer.label, hint: FIX.shimmer.hint },
  { id: 'drift', label: tr('後半の低音補正', 'Late low-end control'), hint: tr('後半で増えていく低音だけを下げる', 'Takes down only the lows that grow late in the song') },
];
// index of the preset closest to v (KICK_SET values are numbers, DRIFT_SET values are [driftMix])
const nearest = (set, v) => {
  const val = (x) => (Array.isArray(x) ? x[0] : x);
  return set.reduce((bi, [, x], i) => (Math.abs(val(x) - v) < Math.abs(val(set[bi][1]) - v) ? i : bi), 0);
};
function fixLevel(id) {
  if (FIX[id]) return spiceLv[id] || 0;
  if (id === 'natural') return Math.max(0, -(spiceLv.loud || 0));
  if (id === 'kick') return cur.off?.kick ? 0 : nearest(KICK_SET, cur.kickMix) + 1;
  if (id === 'drift') return cur.off?.drift ? 0 : nearest(DRIFT_SET, cur.driftMix) + 1;
  return 0;
}
// set one row to level n (no snapshot, no re-render)
function setFixLevel(id, n) {
  if (FIX[id]) {
    while ((spiceLv[id] || 0) > n) popStep(id);
    while ((spiceLv[id] || 0) < n) pushStep(id, FIX[id], 1);
  } else if (id === 'natural') {
    for (let k = 0; k < 8 && (spiceLv.loud || 0) !== -n; k++) {
      const lv = spiceLv.loud || 0;
      if (lv > 0 || lv < -n) popStep('loud'); else pushStep('loud', AXIS.loud.left, -1);
    }
  } else if (id === 'kick' || id === 'drift') {
    cur.off = { ...cur.off };
    if (!n) cur.off[id] = true;
    else {
      delete cur.off[id];
      if (id === 'kick') cur.kickMix = KICK_SET[n - 1][1]; else DRIFT_KEYS.forEach((k, i) => { cur[k] = DRIFT_SET[n - 1][1][i]; });
    }
  }
}
// おすすめ on the finished sound (Session.recheck): measured again ~1.5 s after the settings settle; until the new
// result is back the last one stays, marked 測り直し中 (2026-12-09)
let fin = null, finKey = '', finBusy = false, finTimer = 0, finWant = '';
const finFresh = () => !!fin && finKey === fxKeyOf();
const fixRecs = () => finishedFixes(diag, lastAuto.decisions, fin, Object.fromEntries(REC_ITEMS.map((id) => [id, fixLevel(id)])), { genre: genre?.id ?? null });
function scheduleRecheck(delay = 1500) {
  if (!cur || !diag) return;
  clearTimeout(finTimer);
  finTimer = setTimeout(() => {
    if (solveBusy || fxBusy || finBusy) return scheduleRecheck(800);
    const key = fxKeyOf();
    if (key === finKey) return renderFixCard();
    finBusy = true; finWant = key;
    worker.postMessage({ type: 'recheck', key, params: cur });
  }, delay);
  if (finFresh() !== shownFresh) renderFixCard();
}
let shownFresh = false;
function pickFix(id, n) {
  if (fixLevel(id) === n) return;
  snapshot(); setFixLevel(id, n);
  const row = FIX_ROWS.find((r) => r.id === id), listen = FIX[id]?.listen || (id === 'natural' ? AXIS.loud.left.listen : '');
  afterSpice(`${row.label}: ${LV_NAMES[n]}` + (n && listen ? `\n${tr('聴くポイント', 'Listen for')}: ${listen}` : ''));
}
// raises rows to the suggested level; never weakens a stronger choice (the auto pass may already have switched the
// late low-end control on at 標準)
function applyRecs() {
  const todo = fixRecs().filter((r) => r.level && fixLevel(r.id) < r.level);
  if (!todo.length) return;
  snapshot(); todo.forEach((r) => setFixLevel(r.id, r.level));
  afterSpice(tr('おすすめどおりにしました', 'Set as suggested'));
}
function renderFixCard() {
  const recs = fixRecs(), guess = guessGenre(diag, lastAuto.decisions), recN = recs.filter((r) => r.level && !r.solved).length;
  const fresh = shownFresh = finFresh(), pending = fresh && recs.some((r) => r.level && fixLevel(r.id) < r.level);
  const basis = fresh ? tr('仕上がりの音（いまの設定）で判断しています', 'Judged on the finished sound (current settings)')
    : fin ? tr('設定が変わったので、仕上がりを測り直しています…', 'Settings changed: measuring the finished sound again…')
      : tr('元の音源で判断しています。仕上がりの音を測っています…', 'Judged on the source. Measuring the finished sound…');
  const box = $('fixCard');
  box.innerHTML = `<div class="shead"><div><h2>${tr('この曲へのおすすめ', 'Suggestions for this song')}</h2><p class="lead">${recN
    ? tr(`解析して、効きそうなものを ${recN} つ選びました。ほかの項目も自由に調整できます`, `From the analysis, ${recN} that should help. The others are yours to set too`)
    : tr('自動設定でバランスは取れています。気になる所だけ調整してください', 'The auto settings are already balanced. Adjust only what bothers you')}</p><p class="lead basis${fresh ? '' : ' wait'}">${basis}</p></div><span class="grow"></span>`
    + `<button class="sm" id="applyRecs" ${pending ? '' : 'disabled'}>${tr('おすすめどおりにする', 'Set as suggested')}</button></div>`
    + `<div class="genreRow">${tr('ジャンル', 'Genre')}<select id="genreSel"><option value="">${tr('指定なし（自動設定のまま）', 'None (auto settings)')}</option>${GENRES.map((g) => `<option value="${g.id}" ${genre?.id === g.id ? 'selected' : ''}>${g.id === guess ? '★ ' : ''}${g.label}</option>`).join('')}</select><span class="gh"></span></div>`;
  const g = GENRES.find((x) => x.id === (genre?.id ?? guess));
  box.querySelector('.gh').textContent = genre ? `${g.hint} — ${tr(`${g.use}に・${g.lufs} LUFS`, `${g.use} · ${g.lufs} LUFS`)}`
    : g ? tr(`★ は解析からの推定（${g.label}）。選ぶと目標の音圧や音色が寄ります`, `★ = guessed from the analysis (${g.label}). Picking one shifts the target loudness and tone`)
      : tr('選ぶと目標の音圧や音色が寄ります', 'Picking one shifts the target loudness and tone');
  box.querySelector('#genreSel').onchange = (e) => { const v = e.target.value; if (v) pickGenre(v); else if (genre) pickGenre(genre.id); };
  box.querySelector('#applyRecs').onclick = applyRecs;
  for (const row of FIX_ROWS) {
    const r = recs.find((x) => x.id === row.id) || { level: 0, why: '' }, lv = fixLevel(row.id);
    const el = document.createElement('div');
    el.className = 'frow' + (r.level ? ' rec' : '') + (lv ? ' set' : '') + (r.solved ? ' solved' : '');
    el.innerHTML = `<div class="t"><b>${r.level ? `<span class="badge">${r.solved ? tr(`${LV_NAMES[r.level]}で解消`, `Solved at ${LV_NAMES[r.level]}`) : tr(`おすすめ・${LV_NAMES[r.level]}`, `Suggested · ${LV_NAMES[r.level]}`)}</span>` : ''}${row.label}</b><div class="d">${row.hint}</div>${r.why ? `<div class="why">${r.why}</div>` : ''}</div>`;
    const seg = Object.assign(document.createElement('div'), { className: 'lvseg' });
    seg.setAttribute('role', 'radiogroup'); seg.setAttribute('aria-label', row.label);
    LV_NAMES.forEach((name, i) => {
      const b = Object.assign(document.createElement('button'), { textContent: name });
      b.className = (lv === i ? 'on' + (i ? '' : ' off') : '') + (r.level === i && i ? ' recopt' : '');
      b.setAttribute('role', 'radio'); b.setAttribute('aria-checked', lv === i);
      b.onclick = () => pickFix(row.id, i);
      seg.append(b);
    });
    el.append(seg);
    box.append(el);
  }
}
function renderSpices() {
  renderFixCard();
  const recs = recommend(diag, lastAuto.decisions);
  const isRec = (axis, dir) => recs.some((r) => r.axis === axis && r.dir === dir);
  const box = $('spices'); box.innerHTML = '';
  for (const ax of AXES) {
    const lv = spiceLv[ax.id] || 0;
    const row = document.createElement('div'); row.className = 'axis';
    const btn = (side, dir) => {
      const b = document.createElement('button');
      b.className = 'side' + (lv * dir > 0 ? ' on' : '') + (isRec(ax.id, dir) ? ' rec' : '');
      b.innerHTML = dir < 0 ? `◀ ${isRec(ax.id, dir) ? '★' : ''}${side.label}<small>${side.hint}</small>`
        : `${isRec(ax.id, dir) ? '★' : ''}${side.label} ▶<small>${side.hint}</small>`;
      b.onclick = () => tapAxis(ax.id, dir);
      // a step that would change nothing on this song (already at the floor): shown, but not pressable
      if (lv * dir >= 0 && Math.abs(lv) < MAX_LEVEL && !stepEffect(cur, side.step(ctxOf()))) {
        b.disabled = true;
        b.title = tr('この曲ではもう効果がありません（すでに最小です）', 'No further effect on this song (already at the minimum)');
      }
      return b;
    };
    const mid = document.createElement('div'); mid.className = 'mid';
    const cells = [];
    for (let k = -MAX_LEVEL; k <= MAX_LEVEL; k++) if (k) cells.push(`<i class="${(k < 0 ? lv <= k : lv >= k) ? 'f' : ''}"></i>`);
    cells.splice(MAX_LEVEL, 0, '<b>|</b>');
    mid.innerHTML = `<span class="t">${ax.title}</span><span class="meter">${cells.join('')}</span>`;
    if (lv) { const x = Object.assign(document.createElement('button'), { className: 'x', textContent: tr('0 に戻す', 'Back to 0') }); x.onclick = () => clearSpice(ax.id); mid.append(x); }
    row.append(btn(ax.left, -1), mid, btn(ax.right, 1));
    box.append(row);
  }
  // phone tab counts
  $('ptFix').textContent = FIX_ROWS.filter((r) => fixLevel(r.id)).length || '';
  $('ptTaste').textContent = AXES.filter((a) => spiceLv[a.id]).length || '';
  $('ptChain').textContent = mods.filter((m) => m.id && !cur.off?.[m.id]).length || '';
}
function setValues(src, keys) {
  for (const k of keys) if (k in src) { cur[k] = src[k]; if (rows[k]) rows[k].input.value = src[k]; }
  refreshUI(); pushParams(); requestSolve();
}

// ------------------------------------------------------------------ presets / preferences
function refreshPresets() {
  const ps = store.get('am5.presets', {});
  $('presetSel').innerHTML = `<option value="">${tr('プリセット…', 'Presets…')}</option>` + Object.keys(ps).map((n) => `<option>${n}</option>`).join('');
}
$('presetSave').onclick = () => {
  const name = $('presetName').value.trim();
  if (!name) { $('presetName').focus(); return; }
  const ps = store.get('am5.presets', {});
  // song-specific values (bell frequencies, input trim) are left out
  ps[name] = Object.fromEntries(SLIDER_KEYS.filter((k) => !['lowHz', 'mudHz'].includes(k)).map((k) => [k, cur[k]]));
  ps[name].off = { ...cur.off };
  store.set('am5.presets', ps); refreshPresets(); $('presetSel').value = name; $('presetName').value = '';
  spiceMsg(tr(`プリセット「${name}」を保存しました`, `Preset "${name}" saved`));
};
$('presetName').onkeydown = (e) => { if (e.key === 'Enter') $('presetSave').click(); };
$('presetLoad').onclick = () => { const n = $('presetSel').value, p = store.get('am5.presets', {})[n]; if (!p) return; snapshot(); cur.off = { ...p.off }; setValues(p, Object.keys(p).filter((k) => k !== 'off')); spiceMsg(tr(`プリセット「${n}」を読み込みました`, `Preset "${n}" loaded`)); };
$('presetDel').onclick = () => { const ps = store.get('am5.presets', {}); delete ps[$('presetSel').value]; store.set('am5.presets', ps); refreshPresets(); };
$('forget').onclick = () => { if (confirm(tr('学習した好みをリセットしますか？', 'Reset the learned preferences?'))) { store.set('am5.prefs', {}); status(tr('好みの学習をリセットしました', 'Learned preferences reset')); } };
$('measureFx').onclick = measureFx;
$('allOff').onclick = () => { snapshot(); setOff(MOD_IDS, true); spiceMsg(tr('すべてバイパスしました。使うモジュールだけスイッチでONにしてください', 'Everything bypassed. Switch on only the modules you want')); };
$('allOn').onclick = () => { snapshot(); setOff(MOD_IDS.filter((id) => id !== 'drift' && id !== 'kick'), false); // the late low-end control stays as it is
  spiceMsg(tr('すべてのモジュールをONにしました', 'All modules on')); };
$('resetAll').onclick = () => {
  snapshot(); cur = structuredClone(start); spiceLv = {}; spiceStack = {}; genre = null;
  buildUI(lastAuto); renderSpices(); pushParams(); requestSolve(); spiceMsg(tr('自動設定に戻しました', 'Back to auto settings'));
};
$('undo').onclick = undo;

// ------------------------------------------------------------------ export
function exportAs(format) {
  if (solveBusy) { status(tr('調整の完了を待ってから書き出してください', 'Wait for adjustment to finish before exporting')); return; }
  exportFormat = format;
  if ($('learn').checked) store.set('am5.prefs', learnPrefs(store.get('am5.prefs', {}), rawAuto, cur));
  status(tr('書き出し中…', 'Exporting…'));
  busy(tr('書き出し中…', 'Exporting…'));
  worker.postMessage({ type: 'render', params: cur, format, fs: +$('expRate').value });
}
$('expRate').value = store.get('am5.expRate', 44100);
for (const r of document.querySelectorAll('[name=expRate]')) {
  r.checked = r.value === $('expRate').value;
  r.onchange = () => { $('expRate').value = r.value; store.set('am5.expRate', +r.value); };
}
// deck popovers (presets / export); on phones they hang just below the button, full width
// (the deck's backdrop-filter makes it the containing block of position: fixed, so the offset is deck-relative)
const POPS = { presetBtn: 'presetPop', expBtn: 'expPop' };
for (const [b, p] of Object.entries(POPS)) {
  $(b).onclick = (e) => {
    e.stopPropagation();
    const open = $(p).classList.contains('hidden');
    for (const q of Object.values(POPS)) $(q).classList.add('hidden');
    if (open) { $(p).style.setProperty('--pop-top', `${$(b).getBoundingClientRect().bottom - $('deck').getBoundingClientRect().top + 8}px`); $(p).classList.remove('hidden'); }
  };
}
document.addEventListener('click', (e) => { for (const q of Object.values(POPS)) if (!$(q).contains(e.target)) $(q).classList.add('hidden'); });
$('learn').checked = store.get('am5.learn', true);
$('learn').onchange = () => store.set('am5.learn', $('learn').checked);
document.querySelectorAll('[data-export]').forEach((b) => { b.onclick = () => { $('expPop').classList.add('hidden'); exportAs(b.dataset.export); }; });

function saveExport(L, R, format, fs) {
  let blob, ext;
  if (format === 'mp3') { blob = encodeMp3(L, R, fs); ext = 'mp3'; } else { blob = encodeWav(L, R, format === 'wav24' ? 24 : 16, fs); ext = 'wav'; }
  if (!blob) return;
  const a = Object.assign(document.createElement('a'), { href: URL.createObjectURL(blob), download: `${fileName}_master_${fs === 48000 ? '48k' : '44k'}.${ext}` });
  a.click(); setTimeout(() => URL.revokeObjectURL(a.href), 10000);
}

function encodeWav(L, R, bits, fs) {
  const n = L.length, bps = bits / 8, size = n * 2 * bps;
  const buf = new ArrayBuffer(44 + size), v = new DataView(buf);
  const w = (o, s) => { for (let i = 0; i < s.length; i++) v.setUint8(o + i, s.charCodeAt(i)); };
  w(0, 'RIFF'); v.setUint32(4, 36 + size, true); w(8, 'WAVE'); w(12, 'fmt ');
  v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 2, true); v.setUint32(24, fs, true);
  v.setUint32(28, fs * 2 * bps, true); v.setUint16(32, 2 * bps, true); v.setUint16(34, bits, true);
  w(36, 'data'); v.setUint32(40, size, true);
  let o = 44;
  const full = bits === 16 ? 32767 : 8388607;
  for (let i = 0; i < n; i++) {
    for (const x of [L[i], R[i]]) {
      // TPDF dither (1 LSB) on 16-bit
      let s = Math.round(x * full + (bits === 16 ? Math.random() - Math.random() : 0));
      s = Math.max(-full - 1, Math.min(full, s));
      if (bits === 16) { v.setInt16(o, s, true); o += 2; } else { v.setUint8(o, s & 255); v.setUint8(o + 1, (s >> 8) & 255); v.setUint8(o + 2, (s >> 16) & 255); o += 3; }
    }
  }
  return new Blob([buf], { type: 'audio/wav' });
}

function encodeMp3(L, R, fs) {
  if (!window.lamejs) { status(tr('MP3 エンコーダ（lamejs）が読み込めませんでした', 'Could not load the MP3 encoder (lamejs)')); return null; }
  const enc = new lamejs.Mp3Encoder(2, fs, 320), chunks = [], B = 1152;
  const toI16 = (a, s, e) => { const o = new Int16Array(e - s); for (let i = s; i < e; i++) { const x = Math.max(-1, Math.min(1, a[i])); o[i - s] = x < 0 ? x * 32768 : x * 32767; } return o; };
  for (let i = 0; i < L.length; i += B) {
    const e = Math.min(L.length, i + B), d = enc.encodeBuffer(toI16(L, i, e), toI16(R, i, e));
    if (d.length) chunks.push(new Uint8Array(d));
  }
  const f = enc.flush(); if (f.length) chunks.push(new Uint8Array(f));
  return new Blob(chunks, { type: 'audio/mpeg' });
}

// ------------------------------------------------------------------ events
$('file').onchange = (e) => e.target.files[0] && loadFile(e.target.files[0]);
$('open').onclick = $('open2').onclick = () => $('file').click();
// drop a file anywhere on the page
document.addEventListener('dragover', (e) => { e.preventDefault(); document.body.classList.add('over'); });
document.addEventListener('dragleave', (e) => { if (!e.relatedTarget) document.body.classList.remove('over'); });
document.addEventListener('drop', (e) => { e.preventDefault(); document.body.classList.remove('over'); const f = e.dataTransfer.files[0]; if (f) loadFile(f); });
// phones: one pane at a time (おすすめ / Spice / チェーン)
for (const t of document.querySelectorAll('.ptabs button')) {
  t.onclick = () => {
    for (const u of document.querySelectorAll('.ptabs button')) { u.classList.toggle('on', u === t); u.setAttribute('aria-selected', u === t); }
    $('main').dataset.tab = t.dataset.pt; scrollTo({ top: 0 });
  };
}
// chain rows: the name opens the sliders
$('openAll').onclick = () => {
  const all = mods.every((m) => m.el.classList.contains('mopen'));
  mods.forEach((m) => m.el.classList.toggle('mopen', !all));
  $('openAll').textContent = all ? tr('すべて開く', 'Open all') : tr('すべて閉じる', 'Close all');
};
$('axesReset').onclick = () => {
  const ids = AXES.map((a) => a.id).filter((id) => spiceLv[id]);
  if (!ids.length) return;
  snapshot(); ids.forEach((id) => { while (spiceLv[id]) popStep(id); });
  afterSpice(tr('好みの方向をすべて中央に戻しました', 'All taste directions back to the centre'));
};
$('play').onclick = () => setPlaying(!playing);
$('ab').onclick = toggleAB;
$('pos').oninput = () => { seeking = true; $('pos').style.setProperty('--p', $('pos').value * 100 + '%'); $('time').textContent = `${fmtT($('pos').value * duration)} / ${fmtT(duration)}`; };
$('pos').onchange = () => { seeking = false; node.port.postMessage({ type: 'seek', pos: $('pos').value * duration }); };
$('lock').onchange = () => { requestSolve(); sendBypass(); };
document.addEventListener('keydown', (e) => {
  if (e.target.tagName === 'INPUT' && e.target.type !== 'range') return;
  if (!cur) return;
  if (e.key === 'b' || e.key === 'B') toggleAB();
  if ((e.ctrlKey || e.metaKey) && e.key === 'z') { e.preventDefault(); undo(); }
  if (e.key === ' ') { e.preventDefault(); setPlaying(!playing); }
});

// Static page text is written in Japanese in index.html; swap it for English here.
function translateStatic() {
  document.documentElement.lang = LANG;
  const sw = $('langSw');
  sw.textContent = LANG === 'ja' ? 'EN' : '日本語';
  sw.title = LANG === 'ja' ? 'Switch to English' : '日本語に切り替え';
  sw.onclick = () => setLang(LANG === 'ja' ? 'en' : 'ja');
  if (LANG === 'ja') return;
  const EN = {
    'サイト': 'Site', '曲を読み込んでください': 'Load a song', '曲を開く': 'Open a song', '開く': 'Open',
    'プリセットと好みの学習': 'Presets and taste learning', 'プリセット': 'Presets', '保存したプリセット…': 'Saved presets…',
    '読込': 'Load', '選んだプリセットを削除': 'Delete the selected preset', '削除': 'Delete',
    '今の設定に名前を付けて保存': 'Name and save the current settings', '保存': 'Save', '好みの学習': 'Taste learning',
    '書き出し時に好みを学習して、次の曲の自動設定に反映': 'Learn my taste on export and apply it to the next song',
    '学習をリセット': 'Reset learning', '書き出し': 'Export', 'サンプルレート': 'Sample rate', '形式': 'Format',
    'CD・配信向け（ディザあり）': 'For CD / streaming (dithered)', '高音質で保存': 'High-resolution master', '320kbps・共有用': '320 kbps · for sharing',
    '再生／停止（Space）': 'Play / stop (Space)', '再生／停止': 'Play / stop', '加工前の音と比べる（B キー）': 'Compare with the original (B key)',
    'マスター': 'Master', '原音': 'Original', '再生位置': 'Position', 'スライダーを動かしても音量を目標 LUFS に保つ。A/B の原音も同じラウドネスにそろえて鳴らす': 'Keep the loudness at the target LUFS while you move sliders; A/B plays the original at the same loudness',
    'ラウドネス固定': 'Loudness lock', 'LUFS固定': 'LUFS lock', '周波数スペクトル（カーソルで周波数を表示）': 'Spectrum (hover to read the frequency)',
    'ブラウザで完結するマスタリング': 'Mastering, right in your browser', 'その一曲を、もっと好きになる音へ。': 'Make the song you love sound even better.',
    '曲を読み込むだけ。インストール不要で、曲はどこにも送られません。': 'Just load a song. Nothing to install, and your song never leaves this page.',
    '曲ごとに分析': 'Analysed per song', '一曲ずつ解析して、その曲に合った設定を作ります。': 'Each song is analysed to build settings that suit it.',
    'おまかせで自動': 'Automatic', 'よくわからなくても、読み込めば自動でセッティング。': 'No expertise needed: load a song and it sets itself up.',
    '全部自分で設定できる': 'Every setting is yours', 'すべての処理を細かく調整。こだわりたい人にも。': 'Fine-tune every stage, for those who care about the details.',
    'Suno 特有の症状にも対応': 'Handles Suno artefacts', 'Suno v6 までの生成音源に多い、チリチリ・シュワシュワした高域もならします。': 'Also smooths the chirpy, fizzy top common in audio generated up to Suno v6.',
    'Suno v6.1 以降の曲は「音圧を上げるだけ」がおすすめ': 'For Suno v6.1 and later, just raising the loudness is recommended',
    'v6.1 からは高域の刺さりやシュワシュワがほとんど出なくなり、高域をならす処理をかけるとかえって不自然に聞こえることがあります。チェーンの「すべてバイパス」で音量合わせのリミッターだけにして、ラウドネスを好みの数値に合わせると自然に音圧が上がります。': 'From v6.1 the harsh, fizzy top is mostly gone, and smoothing the highs can make it sound less natural. In Chain, press "Bypass all" to keep only the loudness limiter, then set the loudness you want for a natural lift.',
    '曲をドロップして開始': 'Drop a song to start', '自動で解析して、この曲に合ったマスタリングを設定します': 'It analyses the song and sets up a mastering that suits it',
    'ファイルを選ぶ': 'Choose a file', 'WAV / MP3 / FLAC など · 処理はすべてブラウザ内で行われます': 'WAV / MP3 / FLAC etc. · everything runs in your browser',
    '以前のバージョン（AetherMaster Classic）はこちら →': 'Previous version (AetherMaster Classic) →', 'モード': 'Mode',
    'おまかせで仕上げる': 'Let it finish for you', 'すべて自分で追い込む': 'Fine-tune everything yourself',
    'すべて解析直後の自動設定に戻す': 'Reset everything to the auto settings', '↺ リセット': '↺ Reset',
    'この曲の解析結果と、自動設定の理由': 'Analysis of this song and why it was set this way', '診断': 'Diagnosis', '自動設定の理由': 'Why these settings',
    '全モジュールを素通しにして、ゼロから自分で組む（音量合わせのリミッターだけ残ります）': 'Bypass every module and build from scratch (only the loudness limiter stays)',
    'すべてバイパス': 'Bypass all', 'すべてON': 'All on', '↶ 元に戻す': '↶ Undo', '効き量を実測': 'Measure effects',
    'おすすめ': 'Suggested', 'チェーン': 'Chain', '表示': 'View', '好みの音にひと味足す': 'season to taste', 'すべて中央へ': 'All to centre',
    '「もっと明るく」「低音を太く」など、聴いた感じで好みの音に寄せられます。左右の言葉を押すと 1 段ずつ。真ん中が自動設定': 'Steer the sound by ear: "brighter", "fatter lows" and so on. Each press of a side moves one step; the centre is the auto setting',
    '処理チェーン': 'Processing chain', '信号の流れ順。名前を押すと細かい調整が開きます': 'In signal order. Tap a name to open its controls', 'すべて開く': 'Open all',
    'いまの設定で、各モジュールが実際にどれだけ音を変えているかを測ります（10〜20 秒）': 'Measures how much each module really changes the sound with the current settings (10–20 s)',
    '使い方ガイド': "User's guide", '技術仕様': 'Technical spec',
    'AetherMaster のプログラム（JavaScript・HTML・CSS）、信号処理アルゴリズム、自動設定のルールの著作権は Sonografica に帰属します。許可のない複製・改変・再配布・転載を禁じます。':
      'The AetherMaster program code (JavaScript, HTML, CSS), its signal-processing algorithms and its auto-setting rules are copyright Sonografica. Copying, modifying, redistributing or republishing them without permission is prohibited.',
    '第三者ソフトウェア: lamejs 1.2.1（MP3 エンコード, LGPL-3.0）、フォント Inter / JetBrains Mono（SIL OFL 1.1）': 'Third-party software: lamejs 1.2.1 (MP3 encoding, LGPL-3.0); fonts Inter and JetBrains Mono (SIL OFL 1.1)',
  };
  const w = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  for (let n; (n = w.nextNode());) { const k = n.nodeValue.trim(); if (EN[k]) n.nodeValue = n.nodeValue.replace(k, EN[k]); }
  for (const el of document.querySelectorAll('[title],[placeholder],[aria-label]'))
    for (const a of ['title', 'placeholder', 'aria-label']) { const v = el.getAttribute(a); if (v && EN[v]) el.setAttribute(a, EN[v]); }
  document.querySelector('.rackhelp').innerHTML = 'Changes are heard immediately. <span class="tk"></span> marks the auto position. <b>↺</b> or double-clicking a label resets to auto. <span class="au">Cyan names</span> were moved by the auto pass for this song (hover for why)';
}
