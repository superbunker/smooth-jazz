// Checks: determinism, layer independence, hits on the grid, pitches in the key.   node test/test.mjs
import { createRequire } from 'node:module';
import { createHash } from 'node:crypto';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
const SJ = createRequire(import.meta.url)(join(dirname(fileURLToPath(import.meta.url)), '..', 'engine.js'));
const ids = SJ.LAYERS.map(l => l.id);
const only = (...on) => Object.fromEntries(ids.map(i => [i, on.includes(i) ? 1 : 0]));
const hash = r => createHash('sha1').update(Buffer.from(r.L.buffer)).update(Buffer.from(r.R.buffer)).digest('hex').slice(0, 12);
let fail = 0; const check = (ok, msg) => { console.log((ok ? 'ok   ' : 'FAIL ') + msg); if (!ok) fail++; };

// 1. same seed + same options = same samples; a different seed differs
{ const o = { seed: 7, minutes: .5, layers: Object.fromEntries(ids.map(i => [i, 1])) };
  const a = hash(SJ.render(o)), b = hash(SJ.render(o)), c = hash(SJ.render({ ...o, seed: 8 }));
  check(a === b, `deterministic (${a})`); check(a !== c, 'a different seed gives different audio'); }

// 2. switching a layer on adds exactly that layer and changes nothing else (before reverb and mastering)
{ const base = { seed: 3, minutes: .4, reverb: 0, _raw: true };
  const ab = SJ.render({ ...base, layers: only('heart', 'drone', 'am') }), a = SJ.render({ ...base, layers: only('heart', 'drone') }), b = SJ.render({ ...base, layers: only('am') });
  let worst = 0; for (let i = 0; i < ab.L.length; i++) worst = Math.max(worst, Math.abs(ab.L[i] - a.L[i] - b.L[i]));
  check(worst < 1e-5, `layers are independent (largest difference ${worst.toExponential(1)})`); }

// 3. hits land on the 16th grid: find sharp onsets in percussive layers and measure the distance to the nearest 16th
function onsets(x, sr) {
  const hop = Math.round(.002 * sr), e = []; let y1 = 0, x1 = 0;
  for (let i = 0; i + hop < x.length; i += hop) { let s = 0; for (let k = i; k < i + hop; k++) { const h = x[k] - x1 + .95 * y1; x1 = x[k]; y1 = h; s += h * h; } e.push(s / hop); }
  const on = [], floor = 1e-7;
  for (let k = 15; k < e.length; k++) { let m = 0; for (let j = k - 15; j < k - 5; j++) m += e[j]; m /= 10; if (e[k] > floor && e[k] > 50 * (m + 1e-12) && (!on.length || k * hop - on[on.length - 1] > .05 * sr)) on.push(k * hop); }
  return on;
}
for (const [layer, opt] of [['heart', {}], ['sequencer', { pulse: 1 }], ['transmissions', { wet: 1 }], ['am', { wet: 1 }], ['weather', { wet: 1 }]]) {
  const bpm = 140, r = SJ.render({ seed: 11, minutes: 3, bpm, reverb: 0, _raw: true, layers: only(layer), ...opt }), s16 = 60 / bpm / 4 * r.sr;
  const mono = r.L.map((v, i) => v + r.R[i]), on = onsets(mono, r.sr);
  const near = on.filter(i => { const d = i % s16; return Math.min(d, s16 - d) / r.sr < .008; }).length;
  check(on.length > 3 && near / on.length > .8, `${layer}: ${near}/${on.length} sharp onsets within 8 ms of a 16th (chance would be ~15%)`);
}

// 4. pitches are in the key: the strongest spectral peaks of the pitched layers sit on notes of the scale
function spectrumPeaks(x, sr, n = 1 << 17) {
  const re = new Float64Array(n), im = new Float64Array(n), mags = new Float64Array(n / 2);
  for (let s = 0; s + n <= x.length; s += n / 2) {
    for (let k = 0; k < n; k++) { re[k] = x[s + k] * (.5 - .5 * Math.cos(2 * Math.PI * k / n)); im[k] = 0; }
    for (let i = 1, j = 0; i < n; i++) { let bit = n >> 1; for (; j & bit; bit >>= 1) j ^= bit; j ^= bit; if (i < j) { [re[i], re[j]] = [re[j], re[i]]; [im[i], im[j]] = [im[j], im[i]]; } }
    for (let len = 2; len <= n; len <<= 1) { const a = -2 * Math.PI / len, wr = Math.cos(a), wi = Math.sin(a), h = len >> 1; for (let i = 0; i < n; i += len) { let cr = 1, ci = 0; for (let j = 0; j < h; j++) { const p = i + j, q = p + h, tr = re[q] * cr - im[q] * ci, ti = re[q] * ci + im[q] * cr; re[q] = re[p] - tr; im[q] = im[p] - ti; re[p] += tr; im[p] += ti; const nr = cr * wr - ci * wi; ci = cr * wi + ci * wr; cr = nr; } } }
    for (let k = 0; k < n / 2; k++) mags[k] += Math.hypot(re[k], im[k]);
  }
  const pk = []; for (let k = 2; k < n / 2 - 2; k++) { const f = k * sr / n; if (f < 60 || f > 4000) continue; if (mags[k] > mags[k - 1] && mags[k] >= mags[k + 1] && mags[k] > mags[k - 2] && mags[k] >= mags[k + 2]) pk.push([mags[k], f]); }
  return pk.sort((a, b) => b[0] - a[0]).slice(0, 40).map(p => p[1]);
}
for (const [key, scale, set] of [['A', 'major', [9, 11, 1, 2, 4, 6, 8]], ['D', 'minor', [2, 4, 5, 7, 9, 10, 0]]]) {
  const r = SJ.render({ seed: 5, minutes: 1.5, key, scale, wet: 1, pulse: 1, reverb: 0, _raw: true, layers: only('drone', 'pad', 'shimmer', 'sequencer', 'weather', 'am', 'transmissions') });
  const peaks = spectrumPeaks(r.L.map((v, i) => v + r.R[i]), r.sr);
  const inKey = peaks.filter(f => { const m = 69 + 12 * Math.log2(f / 440), n = Math.round(m); return Math.abs(m - n) < .3 && set.includes(((n % 12) + 12) % 12); });
  check(inKey.length / peaks.length > .85, `${key} ${scale}: ${inKey.length}/${peaks.length} strongest peaks are notes of the scale (within 30 cents)`);
}
{ // the station clip is retuned too
  const r = SJ.render({ seed: 9, minutes: 1, key: 'E', wet: 1, reverb: 0, _raw: true, layers: only('broadcast') });
  const set = [4, 6, 8, 9, 11, 1, 3], peaks = spectrumPeaks(r.L.map((v, i) => v + r.R[i]), r.sr).slice(0, 20);
  const inKey = peaks.filter(f => { const m = 69 + 12 * Math.log2(f / 440), n = Math.round(m); return Math.abs(m - n) < .3 && set.includes(((n % 12) + 12) % 12); });
  check(inKey.length / peaks.length > .6, `broadcast in E major: ${inKey.length}/${peaks.length} strongest peaks are notes of the scale (it is a noisy, smeared station)`);
}
// 5. chunks join without a seam: in the continuous layers, the jump between samples at each chunk boundary is no
//    bigger than the jumps everywhere else
{ const bpm = 140, r = SJ.render({ seed: 4, minutes: 1, bpm, reverb: 0, _raw: true, layers: only('drone', 'pad', 'shimmer') }), x = r.L;
  const d = []; for (let i = 1; i < x.length; i++) d.push(Math.abs(x[i] - x[i - 1]));
  const sorted = d.slice().sort((a, b) => a - b), p999 = sorted[Math.floor(.999 * sorted.length)];
  let worst = 0, seams = 0; for (let b = SJ.CHUNK; b * 4 * 60 / bpm * r.sr < x.length - 1; b += SJ.CHUNK) { const i = Math.round(b * 4 * 60 / bpm * r.sr); worst = Math.max(worst, d[i - 1], d[i]); seams++; }
  check(worst <= p999, `no seams: the largest step at ${seams} chunk joins is ${worst.toExponential(2)}, the 99.9th percentile step elsewhere is ${p999.toExponential(2)}`); }

// 6. live changes apply from the next chunk, and leave everything else as it would have been
{ const o = { seed: 6, reverb: 0, _raw: true, layers: only('drone', 'heart') };
  const a = new SJ.Stream(o), b = new SJ.Stream(o); a.next(); b.next();
  b.set({ layers: { heart: 0 } }); const a2 = a.next(), b2 = b.next(), h = new SJ.Stream({ ...o, layers: only('heart') }); h.next(); const h2 = h.next();
  let worst = 0; for (let i = 0; i < a2.L.length; i++) worst = Math.max(worst, Math.abs(a2.L[i] - b2.L[i] - h2.L[i]));
  check(worst < 1e-5, `switching the heartbeat off mid-stream removes exactly the heartbeat from the next chunk (difference ${worst.toExponential(1)})`); }

// 7. the stream renders faster than it plays, with every layer on
{ const s = new SJ.Stream({ seed: 2, wet: .8, pulse: .8, layers: Object.fromEntries(ids.map(i => [i, 1])) }), sec = SJ.CHUNK * 4 * 60 / 140, times = [];
  for (let k = 0; k < 40; k++) { const t0 = performance.now(); s.next(); times.push((performance.now() - t0) / 1000); }
  const avg = times.reduce((a, b) => a + b) / times.length, worst = Math.max(...times);
  check(avg < sec / 3, `40 chunks with every layer: ${(avg * 1000).toFixed(0)} ms each on average, slowest ${(worst * 1000).toFixed(0)} ms, for ${(sec * 1000).toFixed(0)} ms of audio`); }

console.log(fail ? `${fail} failed` : 'all passed'); process.exit(fail ? 1 : 0);
