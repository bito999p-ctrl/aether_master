// Copyright (c) 2026 Sonografica. All rights reserved.
// Offline side: analysis, auto prescription, calibration, loudness lock, export render.
import { Session } from './engine/session.js';
import { tr } from './engine/i18n.js';

let s = null, sentLine = 'none';
const post = (type, data = {}, transfer = []) => self.postMessage({ type, ...data }, transfer);
const progress = (stage) => (f) => post('progress', { stage, f });

// the preview plays the source after the smooth line: send it whenever the line changed
function postLine() {
  if (s.lineKey === sentLine) return;
  sentLine = s.lineKey;
  const L = s.L.slice(), R = s.R.slice();
  post('line', { L, R }, [L.buffer, R.buffer]);
}

self.onmessage = (e) => {
  const m = e.data;
  try {
    if (m.type === 'load') {
      s = new Session(m.L, m.R, m.fs); sentLine = 'none';
      const diag = s.analyze(progress(tr('解析', 'Analysing')));
      // auto prescription + master-measured fixes (fizz / grit, over-cut or too-dark highs, kick guard)
      const { auto, params: p } = s.autoMaster(m.prefs, (f, text) => post('progress', { stage: text, text, f }));
      postLine();
      post('analyzed', { diag: { ...diag, sectionLufs: undefined }, auto, params: p,
        ltas: { src: s.sourceLtas(p.targetLufs), master: s.masterLtas(p) } });
    } else if (m.type === 'solve') {
      // recalibrate (dyn depth / punch) and re-lock loudness for edited params
      const msg = tr('元音源を下処理中（線・後半の低音）', 'preparing the source (tone lines, late lows)');
      s.ensureLine(m.params, (f) => post('progress', { stage: msg, text: msg, f }));
      postLine();
      const p = s.calibrate(m.params);
      s.lastReach = null;
      if (m.lockLoudness) p.driveDb = s.solveLoudness(p, progress(tr('ラウドネス', 'Loudness')), { fast: true });
      post('solved', { id: m.id, params: p, reach: s.lastReach, ltas: { src: s.sourceLtas(p.targetLufs), master: s.masterLtas(p) } });
    } else if (m.type === 'effects') {
      // what each module really changes (engine/session.js moduleEffects; about 10-20 s)
      post('effects', { key: m.key, fx: s.moduleEffects(m.params) });
    } else if (m.type === 'recheck') {
      // おすすめ on the finished sound (engine/session.js recheck; whole song, a few seconds; no progress bar)
      post('rechecked', { key: m.key, fin: s.recheck(m.params) });
    } else if (m.type === 'drift') {
      post('drift', { key: m.key, rep: s.driftReport(m.params) });
    } else if (m.type === 'render') {
      const out = s.render(m.params, progress(tr('書き出し', 'Exporting')), m.fs);
      post('rendered', { L: out.L, R: out.R, fs: out.fs, qc: out.qc, format: m.format }, [out.L.buffer, out.R.buffer]);
    }
  } catch (err) {
    post('error', { message: String(err && err.stack || err) });
  }
};
