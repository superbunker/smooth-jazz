// engine.js — smooth-jazz: a seeded drone machine on a tempo grid. No dependencies.
// Layers: heartbeat, drone, pad, noise bed and dream crackle (from blebbing); AM noise, shortwave broadcast,
// stretched station, space weather, shimmer pad, sequencer, transmissions and tape (from ghost_shortwave / haunt).
// Everything is tuned to one key and placed on one tempo grid: slow things turn on bar lines, hits land on beats.
//
// One file, three ways to run it:
//   Web Worker  load this file's text as a worker; post { cmd: 'render', options }, get progress and a WAV back
//   Node        const { render, toWav } = require('./engine.js')      (bin/render.mjs writes WAVs)
//   page        <script src=engine.js> defines globalThis.SmoothJazz
//
// Same seed + same options = same audio, sample for sample, in a given JS engine.
// Each layer draws from its own random stream, so switching one layer on or off leaves the others as they were.
(function (root) {
'use strict';
const VERSION = '1.0.0';
const TAU = 2 * Math.PI;
let SR = 44100;            // the broadcast clips are made at 22050 (see atRate) and upsampled
const F = n => new Float32Array(Math.max(0, n | 0));
const F64 = n => new Float64Array(Math.max(0, n | 0));
const clamp = (x, a, b) => Math.min(b, Math.max(a, x));
const lerp = (a, b, x) => a + (b - a) * x;
const smoothstep = x => { x = clamp(x, 0, 1); return x * x * (3 - 2 * x); };

// ---------------- RNG (the same generator as haunt) ----------------
function RNG(seed) {
  let a = (seed >>> 0) || 1, spare = null;
  const next = () => { a = (a + 0x6D2B79F5) | 0; let t = Math.imul(a ^ (a >>> 15), 1 | a); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
  const r = {
    random: next,
    uniform: (lo = 0, hi = 1) => lo + (hi - lo) * next(),
    int: (lo, hi) => lo + Math.floor(next() * (hi - lo)),          // [lo, hi)
    normal: (mu = 0, sd = 1) => {
      if (spare !== null) { const s = spare; spare = null; return mu + sd * s; }
      let u, v, s; do { u = next() * 2 - 1; v = next() * 2 - 1; s = u * u + v * v; } while (s >= 1 || s === 0);
      const m = Math.sqrt(-2 * Math.log(s) / s); spare = v * m; return mu + sd * u * m;
    },
    choice: arr => arr[Math.floor(next() * arr.length)],
    poisson: lam => { const L = Math.exp(-lam); let k = 0, p = 1; do { k++; p *= next(); } while (p > L); return k - 1; },
    exponential: mean => -mean * Math.log(1 - next()),
  };
  r.noise = (n, sd = 1) => { const o = F(n); for (let i = 0; i < o.length; i++) o[i] = r.normal(0, sd); return o; };
  return r;
}
function hash32(a, b) { let h = Math.imul((a >>> 0) ^ 0x9e3779b9, 0x85ebca6b) ^ Math.imul((b >>> 0) + 0x632be59b, 0xc2b2ae35); h ^= h >>> 16; h = Math.imul(h, 0x7feb352d); h ^= h >>> 15; h = Math.imul(h, 0x846ca68b); h ^= h >>> 16; return (h >>> 0) || 1; }

// ---------------- helpers ----------------
const saw = ph => { const m = ph % TAU; return (m < 0 ? m + TAU : m) / Math.PI - 1; };
const sq = (ph, duty = .5) => { let m = ph % TAU; if (m < 0) m += TAU; return m < duty * TAU ? 1 : -1; };
function place(buf, i, s, g = 1) { i = Math.floor(i); if (i < 0 || i >= buf.length) return; const L = Math.min(s.length, buf.length - i); for (let k = 0; k < L; k++) buf[i + k] += s[k] * g; }
function maxAbs(x) { let m = 0; for (let i = 0; i < x.length; i++) { const v = Math.abs(x[i]); if (v > m) m = v; } return m; }
function normalize(x) { const m = maxAbs(x) + 1e-9; for (let i = 0; i < x.length; i++) x[i] /= m; return x; }
function scale(x, g) { const o = F(x.length); for (let i = 0; i < x.length; i++) o[i] = x[i] * g; return o; }
function hann(n, periodic = true) { const w = F64(n), d = periodic ? n : Math.max(1, n - 1); for (let i = 0; i < n; i++) w[i] = Math.max(0, 0.5 - 0.5 * Math.cos(TAU * i / d)); return w; }
function envInOut(r, L) { const p = r.uniform(.5, 3), o = F(L); for (let i = 0; i < L; i++) o[i] = Math.pow(Math.max(0, Math.sin(Math.PI * i / Math.max(1, L - 1))), p); return o; }
function sliceArr(x, s, L) { const o = F(L); for (let i = 0; i < L; i++) { const j = s + i; o[i] = j >= 0 && j < x.length ? x[j] : 0; } return o; }
function resample(x, ratio, n) { const o = F(n); for (let i = 0; i < n; i++) { const p = i * ratio, a = Math.floor(p), f = p - a; o[i] = (x[a] || 0) * (1 - f) + (x[a + 1] || 0) * f; } return o; }   // ratio < 1 plays slower and lower

// ---------------- filters ----------------
function coefs(type, f, Q) {
  f = Math.min(Math.max(f, 1), SR * 0.49);
  const w = TAU * f / SR, c = Math.cos(w), s = Math.sin(w), al = s / (2 * Q);
  let b0, b1, b2; const a0 = 1 + al, a1 = -2 * c, a2 = 1 - al;
  if (type === 'lp') { b0 = (1 - c) / 2; b1 = 1 - c; b2 = b0; }
  else if (type === 'hp') { b0 = (1 + c) / 2; b1 = -(1 + c); b2 = b0; }
  else if (type === 'bp') { b0 = al; b1 = 0; b2 = -al; }
  else { b0 = 1; b1 = -2 * c; b2 = 1; } // notch
  return [b0 / a0, b1 / a0, b2 / a0, a1 / a0, a2 / a0];
}
function Biquad() { this.x1 = this.x2 = this.y1 = this.y2 = 0; }
Biquad.prototype.run = function (x, co, out, s = 0, e = x.length) {   // out may be x itself
  const [b0, b1, b2, a1, a2] = co; let { x1, x2, y1, y2 } = this;
  for (let i = s; i < e; i++) { const xi = x[i]; const y = b0 * xi + b1 * x1 + b2 * x2 - a1 * y1 - a2 * y2; x2 = x1; x1 = xi; y2 = y1; y1 = y; out[i] = y; }
  Object.assign(this, { x1, x2, y1, y2 }); return out;
};
const QS = { 2: [Math.SQRT1_2], 4: [0.5412, 1.3066] };
function onePole(x, f, high) { const a = 1 - Math.exp(-TAU * f / SR), o = F(x.length); let y = 0; for (let i = 0; i < x.length; i++) { y += a * (x[i] - y); o[i] = high ? x[i] - y : y; } return o; }
function filt(x, type, f, order = 2) {
  if (order === 1) return onePole(x, f, type === 'hp');
  let o = x; for (const q of QS[order >= 3 ? 4 : 2]) o = new Biquad().run(o, coefs(type, f, q), F(x.length)); return o;
}
const lp = (x, f, o = 2) => filt(x, 'lp', f, o);
const hp = (x, f, o = 2) => filt(x, 'hp', f, o);
const bp = (x, lo, hi, o = 2) => lp(hp(x, lo, o), hi, o);
// in place, for long buffers
function lpIn(x, f) { new Biquad().run(x, coefs('lp', f, Math.SQRT1_2), x); return x; }
function hpIn(x, f) { new Biquad().run(x, coefs('hp', f, Math.SQRT1_2), x); return x; }
function bpIn(x, lo, hi) { return lpIn(hpIn(x, lo), hi); }
// a filter whose frequency (and Q) move over time: one coefficient set per block
function sweep(x, type, fFn, Q, block = 256, out = F(x.length)) {
  const b = new Biquad();
  for (let i = 0; i < x.length; i += block) b.run(x, coefs(type, fFn(i), typeof Q === 'function' ? Q(i) : Q), out, i, Math.min(x.length, i + block));
  return out;
}
function fbDelay(x, D, fb, damp = .5) { const y = F(x.length); let z = 0; for (let i = 0; i < x.length; i++) { const d = i >= D ? y[i - D] : 0; z = d * (1 - damp) + z * damp; y[i] = x[i] + z * fb; } return y; }
// Freeverb-style reverb: 8 damped combs and 4 allpasses. spread offsets the delay lengths for the second channel.
function freeverb(x, size = .88, damp = .45, spread = 0) {
  const combs = [1557, 1617, 1491, 1422, 1277, 1356, 1188, 1116].map(l => Math.floor((l + spread) * SR / 44100 * 1.6));
  const aps = [556, 441, 341, 225].map(l => Math.floor((l + spread) * SR / 44100));
  const n = x.length, out = F(n);
  for (const L of combs) { const buf = F64(L); let p = 0, z = 0; for (let i = 0; i < n; i++) { const y = buf[p]; z = y * (1 - damp) + z * damp; buf[p] = x[i] * .015 + z * size; out[i] += y; if (++p >= L) p = 0; } }
  for (const L of aps) { const buf = F64(L); let p = 0; for (let i = 0; i < n; i++) { const b = buf[p], y = -out[i] + b; buf[p] = out[i] + b * .5; out[i] = y; if (++p >= L) p = 0; } }
  return out;
}

// ---------------- FFT / STFT / Hilbert / stretch ----------------
function fft(re, im, inv) {
  const n = re.length;
  for (let i = 1, j = 0; i < n; i++) { let bit = n >> 1; for (; j & bit; bit >>= 1) j ^= bit; j ^= bit; if (i < j) { let t = re[i]; re[i] = re[j]; re[j] = t; t = im[i]; im[i] = im[j]; im[j] = t; } }
  for (let len = 2; len <= n; len <<= 1) {
    const ang = TAU / len * (inv ? 1 : -1), wr = Math.cos(ang), wi = Math.sin(ang), h = len >> 1;
    for (let i = 0; i < n; i += len) { let cr = 1, ci = 0; for (let j = 0; j < h; j++) { const a = i + j, b = a + h; const tr = re[b] * cr - im[b] * ci, ti = re[b] * ci + im[b] * cr; re[b] = re[a] - tr; im[b] = im[a] - ti; re[a] += tr; im[a] += ti; const nr = cr * wr - ci * wi; ci = cr * wi + ci * wr; cr = nr; } }
  }
  if (inv) for (let i = 0; i < n; i++) { re[i] /= n; im[i] /= n; }
}
function stft(x, nfft, hop) {
  const win = hann(nfft), bins = nfft / 2 + 1, T = Math.floor(x.length / hop) + 1, mag = [], ph = [];
  const r = F64(nfft), im = F64(nfft);
  for (let t = 0; t < T; t++) {
    const s = t * hop - nfft / 2;
    for (let k = 0; k < nfft; k++) { const j = s + k; r[k] = (j >= 0 && j < x.length ? x[j] : 0) * win[k]; im[k] = 0; }
    fft(r, im, false);
    const m = F64(bins), p = F64(bins);
    for (let k = 0; k < bins; k++) { m[k] = Math.hypot(r[k], im[k]); p[k] = Math.atan2(im[k], r[k]); }
    mag.push(m); ph.push(p);
  }
  return { mag, ph, T, bins };
}
function istft(mag, ph, nfft, hop, n) {
  const win = hann(nfft), bins = nfft / 2 + 1, out = F64(n + 2 * nfft), ws = F64(n + 2 * nfft), r = F64(nfft), im = F64(nfft);
  for (let t = 0; t < mag.length; t++) {
    for (let k = 0; k < bins; k++) { r[k] = mag[t][k] * Math.cos(ph[t][k]); im[k] = mag[t][k] * Math.sin(ph[t][k]); }
    im[0] = 0; im[nfft / 2] = 0;
    for (let k = 1; k < nfft / 2; k++) { r[nfft - k] = r[k]; im[nfft - k] = -im[k]; }
    fft(r, im, true);
    const s = t * hop;
    for (let k = 0; k < nfft; k++) { out[s + k] += r[k] * win[k]; ws[s + k] += win[k] * win[k]; }
  }
  const y = F(n); for (let i = 0; i < n; i++) { const j = i + nfft / 2; y[i] = ws[j] > 1e-6 ? out[j] / ws[j] : 0; } return y;
}
function ssbShift(x, dfFn) {   // mistuned single sideband: analytic signal * e^{j phase}
  let N = 1; while (N < x.length) N <<= 1;
  const re = F64(N), im = F64(N); re.set(x); fft(re, im, false);
  for (let k = 1; k < N / 2; k++) { re[k] *= 2; im[k] *= 2; } for (let k = N / 2 + 1; k < N; k++) { re[k] = 0; im[k] = 0; }
  fft(re, im, true);
  const o = F(x.length); let ph = 0;
  for (let i = 0; i < x.length; i++) { ph += TAU * dfFn(i) / SR; o[i] = re[i] * Math.cos(ph) - im[i] * Math.sin(ph); }
  return o;
}
function paulstretch(x, outLen, r, win = 8192) {   // extreme time-stretch with random phases
  const hop = win / 4, frames = Math.ceil(outLen / hop) + 1, hopIn = Math.max(1, (x.length - win) / frames), w = hann(win);
  const out = F(outLen + win), re = F64(win), im = F64(win), h = win / 2;
  for (let f = 0; f < frames; f++) {
    const s = Math.floor(f * hopIn);
    for (let k = 0; k < win; k++) { const j = s + k; re[k] = (j < x.length ? x[j] : 0) * w[k]; im[k] = 0; }
    fft(re, im, false);
    for (let k = 0; k <= h; k++) { const m = Math.hypot(re[k], im[k]), p = r.uniform(0, TAU); re[k] = m * Math.cos(p); im[k] = m * Math.sin(p); }
    im[0] = 0; im[h] = 0; for (let k = 1; k < h; k++) { re[win - k] = re[k]; im[win - k] = -im[k]; }
    fft(re, im, true);
    const o = f * hop; for (let k = 0; k < win && o + k < out.length; k++) out[o + k] += re[k] * w[k] / 1.5;
  }
  return out.subarray(0, outLen);
}

// =====================================================================
//  TUNING, TEMPO, PLAN
// =====================================================================
const NOTE = { c: 0, 'c#': 1, db: 1, d: 2, 'd#': 3, eb: 3, e: 4, f: 5, 'f#': 6, gb: 6, g: 7, 'g#': 8, ab: 8, a: 9, 'a#': 10, bb: 10, b: 11 };
const NOTE_NAMES = ['C', 'C#', 'D', 'Eb', 'E', 'F', 'F#', 'G', 'Ab', 'A', 'Bb', 'B'];
const SCALES = { major: [0, 2, 4, 5, 7, 9, 11], minor: [0, 2, 3, 5, 7, 8, 10] };
const PENTA = { major: [0, 2, 4, 7, 9], minor: [0, 3, 5, 7, 10] };
// pad chords, as semitones above the key's A3-ish register. The first major one is Blebbing's own chord.
const CHORDS = {
  major: [[0, 4, 7, 11, 12], [-3, 4, 7, 9, 12], [-7, 0, 4, 7, 11], [-5, 2, 7, 9, 12]],   // I maj7, vi7 colour, IV maj9, V sus
  minor: [[0, 3, 7, 10, 14], [-4, 0, 3, 7, 12], [-7, -4, 0, 3, 7], [-2, 2, 5, 10, 14]],  // i m9, VI maj7, iv m9, VII add9
};

function tuning(key, scaleName) {
  let semis = ((key - 9) % 12 + 12) % 12; if (semis > 6) semis -= 12;
  const rootHz = 55 * Math.pow(2, semis / 12);                 // A1 = 55 Hz; other keys sit within a tritone of it
  const sc = SCALES[scaleName], pent = PENTA[scaleName];
  const inSet = (n, set) => set.includes(((n % 12) + 12) % 12);
  const snapN = (f, set) => { const s = 12 * Math.log2(f / rootHz); let best = 0, bd = 1e9; for (let n = Math.floor(s) - 12; n <= Math.ceil(s) + 12; n++) if (inSet(n, set)) { const d = Math.abs(n - s); if (d < bd) { bd = d; best = n; } } return best; };
  const hzN = n => rootHz * Math.pow(2, n / 12);
  const t = {
    key, scale: scaleName, rootHz, name: NOTE_NAMES[key] + (scaleName === 'minor' ? ' minor' : ' major'),
    snap: (f, set = pent) => hzN(snapN(f, set)),                                  // nearest note of the set (pentatonic by default)
    pick: (r, lo, hi, set = pent) => hzN(snapN(r.uniform(lo, hi), set)),          // a random note of the set in a range
    step: (f, k, set = pent) => { let n = snapN(f, set); const d = Math.sign(k); for (let c = 0; c < Math.abs(k); c++) { do n += d; while (!inSet(n, set)); } return hzN(n); },   // k notes up or down the set
    notesIn: (lo, hi, set = pent) => { const o = []; for (let n = -36; n < 96; n++) { const f = hzN(n); if (inSet(n, set) && f >= lo && f <= hi) o.push(f); } return o; },
    hz: (semi, mult = 4) => rootHz * mult * Math.pow(2, semi / 12),             // chord semitone -> Hz; mult 4 puts A at 220
    chords: CHORDS[scaleName], scaleSet: sc, pentSet: pent,
  };
  return t;
}

function grid(bpm) {
  const beat = 60 / bpm, bar = 4 * beat;
  return {
    bpm, beat, bar,
    beatAt: k => Math.round(k * beat * SR),                // sample index of beat k
    barAt: b => Math.round(b * bar * SR),                  // sample index of bar b
    syncHz: hz => 1 / (Math.max(1, Math.round(1 / hz / bar)) * bar),   // the nearest rate that repeats in whole bars
  };
}

// a smooth 0..1 curve: random points every few bars (always on a multiple of 4 bars), eased between
function macroCurve(r, nBars, bias, swing, everyBars, g) {
  const pts = [0]; while (pts[pts.length - 1] < nBars) pts.push(pts[pts.length - 1] + Math.max(4, 4 * Math.round(everyBars * r.uniform(.6, 1.4) / 4)));
  const vals = pts.map(() => clamp(bias + r.uniform(-1, 1) * swing, 0, 1)), at = pts.map(b => g.barAt(b));
  let k = 0;
  return i => {
    if (i < at[k]) k = 0;
    while (k < at.length - 2 && at[k + 1] <= i) k++;
    return lerp(vals[k], vals[k + 1], smoothstep((i - at[k]) / (at[k + 1] - at[k])));
  };
}

const LAYERS = [
  // id, name, salt (its own random stream), default level, which group, what it is
  { id: 'heart', name: 'heartbeat', salt: 101, def: 1, group: 'blebbing', desc: 'lub on the beat, dub just after; the pulse can double it' },
  { id: 'drone', name: 'drone', salt: 102, def: 1, group: 'blebbing', desc: 'low root and fifth, breathing over 8 bars' },
  { id: 'pad', name: 'pad', salt: 103, def: 1, group: 'blebbing', desc: 'warm open chords, changing every 16 to 32 bars' },
  { id: 'bed', name: 'noise bed', salt: 104, def: 1, group: 'blebbing', desc: 'filtered noise, slowly sweeping' },
  { id: 'crackle', name: 'dream crackle', salt: 105, def: 1, group: 'blebbing', desc: 'faint distant static; each spell opens on the grid' },
  { id: 'am', name: 'AM noise', salt: 201, def: 1, group: 'radio', desc: 'hiss and fading, mains hum on the root, whistles parked on notes, dial sweeps and static on beats' },
  { id: 'broadcast', name: 'shortwave broadcast', salt: 202, def: 0, group: 'radio', desc: 'the junkyard station, looped by the bar and slowed down' },
  { id: 'stretch', name: 'stretched station', salt: 203, def: 0, group: 'radio', desc: 'a fragment of the station smeared out over 8 to 16 bars' },
  { id: 'weather', name: 'space weather', salt: 204, def: 0, group: 'radio', desc: 'whistlers, trills, heterodynes, crashes and flares' },
  { id: 'shimmer', name: 'shimmer pad', salt: 205, def: 0, group: 'space', desc: 'slow detuned space pad with a high shimmer, breathing on the half bar' },
  { id: 'sequencer', name: 'sequencer', salt: 206, def: 0, group: 'space', desc: 'a 16th-note arpeggio from the chord, echoing' },
  { id: 'transmissions', name: 'transmissions', salt: 207, def: 0, group: 'space', desc: 'chimes and PA voices, beeps, modem and data-tape chirps' },
  { id: 'tape', name: 'tape', salt: 208, def: 0, group: 'space', desc: 'wow, saturation, hiss, dropouts and stutters on the grid' },
];
const DEFAULTS = {
  seed: 112358, minutes: 2, bpm: 140, key: 'A', scale: 'major',
  mood: .22, wet: .35, pulse: .45,                          // where the three slow drift curves centre (0..1)
  reverb: .18, width: .8, masterDb: -1,
  layers: Object.fromEntries(LAYERS.map(l => [l.id, l.def])),   // level per layer; 0 = off
};

function normalizeOptions(p = {}) {
  const o = Object.assign({}, DEFAULTS, p);
  o.layers = Object.assign({}, DEFAULTS.layers, p.layers || {});
  for (const k in o.layers) o.layers[k] = clamp(+o.layers[k] || 0, 0, 2);
  o.seed = Math.floor(Math.abs(+o.seed || 0)) >>> 0;
  o.minutes = clamp(+o.minutes || DEFAULTS.minutes, .1, 12);
  o.bpm = clamp(+o.bpm || DEFAULTS.bpm, 40, 220);
  if (o.key === null || o.key === undefined || o.key === '' || o.key === 'seed') o.key = null;
  else if (typeof o.key === 'string') { const k = NOTE[o.key.trim().toLowerCase()]; if (k === undefined) throw new Error('unknown key: ' + o.key); o.key = k; }
  else o.key = ((Math.round(o.key) % 12) + 12) % 12;
  o.scale = o.scale === 'minor' ? 'minor' : 'major';
  for (const k of ['mood', 'wet', 'pulse']) o[k] = clamp(+o[k], 0, 1);
  o.reverb = clamp(+o.reverb, 0, 1); o.width = clamp(+o.width, 0, 1);
  return o;
}

// the shared structure every layer reads: tempo, key, drift curves, chord sections, and the mix buses
function plan(opts) {
  const o = normalizeOptions(opts), rs = RNG(hash32(o.seed, 0));
  const keyDraw = rs.int(0, 12), key = o.key === null ? keyDraw : o.key;
  const t = tuning(key, o.scale), g = grid(o.bpm);
  const nBars = Math.max(4, 4 * Math.round(o.minutes * 60 / g.bar / 4)), N = g.barAt(nBars);
  const mac = {};
  for (const [k, every, swing] of [['mood', 32, .18], ['wet', 24, .25], ['pulse', 32, .25]]) mac[k] = macroCurve(rs, nBars, o[k], swing, every, g);
  const sections = []; let b = 0, ci = 0;
  while (b < nBars) {
    const len = rs.choice([16, 24, 32]);
    sections.push({ b0: b, b1: Math.min(nBars, b + len), ci, chord: t.chords[ci] });
    b += len; ci = rs.choice(t.chords.map((_, i) => i).filter(i => i !== ci));
  }
  const chordAt = bar => { for (const s of sections) if (bar < s.b1) return s.chord; return sections[sections.length - 1].chord; };
  return {
    o, t, g, nBars, N, mac, sections, chordAt, events: {},
    dry: [F(N), F(N)], send: [F(N), F(N)],
    clipCache: [], nClips: clamp(Math.ceil(nBars / 32), 1, 3), clipBars: clamp(Math.floor(40 / g.bar), 4, 16),
  };
}

// ---------------- adding sound to the buses ----------------
function panGains(p, width) { p = clamp(p, -1, 1) * width; return [Math.cos((p + 1) * Math.PI / 4), Math.sin((p + 1) * Math.PI / 4)]; }
function addMono(ctx, x, at, p, gain, send = 0) {
  const [gl, gr] = panGains(p, ctx.o.width), s0 = Math.floor(at), [dl, dr] = ctx.dry, [sl, sr] = ctx.send, e = Math.min(x.length, ctx.N - s0);
  for (let k = Math.max(0, -s0); k < e; k++) {
    const v = x[k] * gain, i = s0 + k; dl[i] += v * gl; dr[i] += v * gr;
    if (send) { sl[i] += v * gl * send; sr[i] += v * gr * send; }
  }
}
function addStereo(ctx, L, R, at, gain, send = 0) {   // width narrows the stereo image towards the middle
  const w = ctx.o.width, s0 = Math.floor(at), [dl, dr] = ctx.dry, [sl, sr] = ctx.send, e = Math.min(L.length, ctx.N - s0);
  for (let k = Math.max(0, -s0); k < e; k++) {
    const m = (L[k] + R[k]) / 2, s = (L[k] - R[k]) / 2 * w, l = (m + s) * gain, r = (m - s) * gain, i = s0 + k;
    dl[i] += l; dr[i] += r; if (send) { sl[i] += l * send; sr[i] += r * send; }
  }
}
function addChannel(ctx, c, x, send = 0) { const d = ctx.dry[c], s = ctx.send[c]; for (let i = 0; i < Math.min(x.length, ctx.N); i++) { d[i] += x[i]; if (send) s[i] += x[i] * send; } }

// =====================================================================
//  BLEBBING LAYERS (ported from blebbing_sound.py, then put on the grid)
// =====================================================================
// heartbeat: lub on a beat, dub a 16th, 8th or dotted 8th later (whichever is nearest the original 0.27 s).
// The heart beats every bar, every two beats, or every two bars: whichever is nearest a resting heart rate,
// and a high pulse curve pushes it to the faster choice.
function heart(ctx, r, lvl) {
  const { g, mac } = ctx, n = Math.round(.45 * SR), th = F(n), k = Math.log(36 / 95) / .2; let ph = 0;
  for (let j = 0; j < n; j++) { const t = j / SR, f = 95 * Math.exp(k * Math.min(t, .2)); ph += TAU * f / SR; th[j] = Math.sin(ph) * Math.min(1, t / .012) * Math.exp(-t / .07); }
  const dub = [.25, .5, .75, 1].map(m => m * g.beat).reduce((a, b) => Math.abs(b - .27) < Math.abs(a - .27) ? b : a);
  let hits = 0;
  for (let kb = 0; kb < ctx.nBars * 4; kb++) {
    const i = g.beatAt(kb), p = mac.pulse(i), per = clamp(Math.pow(2, Math.round(Math.log2(g.bpm / (30 + 30 * p)))), 1, 8);
    if (kb % per) continue;
    const w = (.75 + .5 * p + .2 * mac.mood(i)) * r.uniform(.9, 1.05) * .55 * lvl;
    addMono(ctx, th, i, 0, .9 * w); addMono(ctx, th, i + Math.round(dub * SR), 0, .5 * w); hits++;
  }
  ctx.events.heartbeats = hits;
}

// drone: root, root again and a fifth. The second root is detuned so the two beat exactly once every two bars.
function drone(ctx, r, lvl) {
  const { g, mac, N, t } = ctx, R0 = t.rootHz, x = F(N), beatHz = 1 / (2 * g.bar);
  for (const [ratio, gain] of [[1, .14], [1 + beatHz / R0, .12], [1.498, .08]]) {
    const f0 = R0 * ratio, vr = r.uniform(.02, .06); let a = r.uniform(0, 6.3), b = r.uniform(0, 6.3), m = 0;
    for (let i = 0; i < N; i++) {
      if ((i & 63) === 0) m = mac.mood(i) * .4;            // the ominous end blends triangle towards saw
      const f = f0 * (1 + .002 * Math.sin(TAU * vr * i / SR)), d = TAU * f / SR;
      a += d; b += d; if (a > TAU) a -= TAU; if (b > TAU) b -= TAU;
      const tri = 2 * Math.abs(a / Math.PI - 1) - 1, sw = b / Math.PI - 1;
      x[i] += (tri + (sw - tri) * m) * gain;
    }
  }
  const lfo = g.syncHz(.04);
  sweep(x, 'lp', i => lerp(170, 420, mac.mood(i)) + 80 * Math.sin(TAU * lfo * i / SR), i => lerp(3, 7, mac.mood(i)), 256, x);
  const P = g.barAt(8);
  for (let i = 0; i < N; i++) x[i] *= .85 + .15 * Math.cos(TAU * i / P);   // rolls in and out over 8 bars
  addMono(ctx, x, 0, 0, 1.6 * lvl);
}

// pad: five sine voices per chord, each with a slow tremolo that repeats in whole bars; chords cross-fade over the bar line
function pad(ctx, r, lvl) {
  const { g, mac, N, t, sections } = ctx, L = F(N), R = F(N), xf = Math.max(1, Math.round(9 / g.bar)) * g.bar, gains = [.02, .016, .016, .01, .008];
  for (const s of sections) {
    const st = s.b0 * g.bar, en = s.b1 * g.bar, i0 = Math.max(0, Math.floor((st - xf / 2) * SR)), i1 = Math.min(N, Math.ceil((en + xf / 2) * SR));
    s.chord.forEach((semi, v) => {
      const f = t.hz(semi, 4) * Math.pow(2, r.normal(0, 4) / 1200), tr = g.syncHz(.03 + v * .017), tp = r.uniform(0, 6.3), vp = r.uniform(0, 6.3), gv = gains[v % 5];
      const [gl, gr] = panGains(-.7 + 1.4 * v / Math.max(1, s.chord.length - 1), ctx.o.width);
      for (let i = i0; i < i1; i++) {
        const tt = i / SR, w = smoothstep((tt - st + xf / 2) / xf) * (1 - smoothstep((tt - en + xf / 2) / xf));
        const y = Math.sin(TAU * f * tt + vp) * (1 + .9 * Math.sin(TAU * tr * tt + tp)) * gv * w;
        L[i] += y * gl; R[i] += y * gr;
      }
    });
  }
  lpIn(L, 1400); lpIn(R, 1400);
  for (let i = 0; i < N; i += 64) { const lv = (1 - .6 * mac.mood(i)) * 1.6 * lvl; for (let k = i; k < Math.min(N, i + 64); k++) { L[k] *= lv; R[k] *= lv; } }
  addChannel(ctx, 0, L, 1); addChannel(ctx, 1, R, 1);
}

// noise bed: band-passed noise, its centre sweeping once every few bars
function bed(ctx, r, lvl) {
  const { g, mac, N } = ctx, rate = g.syncHz(.05);
  for (let c = 0; c < 2; c++) {
    const x = r.noise(N), m = c ? 1.04 : 1;
    sweep(x, 'bp', i => (600 + 150 * Math.sin(TAU * rate * i / SR)) * m, 7, 256, x);
    for (let i = 0; i < N; i += 64) { const lv = lerp(.011, .022, mac.wet(i)) * .9 * lvl; for (let k = i; k < Math.min(N, i + 64); k++) x[k] *= lv; }
    addChannel(ctx, c, x);
  }
}

// dream crackle: spells of faint radio static. Each spell opens with a pop on a 16th and drops a few more pops on 16ths;
// the clicks in between stay random, and the spell drifts in and out like a weak station.
function crackle(ctx, r, lvl) {
  const { g, mac, N } = ctx, s16 = g.beat / 4, snap = t => Math.ceil(t / s16 - 1e-9) * s16;
  const cn = Math.round(.004 * SR), click = F(cn); for (let k = 0; k < cn; k++) click[k] = r.normal() * Math.exp(-k / (.0008 * SR));
  let t = snap(r.uniform(2, 8)), spells = 0;
  while (t < N / SR) {
    const i = Math.round(t * SR), dur = r.uniform(.6, 3.5), n = Math.round(dur * SR), x = F(n + cn), acc = F(n + cn);
    const k = r.poisson(r.uniform(25, 140) * dur);
    for (let q = 0; q < k; q++) place(x, r.int(0, n), click, Math.pow(r.uniform(.2, 1), 3) * (r.random() < .5 ? -1 : 1));
    place(acc, 0, click, r.random() < .5 ? -1 : 1);
    for (let q = 1; q * s16 < dur; q++) if (r.random() < .25) place(acc, Math.round(q * s16 * SR), click, r.uniform(.4, .9) * (r.random() < .5 ? -1 : 1));
    for (let j = 0; j < n; j++) x[j] += r.normal(0, .25 * .05);
    const y = lp(bp(x, 900, 4200), 3000), ya = lp(bp(acc, 900, 4200), 3000), fr = r.uniform(.5, 2), fp = r.uniform(0, 6.3);
    for (let j = 0; j < y.length; j++) { const tt = Math.min(1, j / n); y[j] = y[j] * Math.pow(Math.sin(Math.PI * tt), 1.5) * (.6 + .4 * Math.sin(TAU * fr * tt * dur + fp)) + ya[j] * .8; }
    addMono(ctx, y, i, r.uniform(-.7, .7), .08 * lvl, 1); spells++;
    t = snap(t + dur + r.exponential(lerp(16, 8, mac.wet(Math.min(N - 1, i)))));
  }
  ctx.events.crackle = spells;
}

// =====================================================================
//  RADIO LAYERS
// =====================================================================
// AM noise: hiss with slow fading, mains hum on the root, whistles parked on notes of the scale,
// the dial sweeping between stations (starting on a beat, landing on a note), and static crashes on beats.
function amNoise(ctx, r, lvl) {
  const { g, mac, N, t, nBars } = ctx, B = 256, nb = Math.ceil(N / B) + 1;
  const wand = F(nb); { const a = 1 - Math.exp(-TAU * .05 * B / SR); let y = 0; for (let k = 0; k < nb; k++) { y += a * (r.normal() - y); wand[k] = Math.abs(y); } normalize(wand); }
  const fadeP = g.barAt(4), fph = r.uniform(0, 1);
  for (let c = 0; c < 2; c++) {                                          // hiss, fading every 4 bars and wandering
    const x = bpIn(r.noise(N), 300, 3500);
    for (let i = 0; i < N; i += 64) {
      const wl = (.6 + .8 * mac.wet(i)) * .024 * lvl;
      for (let k = i; k < Math.min(N, i + 64); k++) { const q = .5 + .5 * Math.cos(TAU * (k / fadeP + fph)); x[k] *= (.3 + .7 * q * q) * (.5 + .5 * wand[(k / B) | 0]) * wl; }
    }
    addChannel(ctx, c, x, .15);
  }
  { const hf = t.rootHz * 2, hum = F(N), P8 = g.barAt(8); let ph = 0;   // mains hum on the root, with its octave and fifth
    for (let i = 0; i < N; i++) { ph += TAU * hf / SR; if (ph > TAU) ph -= TAU; hum[i] = Math.tanh(1.5 * (Math.sin(ph) + .5 * Math.sin(2 * ph) + .3 * Math.sin(3 * ph))) * (.7 + .3 * Math.cos(TAU * i / P8)); }
    addMono(ctx, hum, 0, 0, .006 * lvl); }
  for (let c = 0, nc = Math.max(1, Math.round(nBars / 12)); c < nc; c++) {   // carriers: whistles held on a note for bars at a time
    const b0 = r.int(0, Math.max(1, nBars - 4)), lenB = r.int(4, 13), fb = r.int(2, 4), f = t.pick(r, 1000, 2600), wr = r.uniform(.1, .3), gn = r.uniform(.002, .005), p = r.uniform(-.5, .5);
    const n = g.barAt(lenB), fn = g.barAt(fb), x = F(n); let ph = 0;
    for (let j = 0; j < n; j++) { ph += TAU * f * (1 + .0017 * Math.sin(TAU * wr * j / SR)) / SR; x[j] = Math.sin(ph) * smoothstep(j / fn) * smoothstep((n - j) / fn); }
    addMono(ctx, x, g.barAt(b0), p, gn * lvl, .3);
  }
  let sweeps = 0, crashes = 0;
  const s16 = Math.round(g.beat / 4 * SR);
  for (let b = 0; b < nBars; b++) {                                      // the dial: a whistle gliding onto a note, other stations flicking past in 16ths
    if (r.random() >= .08 + .12 * mac.wet(g.barAt(b))) continue;
    const at = g.beatAt(b * 4 + r.int(0, 4)), n = Math.round(r.choice([1, 2, 2, 3]) * g.beat * SR), fa = t.pick(r, 600, 3000), fz = t.pick(r, 600, 3000), x = F(n);
    const atk = Math.round(.01 * SR), rel = Math.round(.015 * SR); let ph = 0;
    for (let j = 0; j < n; j++) { ph += TAU * fa * Math.pow(fz / fa, Math.min(1, j / (n * .8))) / SR; x[j] = Math.sin(ph) * Math.min(1, j / atk, (n - 1 - j) / rel) * .02; }
    for (let q = 0; q * s16 < n; q++) if (r.random() < .6) { const nz = bp(r.noise(s16), fz * .7, fz * 1.4); for (let k = 0; k < s16 && q * s16 + k < n; k++) x[q * s16 + k] += nz[k] * Math.exp(-k / (s16 * .35)) * .05; }
    addMono(ctx, x, at, r.uniform(-.6, .6), lvl, .3); sweeps++;
  }
  for (let kb = 0; kb < nBars * 4; kb++) {                               // static crashes, on beats
    const i = g.beatAt(kb); if (r.random() >= .03 + .05 * mac.wet(i)) continue;
    const n = Math.round(r.uniform(.1, .35) * SR), x = r.noise(n), d = r.uniform(4, 10);
    for (let j = 0; j < n; j++) x[j] *= Math.exp(-d * j / n) * (r.random() < .02 ? 3 : 1);
    addMono(ctx, bp(x, 200, 4000), i, r.uniform(-.7, .7), r.uniform(.03, .08) * lvl, .3); crashes++;
  }
  ctx.events.dialSweeps = sweeps; ctx.events.staticCrashes = crashes;
}

// ---------------------------------------------------------------------
// the junkyard station (from haunt's shortwave bed), retuned: its metal, clangs, drones, whistles, buzzes and the
// big band on the second station all take their pitches from the key, and its beat runs at the piece's tempo
// (or half of it). The babbling voices chant on notes of the key. Made at 22050 Hz, so call it inside atRate(22050, ...).
// ---------------------------------------------------------------------
function atRate(sr, fn) { const old = SR; SR = sr; try { return fn(); } finally { SR = old; } }
function station(seed, DUR, bpm, t) {
  const R = RNG(seed), N = Math.floor(SR * DUR);

  // ---------- 1. source loop: junk-metal hits and thuds on the beat ----------
  function metalHit(f0, dur, bright) {
    const n = Math.floor(dur * SR), o = F(n), ratios = [1, 2.76, 5.40, 8.93, 13.34];
    for (let k = 0; k < 4; k++) ratios.push(R.uniform(1.3, 11));
    ratios.forEach((rt, i) => {
      const fr = i ? t.snap(f0 * rt, t.scaleSet) : f0;   // overtones snapped to the scale: a tuned junk gamelan
      const decay = R.uniform(1.5, 9) * (1 + i * .6), ph = R.uniform(0, 6.3), amp = 1 / (1 + i * (1.6 - bright)), w = TAU * fr / SR;
      if (fr > SR / 2) return; const m = Math.exp(-decay / SR); let e = amp;
      for (let j = 0; j < n; j++) { o[j] += Math.sin(w * j + ph) * e; e *= m; }
    });
    for (let j = 0; j < Math.floor(.004 * SR); j++) o[j] += R.normal(0, .6);
    return o;
  }
  const low = t.snap(40, [0]);
  function thud(dur = .4) { const n = Math.floor(dur * SR), o = F(n); let ph = 0; for (let j = 0; j < n; j++) { const tt = j / SR; ph += TAU * (low * (1 + 1.4 * Math.exp(-tt * 8))) / SR; o[j] = Math.sin(ph) * Math.exp(-tt * 9); } return o; }
  let src = F(N + 3 * SR);
  const scale6 = t.notesIn(215, 450).slice(0, 6).map(v => v * Math.pow(2, R.normal(0, 5) / 1200));
  const beat = 60 / bpm;
  let pos = 0;
  while (pos < DUR) {
    const i = Math.floor(pos * SR), k = Math.round(pos / (beat / 2));
    if (k % 4 === 0) place(src, i, thud(), .9);
    if (R.random() < .7) place(src, i, metalHit(R.choice(scale6) * R.choice([.5, 1, 1, 2]), 1.2, R.uniform(.3, 1)), R.uniform(.2, .5));
    if (R.random() < .35) { const n = Math.floor(.08 * SR), w = hann(n, false), s = bp(R.noise(n, .3), 3000, 7000); for (let j = 0; j < n; j++) s[j] *= w[j]; place(src, i, s); }
    pos += beat / 2 * R.choice([1, 1, 1, .5, 1.5]);
  }
  src = src.slice(0, N);
  { let ph = 0; for (let j = 0; j < N; j++) { const tt = j / SR; ph += TAU * scale6[0] / 2 * (1 + .002 * Math.sin(TAU * .3 * tt)) / SR; src[j] += saw(ph) * .08; } }

  // ---------- 1b. percussion: clangs, scrapes, drum hits, rattles on a 16th grid ----------
  function clang(f0, dur = .5, tuned = true) { const n = Math.floor(dur * SR), o = F(n); for (const rt of [1, 2.32, 4.25, 6.63, 9.38]) { const fr = tuned && rt > 1 ? t.snap(f0 * rt, t.scaleSet) : f0 * rt; if (fr > SR / 2) continue; const w = TAU * fr / SR, m = Math.exp(-(12 + 4 * rt) / SR); let e = 1; for (let j = 0; j < n; j++) { o[j] += Math.sin(w * j) * e; e *= m; } } for (let j = 0; j < Math.min(60, n); j++) o[j] += R.normal(); return o; }
  function scrape(dur = .25) { const n = Math.floor(dur * SR), fc = R.uniform(1500, 4000), am = R.uniform(25, 70), s = bp(R.noise(n), fc * .7, fc * 1.3), w = hann(n, false); for (let j = 0; j < n; j++) s[j] *= (sq(TAU * am * j / SR) > 0 ? 1 : 0) * w[j]; return s; }
  function drumHit(dur = .35) { const n = Math.floor(dur * SR), o = F(n), f1 = t.pick(R, 70, 110, [0, 7]), f2 = f1 * 3; for (let j = 0; j < n; j++) { const tt = j / SR; o[j] = (Math.sin(TAU * f1 * tt) + .4 * Math.sin(TAU * f2 * tt)) * Math.exp(-tt * 10) + R.normal(0, .3) * Math.exp(-tt * 40); } return o; }
  function rattle(dur = .15) { const n = Math.floor(dur * SR), o = F(n), c = R.int(5, 14); for (let k = 0; k < c; k++) place(o, R.int(0, n - 200), clang(R.uniform(1500, 3500), 200 / SR, false), R.uniform(.1, .4)); return o; }
  const voices = { clang: () => clang(t.pick(R, 300, 900)), scrape, drum: drumHit, rattle };
  const step = beat / 4;
  let perc = F(N + 3 * SR);
  const pats = {}; for (const [k, p] of [['drum', .45], ['clang', .5], ['rattle', .5], ['scrape', .3]]) pats[k] = Array.from({ length: 16 }, () => R.random() < p);
  pats.drum[0] = true;
  for (let s = 0; s < Math.floor(DUR / step); s++) {
    if (s % 64 === 0 && R.random() < .5) { const k = R.choice(Object.keys(pats)); pats[k] = pats[k].map(v => v !== (R.random() < .2)); }
    const i = Math.floor((s * step + R.normal(0, .004)) * SR); if (i < 0) continue;
    for (const k in pats) if (pats[k][s % 16] && R.random() < .9) place(perc, i, voices[k](), R.uniform(.3, .7));
  }
  perc = normalize(perc.slice(0, N));
  for (let j = 0; j < N; j++) src[j] += perc[j] * 1.2;

  // ---------- 1c. babble: formant-filtered voice-like syllables, chanting on notes of the key ----------
  const VOWELS = [[730, 1090, 2440], [270, 2290, 3010], [300, 870, 2240], [530, 1840, 2480], [570, 840, 2410]];
  function babble(n, f0b) {
    const wob = onePole(R.noise(n, 8), 3), glot = F(n); let ph = 0;
    for (let j = 0; j < n; j++) { ph += TAU * f0b * (1 + .03 * wob[j]) / SR; glot[j] = saw(ph) + R.normal(0, .1); }
    const out = F(n), seg = Math.floor(R.uniform(.08, .18) * SR);
    for (let b = 0; b < n; b += seg) {
      const Fm = R.choice(VOWELS), gl = glot.subarray(b, Math.min(n, b + seg)), on = R.random() < .8; if (!on) continue;
      const w = hann(gl.length, false);
      Fm.forEach((f, k) => { const y = bp(gl, f * .9, f * 1.1); for (let j = 0; j < gl.length; j++) out[b + j] += y[j] / (k + 1) * w[j]; });
    }
    return out;
  }
  const vox = F(N);
  for (let c = 0; c < Math.floor(DUR / 2); c++) {
    const L = Math.min(N - 1, Math.floor(R.uniform(2, 7) * SR)), s0 = R.int(0, N - L);
    // the classic mistuned-sideband voice, but shifted by a whole multiple of its pitch, so its overtones stay harmonic
    const f0b = t.pick(R, 90, 220, t.scaleSet), base = f0b * R.choice([-1, 1, 1, 2]), wf = R.uniform(.05, .3);
    let v = ssbShift(babble(L, f0b), i => base + 1.5 * Math.sin(TAU * wf * i / SR));
    v = normalize(bp(v, 400, 2400, 4)); const gn = R.uniform(.25, .6), w = hann(L, false);
    for (let j = 0; j < L; j++) vox[s0 + j] += v[j] * Math.sqrt(w[j]) * gn;
  }

  // ---------- 2. spectral degradation: STFT blur across frequency, coarse quantising, drifting holes ----------
  const nfft = 1024, hop = 256, S = nfft / 2;
  let { mag, T, bins } = stft(src, nfft, hop);
  mag = mag.map(m => {
    const o = F64(bins);
    for (let k = 0; k < bins; k++) { let s = 0; for (let d = -2; d <= 2; d++) { const kk = k + d; if (kk >= 0 && kk < bins) s += m[kk]; } const v = s / 5 / S; const q = Math.round(Math.sqrt(v) * 6) / 6; o[k] = q * q * S; }
    return o;
  });
  const outF = []; let j = 0;
  while (outF.length < T) {
    const rr = R.random();
    if (rr < .025) { const L = R.int(3, 20), reps = R.int(2, 6); for (let k = 0; k < reps; k++) for (let q = 0; q < L && j + q < T; q++) outF.push(mag[j + q]); j += L; }
    else if (rr < .04) j += R.int(5, 40);
    else if (rr < .05) { const L = R.int(10, 60), avg = F64(bins); let c = 0; for (let q = 0; q < 4 && j + q < T; q++, c++) for (let k = 0; k < bins; k++) avg[k] += mag[j + q][k]; const gn = R.uniform(.6, 1.2) / Math.max(1, c); const fr = avg.map(v => v * gn); for (let q = 0; q < L; q++) outF.push(fr); }
    else { outF.push(mag[Math.min(j, T - 1)]); j++; }
    if (j >= T) j = R.int(0, Math.floor(T / 2));
  }
  mag = outF.slice(0, T).map(m => m.slice());
  for (let h = 0; h < 6; h++) {
    const c = R.int(10, bins - 10), w = R.int(2, 12), amp = R.int(3, 30), rate = R.uniform(1, 6);
    for (let tt = 0; tt < T; tt++) { const lo = Math.min(bins - 1, Math.max(0, c + Math.trunc(Math.sin(rate * tt / (T - 1)) * amp))); for (let k = lo; k < Math.min(bins, lo + w); k++) mag[tt][k] *= .05; }
  }
  let ph = mag.map(() => { const p = F64(bins); for (let k = 0; k < bins; k++) p[k] = R.uniform(0, TAU); return p; });
  for (let it = 0; it < 4; it++) { const x = istft(mag, ph, nfft, hop, N); ph = stft(x, nfft, hop).ph.slice(0, T); }
  let x = normalize(istft(mag, ph, nfft, hop, N));
  for (let i = 0; i < N; i++) x[i] = x[i] * .5 + perc[i] * .85;

  // ---------- 3. distance: band-limit, fading, sweeping notch, saturation, a heterodyne held on a note ----------
  x = bp(x, 250, 2800, 4);
  let fade = onePole(R.noise(N), .4); for (let i = 0; i < N; i++) fade[i] = Math.abs(fade[i]);
  { const m = maxAbs(fade) + 1e-9; for (let i = 0; i < N; i++) fade[i] = .15 + fade[i] / m; }
  for (let i = 0; i < N; i++) x[i] *= fade[i];
  { const b = new Biquad(), y = F(N); for (let i = 0; i < N; i += 512) b.run(x, coefs('notch', 900 + 700 * Math.sin(TAU * .07 * i / SR + 1), 2), y, i, Math.min(N, i + 512)); x = y; }
  for (let i = 0; i < N; i++) x[i] = Math.tanh(x[i] * 2.5);
  const het = F(N); { const hf = t.pick(R, 1100, 1700); let p = 0, drift = 0; for (let i = 0; i < N; i++) { drift = drift * .9999 + R.normal(0, .02); p += TAU * (hf * (1 + .004 * Math.sin(TAU * .013 * i / SR)) + drift) / SR; het[i] = .025 * Math.sin(p); } }
  const hiss = bp(R.noise(N, .06), 300, 3500);
  const pops = F(N); { let y = 0; for (let i = 0; i < N; i++) { const v = R.random() < .0006 ? R.normal(0, 1.5) : 0; y = v + .9 * y; pops[i] = y; } }
  const tune = F(N);
  for (let c = 0; c < 2; c++) { const s = R.int(0, N - 2 * SR), L = Math.floor(R.uniform(.6, 1.5) * SR), f1 = t.pick(R, 300, 3000), f2 = t.pick(R, 300, 3000), w = hann(L, false); let p = 0; for (let k = 0; k < L; k++) { p += TAU * f1 * Math.pow(f2 / f1, Math.min(1, k / (.8 * L))) / SR; tune[s + k] = .15 * Math.sin(p) * w[k]; } }

  // ---------- 4. tremolo at a wandering rate, plus runs of short filtered-noise ticks ----------
  const rateN = onePole(R.noise(N, 30), .05), rate = F(N);
  for (let i = 0; i < N; i++) rate[i] = Math.min(4, Math.max(.2, .2 + 2 * Math.abs(rateN[i])));
  { let p = 0; for (let i = 0; i < N; i++) { p += TAU * rate[i] / SR; x[i] *= .55 + .45 * Math.pow(Math.sin(p), 3); } }
  const wood = F(N);
  for (let c = 0; c < Math.floor(DUR / 10); c++) {
    const s0 = R.int(0, N - 4 * SR), L = Math.floor(R.uniform(1, 4) * SR); let p = 0;
    while (p < L) { const w = Math.floor(R.uniform(.005, .03) * SR), fc = R.uniform(400, 3200), b = bp(R.noise(w), fc * .8, fc * 1.2), hw = hann(w, false), gn = Math.pow(R.uniform(), 2) * .06; for (let k = 0; k < w; k++) if (s0 + p + k < N) wood[s0 + p + k] += b[k] * hw[k] * gn; p += Math.floor(SR / R.uniform(4, 20)); }
  }
  let burst = F(N);
  for (let c = 0; c < Math.floor(DUR / 5); c++) { const s = R.int(0, N - SR), L = Math.floor(R.uniform(.05, .6) * SR), d = R.uniform(2, 8), gn = R.uniform(.2, .7); for (let k = 0; k < L; k++) burst[s + k] += R.normal() * Math.exp(-d * k / L) * gn; }
  burst = bp(burst, 200, 3500);
  const vfade = F(N); { let p = 0; for (let i = 0; i < N; i++) { p += TAU * rate[N - 1 - i] / SR * .37; vfade[i] = .3 + .7 * Math.abs(Math.sin(p)); } }

  // ---------- 5. a second station bleeding in: big-band stabs on the piece's chords ----------
  function bigband(n) {
    const dur = n / SR, o = F(n), q = beat;
    let p = 0;
    while (p < dur) {
      const ch = R.choice(t.chords), L = Math.floor(2 * q * SR), i = Math.floor(p * SR), dec = R.uniform(.5, 2), stab = R.random() < .5;
      const phs = ch.map(() => R.uniform(0, 6)), fr = ch.map(c => t.hz(c, 4));
      for (let j = 0; j < L && i + j < n; j++) {
        const tt = j / SR, vib = 1 + .004 * Math.sin(TAU * 5.5 * tt); let b = 0;
        for (let c = 0; c < fr.length; c++) { phs[c] += TAU * fr[c] * vib / SR; b += saw(phs[c]); }
        let env = Math.min(1, tt * 20) * Math.exp(-tt * dec); if (stab && (tt % q) >= q * .6) env = 0;
        o[i + j] += b * env * .15;
      }
      for (let b = 0; b < 2; b++) {
        const bf = t.hz(R.choice(ch), 2), bl = Math.floor(q * SR), jj = i + b * bl;
        for (let m = 0; m < bl && jj + m < n; m++) o[jj + m] += Math.sin(TAU * bf * m / SR) * Math.exp(-m / SR * 4) * .5;
        for (const sw of [0, 2 / 3]) { const h = jj + Math.floor(sw * q * SR); if (h + 2000 < n) { const nz = hp(R.noise(2000, .15), 6000); for (let m = 0; m < 2000; m++) o[h + m] += nz[m] * Math.exp(-m / 400); } }
      }
      p += 2 * q;
    }
    const st = stft(o, 4096, 1024), M = st.mag.map((_, tt) => { const rr = F64(st.bins); for (let kk = 0; kk < st.bins; kk++) { let s = 0; for (let d = -3; d <= 2; d++) { const t2 = tt + d; if (t2 >= 0 && t2 < st.T) s += st.mag[t2][kk]; } rr[kk] = s / 6; } return rr; });
    const P = st.ph.map(pp => { const rr = F64(st.bins); for (let kk = 0; kk < st.bins; kk++) rr[kk] = pp[kk] * .3 + R.random() * 4; return rr; });
    let y = istft(M, P, 4096, 1024, n);
    y = ssbShift(y, i => Math.sin(TAU * .11 * i / SR));            // only a hertz off, so it stays in tune
    return normalize(y);
  }
  const jazz = F(N);
  for (let c = 0; c < Math.max(1, Math.floor(DUR / 15)); c++) {
    const L = Math.min(N - 1, Math.floor(R.uniform(5, 12) * SR)), s0 = R.int(0, N - L), jz = bp(bigband(L), 300, 3000, 4), gn = R.uniform(.3, .6);
    for (let k = 0; k < L; k++) jazz[s0 + k] += jz[k] * Math.pow(Math.sin(Math.PI * k / (L - 1)), 2) * gn;
  }

  // ---------- 6. interference: keyed buzzes on the root or fifth, trills between notes, whistlers, a flare ----------
  const wx = F(N);
  for (let c = 0; c < Math.floor(DUR / 6); c++) {
    const L = Math.floor(R.uniform(1, 6) * SR), s0 = R.int(0, N - L), f = t.pick(R, 45, 180, [0, 7]), duty = R.uniform(.1, .5), keyed = R.random() < .5, kf = R.choice([2, 4]) / beat;
    let bz = F(L); for (let k = 0; k < L; k++) { bz[k] = sq(TAU * f * k / SR, duty); if (keyed && sq(TAU * kf * k / SR) < 0) bz[k] = 0; }
    bz = bp(bz, 300, 2500); const e = envInOut(R, L), gn = R.uniform(.03, .12); for (let k = 0; k < L; k++) wx[s0 + k] += bz[k] * e[k] * gn;
  }
  for (let c = 0; c < Math.floor(DUR / 5); c++) {
    const L = Math.floor(R.uniform(.5, 3) * SR), s0 = R.int(0, N - L), fa = t.pick(R, 500, 2500), fb = t.step(fa, R.choice([1, -1])), tr = R.choice([2, 4]) / beat, e = envInOut(R, L), gn = R.uniform(.02, .08); let p = 0;
    for (let k = 0; k < L; k++) { p += TAU * (sq(TAU * tr * k / SR) > 0 ? fa : fb) / SR; wx[s0 + k] += Math.sin(p) * e[k] * gn; }
  }
  for (let c = 0; c < Math.floor(DUR / 8); c++) {
    const L = Math.floor(R.uniform(.6, 2) * SR), s0 = R.int(0, N - L), fa = R.uniform(3000, 6000), fb = t.pick(R, 300, 900), e = envInOut(R, L); let p = 0;
    for (let k = 0; k < L; k++) { p += TAU * fa * Math.pow(fb / fa, Math.min(1, k / (.85 * L))) / SR; wx[s0 + k] += Math.sin(p) * e[k] * .05; }
  }
  const flare = F(N).fill(1);
  for (let c = 0; c < Math.max(1, Math.floor(DUR / 25)); c++) {
    const L = Math.floor(R.uniform(4, 9) * SR), s0 = R.int(0, N - L), e1 = envInOut(R, L), e2 = envInOut(R, L), surge = bp(R.noise(L), 150, 4000), fl = R.uniform(8, 30);
    for (let k = 0; k < L; k++) { flare[s0 + k] *= 1 - .9 * e1[k]; wx[s0 + k] += surge[k] * e2[k] * Math.abs(Math.sin(fl * k / L)) * .25; }
  }

  let mix = F(N);
  for (let i = 0; i < N; i++) mix[i] = (x[i] * .7 + jazz[i]) * flare[i] + wx[i] + vox[i] * vfade[i] * 1.4 + wood[i] + burst[i] * .35 + het[i] + hiss[i] * (1.3 - fade[i] * .8) + pops[i] * .3 + tune[i];
  mix = lp(mix, 4000);

  // ---------- 7. tape wow/flutter and a faint print-through echo ----------
  {
    let slow = onePole(R.noise(N), .3); slow = onePole(slow.reverse(), .3).reverse(); normalize(slow);
    const wow = F64(N); let wmin = Infinity;
    for (let i = 0; i < N; i++) { const tt = i / SR; wow[i] = .0025 * Math.sin(TAU * .55 * tt) + .00025 * Math.sin(TAU * 6.5 * tt + 1) + .002 * slow[i]; if (wow[i] < wmin) wmin = wow[i]; }
    const y = F(N);
    for (let i = 0; i < N; i++) { const idx = Math.min(N - 1, Math.max(0, i - (wow[i] - wmin) * SR)), a = Math.floor(idx), f = idx - a; y[i] = mix[a] * (1 - f) + mix[Math.min(N - 1, a + 1)] * f; }
    const pt = Math.floor(1.2 * SR); for (let i = 0; i < N; i++) mix[i] = y[i] + .08 * y[(i + pt) % N];
    const m = maxAbs(mix) + 1e-9; for (let i = 0; i < N; i++) mix[i] = Math.tanh(mix[i] / m * 1.8);
    const drop = F(N).fill(1);
    for (let c = 0; c < Math.floor(DUR / 3); c++) { const L = Math.floor(R.uniform(.02, .4) * SR), s0 = R.int(0, N - L), d = R.uniform(.4, .95), w = hann(L, false); for (let k = 0; k < L; k++) drop[s0 + k] *= 1 - d * w[k]; }
    const lo = lp(mix, 1500); for (let i = 0; i < N; i++) mix[i] = mix[i] * drop[i] + lo[i] * (1 - drop[i]);
    mix = bp(mix, 60, 6000);
    const th = bp(R.noise(N, .015), 2000, 7000), of = R.uniform(.03, .1);
    for (let i = 0; i < N; i++) mix[i] = (mix[i] + th[i]) * (1 - .15 * (.5 + .5 * Math.sin(TAU * of * i / SR)));
  }
  normalize(mix);
  const e = Math.min(Math.floor(1.5 * SR), N >> 1); for (let i = 0; i < e; i++) { mix[i] *= i / e; mix[N - 1 - i] *= i / e; }
  return mix;
}

// a station clip, made once and shared by the broadcast and stretched-station layers; upsampled to the main rate
function clip(ctx, k) {
  if (ctx.clipCache[k]) return ctx.clipCache[k];
  if (ctx.say) ctx.say(`tuning in station ${k + 1}`);
  const { g, t, o } = ctx, DUR = ctx.clipBars * g.bar + 1, bpm = g.bpm > 128 ? g.bpm / 2 : g.bpm;
  const lo = atRate(22050, () => station(hash32(o.seed, 900 + k), DUR, bpm, t));
  const n = Math.floor(lo.length * SR / 22050), up = resample(lo, 22050 / SR, n);
  lpIn(lpIn(up, 9000), 9000);
  return (ctx.clipCache[k] = up);
}

// shortwave broadcast: in some 8-bar phrases, a 1, 2 or 4 bar loop cut from a station clip on a bar line,
// played at the same speed or slowed by whole octaves (so its beat still sits on the grid), through a slow sweeping filter
function broadcast(ctx, r, lvl) {
  const { g, mac, nBars } = ctx, xf = Math.round(Math.min(.4, g.beat / 2) * SR), cut = g.syncHz(1 / 53); let on = 0;
  for (let b = 0; b < nBars; b += 8) {
    const i0 = g.barAt(b); if (r.random() >= .3 + .45 * mac.wet(i0)) continue;
    const bars = Math.min(8, nBars - b), n = g.barAt(b + bars + 1) - i0;
    const c = clip(ctx, r.int(0, ctx.nClips)), loopBars = r.choice([1, 2, 2, 4]), ratio = Math.pow(2, r.choice([-24, -12, -12, 0]) / 12);
    const loopLen = Math.round(loopBars * g.bar * SR), need = Math.ceil(loopLen * ratio) + 2;
    const lastBar = Math.max(2, Math.floor((c.length - need) / (g.bar * SR)) - 1), s0 = Math.round(r.int(1, lastBar) * g.bar * SR);
    const seg = resample(sliceArr(c, s0, need), ratio, loopLen); if (r.random() < .2) seg.reverse();
    const x = F(n);
    for (let p = 0, q = 0; p < n; q++, p = Math.round(q * loopBars * g.bar * SR)) for (let k = 0; k < loopLen && p + k < n; k++) x[p + k] += seg[k] * Math.max(0, Math.min(1, k / xf, (loopLen - 1 - k) / xf));
    sweep(x, 'lp', j => 700 + 1500 * (.5 + .5 * Math.sin(TAU * cut * (i0 + j) / SR)), Math.SQRT1_2, 256, x);
    hpIn(x, 150);
    const fi = g.barAt(2); for (let j = 0; j < n; j++) x[j] *= smoothstep(j / fi) * smoothstep((n - j) / fi);
    addMono(ctx, x, i0, r.uniform(-.4, .4), .5 * lvl, .35); on++;
  }
  ctx.events.broadcastPhrases = on;
}

// stretched station: a second or two of the station smeared over 8 or 16 bars, swelling in from a bar line and out again
function stretch(ctx, r, lvl) {
  const { g, mac, nBars } = ctx; let on = 0;
  for (let b = 0; b < nBars;) {
    const len = r.choice([8, 16, 16]), bars = Math.min(len, nBars - b), i0 = g.barAt(b);
    if (r.random() < .4 + .3 * mac.wet(i0)) {
      const c = clip(ctx, r.int(0, ctx.nClips)), gl = Math.round(r.uniform(1.2, 3.5) * SR), edge = Math.round(1.5 * SR), gs = r.int(edge, Math.max(edge + 1, c.length - gl - edge));
      const grain = c.subarray(gs, gs + gl), n = g.barAt(b + bars + 2) - i0;
      const ch = [0, 1].map(() => { const y = normalize(bpIn(paulstretch(grain, n, r), 200, 3500)); for (let j = 0; j < n; j++) y[j] *= Math.pow(Math.sin(Math.PI * Math.min(1, j / n)), .7); return y; });
      addStereo(ctx, ch[0], ch[1], i0, .3 * lvl, .5); on++;
    }
    b += len;
  }
  ctx.events.stretchedPhrases = on;
}

// space weather: whistlers falling onto a note, trills between two notes in 16ths or 32nds, heterodynes gliding
// note to note, crashes on beats, and flares that pulse in 8ths or quarters
function weather(ctx, r, lvl) {
  const { g, mac, t, nBars } = ctx, count = {};
  for (let b = 0; b < nBars; b++) {
    const i0 = g.barAt(b); if (r.random() >= .2 + .35 * mac.wet(i0)) continue;
    const kind = r.choice(['whistler', 'whistler', 'trill', 'het', 'crash', 'flare']); let at = g.beatAt(b * 4 + r.int(0, 4)), x;
    if (kind === 'whistler') { const n = Math.round(g.beat * r.choice([2, 3, 4, 6]) * SR), fa = r.uniform(3000, 6000), fb = t.pick(r, 300, 900), e = envInOut(r, n); x = F(n); let p = 0; for (let k = 0; k < n; k++) { p += TAU * fa * Math.pow(fb / fa, Math.min(1, k / (.85 * n))) / SR; x[k] = Math.sin(p) * e[k] * .05; } }
    if (kind === 'trill') { const n = g.barAt(r.choice([1, 2])), fa = t.pick(r, 500, 2500), fb = t.step(fa, r.choice([1, -1])), rate = r.choice([4, 8]) / g.beat, e = envInOut(r, n); x = F(n); let p = 0; for (let k = 0; k < n; k++) { p += TAU * (Math.floor(k / SR * rate) % 2 ? fb : fa) / SR; x[k] = Math.sin(p) * e[k] * .04; } }
    if (kind === 'het') { const n = g.barAt(r.choice([1, 2])), fa = t.pick(r, 800, 2000), fb = t.step(fa, r.choice([1, -1, 0])), e = envInOut(r, n); x = F(n); let p = 0; for (let k = 0; k < n; k++) { p += TAU * fa * Math.pow(fb / fa, smoothstep(k / n)) / SR; x[k] = Math.sin(p) * e[k] * .03; } }
    if (kind === 'crash') { const n = Math.round(r.uniform(.3, 1.2) * SR), d = r.uniform(3, 8); x = bp(r.noise(n), 150, 4000); for (let k = 0; k < n; k++) x[k] *= Math.exp(-d * k / n) * .25; }
    if (kind === 'flare') { const n = g.barAt(r.choice([2, 4])), e = envInOut(r, n), fl = r.choice([1, 2]) / g.beat; x = bp(r.noise(n), 150, 4000); for (let k = 0; k < n; k++) x[k] *= e[k] * Math.abs(Math.sin(Math.PI * fl * k / SR)) * .12; at = i0; }
    addMono(ctx, x, at, r.uniform(-.7, .7), 1.3 * lvl, .5); count[kind] = (count[kind] || 0) + 1;
  }
  ctx.events.weather = count;
}

// =====================================================================
//  SPACE LAYERS (from orbital hotel)
// =====================================================================
// shimmer pad: detuned saws through a sweeping filter plus a high sine shimmer, one swell per chord section,
// breathing on the half bar
function shimmer(ctx, r, lvl) {
  const { g, N, t, sections } = ctx, x = F(N);
  for (const s of sections) {
    const i0 = Math.max(0, g.barAt(s.b0 - 1)), i1 = Math.min(N, g.barAt(s.b1 + 1)), n = i1 - i0, dur = n / SR;
    const freqs = s.chord.map(semi => t.hz(semi, 4)), oscs = [];
    for (const f of freqs) for (let v = 0; v < 3; v++) oscs.push({ f: f * Math.pow(2, r.normal(0, 6) / 1200), p: r.uniform(0, TAU) });
    const sh = freqs.slice(2).map(f => ({ f: f * 2, p: 0, lf: g.syncHz(r.uniform(.03, .12)), lp: r.uniform(0, TAU) }));
    const atk = Math.min(dur / 3, 2 * g.bar), P = g.syncHz(r.uniform(.02, .06)), raw = F(n), hi = F(n);
    for (let j = 0; j < n; j++) {
      const tt = j / SR, bend = Math.pow(2, 6 / 1200 * Math.sin(TAU * .07 * tt)); let a = 0, b = 0;
      for (const q of oscs) { q.p += TAU * q.f * bend / SR; if (q.p > TAU) q.p -= TAU; a += saw(q.p); }
      for (const q of sh) { q.p += TAU * q.f / SR; if (q.p > TAU) q.p -= TAU; b += Math.sin(q.p) * (.5 + .5 * Math.sin(TAU * q.lf * tt + q.lp)); }
      const env = Math.min(1, tt / atk) * Math.min(1, (dur - tt) / atk);
      raw[j] = Math.tanh(a / oscs.length * 2.2) * env; hi[j] = b / Math.max(1, sh.length) * .35 * env;
    }
    sweep(raw, 'lp', j => 500 + 1800 * (.5 + .5 * Math.sin(TAU * P * (i0 + j) / SR - 1.6)), Math.SQRT1_2, 256, raw);
    for (let j = 0; j < n; j++) x[i0 + j] += raw[j] + hi[j];
  }
  hpIn(x, 90);
  const hb = 2 * g.beat * SR;
  for (let i = 0; i < N; i++) { const ph = (i / hb) % 1; x[i] *= .7 + .3 * Math.pow(.5 + .5 * Math.cos(TAU * ph), 2); }
  const d = Math.round(.013 * SR), R = F(N); for (let i = d; i < N; i++) R[i] = x[i - d];   // the right side a few ms late, for width
  addStereo(ctx, x, R, 0, .2 * lvl, .8);
}

// sequencer: in some 8-bar phrases, a 16th-note arpeggio through the current chord, swelling in and out,
// echoing a dotted 8th on the left and a quarter on the right
function sequencer(ctx, r, lvl) {
  const { g, mac, N, nBars, t } = ctx, d = Math.round(.22 * SR), x = F(N); let on = 0;
  const blip = (f, wave) => { const o = F(d); for (let j = 0; j < d; j++) { const ph = TAU * f * j / SR; o[j] = (wave === 'sq' ? Math.tanh(Math.sin(ph) * 3) * .5 : Math.sin(ph) + .25 * Math.sin(3 * ph)) * Math.exp(-j / SR * 9) * Math.min(1, j / 40); } return o; };
  for (let b = 0; b < nBars; b += 8) {
    if (r.random() >= .3 + .35 * mac.pulse(g.barAt(b))) continue;
    const bars = Math.min(8, nBars - b), shape = r.choice(['up', 'updown', 'rand']), wave = r.random() < .5 ? 'sq' : 'sin', steps = bars * 16;
    for (let s = 0; s < steps; s++) {
      if (r.random() < .12) continue;
      const pool = ctx.chordAt(b + Math.floor(s / 16)).slice(0, 4).flatMap(semi => [t.hz(semi, 4), t.hz(semi, 8)]).sort((p, q) => p - q);
      let k = s % pool.length; if (shape === 'updown') { const m = 2 * pool.length - 2; k = s % m; if (k >= pool.length) k = m - k; } if (shape === 'rand') k = r.int(0, pool.length);
      place(x, Math.round((b * 16 + s) * g.beat / 4 * SR), blip(pool[k], wave), .25 * Math.pow(Math.sin(Math.PI * s / steps), .7));
    }
    on++;
  }
  lpIn(x, 3000);
  addStereo(ctx, fbDelay(x, Math.round(.75 * g.beat * SR), .5, .4), fbDelay(x, Math.round(g.beat * SR), .45, .4), 0, .45 * lvl, .6);
  ctx.events.sequencerPhrases = on;
}

// transmissions: a two-note chime then a garbled PA voice; quindar beeps either side of a stray voice;
// modem and data-tape chirps. Every tone is a note of the key, every event starts on a beat, and the voices speak in 16ths.
function pa(x) { bpIn(x, 450, 3200); const D = Math.round(.007 * SR); for (let i = x.length - 1; i >= D; i--) x[i] += .5 * x[i - D]; for (let i = 0; i < x.length; i++) x[i] = Math.tanh(x[i] * 2.2); return x; }
function tone(f, dur, amp = 1, square = false) { const n = Math.round(dur * SR), o = F(n), a = Math.round(.005 * SR); for (let j = 0; j < n; j++) { const s = Math.sin(TAU * f * j / SR); o[j] = (square ? Math.sign(s) : s) * amp * Math.min(1, j / a, (n - 1 - j) / a); } return o; }
function transmissions(ctx, r, lvl) {
  const { g, mac, nBars, t } = ctx, count = {}, s16 = g.beat / 4, B = k => Math.round(k * g.beat * SR);
  const VOW = [[730, 1090, 2440], [270, 2290, 3010], [300, 870, 2240], [530, 1840, 2480], [570, 840, 2410]];
  const voice = (n, f0) => {
    const glot = F(n), out = F(n); let p = 0;
    for (let j = 0; j < n; j++) { p += TAU * f0 * (1 + .03 * Math.sin(TAU * 2.3 * j / SR)) / SR; glot[j] = saw(p) + r.normal(0, .08); }
    for (let b = 0; b < n;) {
      const seg = Math.round(s16 * r.choice([1, 1, 2]) * SR);
      if (r.random() >= .2) { const Fm = r.choice(VOW), gl = glot.subarray(b, Math.min(n, b + seg)), L = gl.length, w = F(L); for (let j = 0; j < L; j++) w[j] = Math.min(1, j / (.005 * SR)) * Math.pow(1 - j / L, 1.5); Fm.forEach((f, k) => { const y = bp(gl, f * .9, f * 1.1); for (let j = 0; j < gl.length; j++) out[b + j] += y[j] / (k + 1) * w[j]; }); }
      b += seg;
    }
    return pa(normalize(out));
  };
  for (let b = 0; b < nBars - 3; b++) {
    if (r.random() >= .06 + .08 * mac.wet(g.barAt(b))) continue;
    const kind = r.choice(['call', 'call', 'quindar', 'modem', 'datatape']), x = F(g.barAt(4) + SR), beat0 = r.int(0, 4);
    if (kind === 'call') {
      const hi = t.hz(7, 8), lo = t.snap(hi * Math.pow(2, -4 / 12), t.scaleSet);
      for (const [k, f] of [[0, hi], [1, lo]]) { const n = Math.round(2.4 * SR), c = F(n); for (let j = 0; j < n; j++) { const tt = j / SR; c[j] = (Math.sin(TAU * f * tt) + .3 * Math.sin(TAU * 2 * f * tt) * Math.exp(-tt * 4)) * Math.exp(-tt * 1.6) * Math.min(1, j / 60); } place(x, B(k), c, .7); }
      place(x, B(3), voice(Math.round(g.bar * r.choice([1, 1.5, 2]) * SR), t.pick(r, 110, 190, t.scaleSet)), .45);
    }
    if (kind === 'quindar') {
      const fin = t.snap(2525), fout = t.step(fin, -1), mid = r.choice([4, 6, 8]);
      place(x, B(0), tone(fin, .18, .06), 1);
      const v = voice(Math.round((mid - 1.5) * g.beat * SR), t.pick(r, 110, 190, t.scaleSet)); place(x, B(1), bp(v, 350, 2600), .3);
      place(x, B(mid), tone(fout, .18, .06), 1);
    }
    if (kind === 'modem') {
      const ans = tone(t.snap(2100), g.beat, .05); for (let j = 0; j < ans.length; j++) if (Math.floor(j / (s16 * 2 * SR)) % 2) ans[j] *= -1;
      place(x, B(0), ans);
      const f0 = t.pick(r, 1000, 1300), f1 = t.step(f0, 1), bit = Math.round(s16 / 8 * SR), n = B(r.choice([1, 2])), fsk = F(n); let p = 0, on = false;
      for (let j = 0; j < n; j++) { if (j % bit === 0) on = r.random() < .5; p += TAU * (on ? f1 : f0) / SR; fsk[j] = Math.sin(p) * .045; }
      place(x, B(1), fsk);
      const sc = bpIn(r.noise(B(1), .1), 600, 3000), q = Math.round(s16 / 2 * SR); for (let j = 0; j < sc.length; j++) if (Math.floor(j / q) % 3 === 2) sc[j] *= .2;
      place(x, B(1) + n, sc);
    }
    if (kind === 'datatape') {
      place(x, B(0), tone(t.snap(806), g.beat, .12, true));
      const fa = t.snap(1023), fb = t.snap(2047), n = B(2), o = F(n); let j = 0;
      while (j < n) { const one = r.random() < .5, f = one ? fa : fb, per = Math.round(SR / f), cyc = one ? 1 : 2; for (let c = 0; c < cyc; c++) for (let k = 0; k < per && j < n; k++, j++) o[j] = (k < per / 2 ? 1 : -1) * .12; }
      place(x, B(1), lpIn(o, 4000), .5);
    }
    addMono(ctx, x, g.beatAt(b * 4 + beat0), r.uniform(-.5, .5), .25 * lvl, .5); count[kind] = (count[kind] || 0) + 1;
  }
  ctx.events.transmissions = count;
}

// tape, applied to the finished mix: wow and flutter, gentle saturation, hiss, dropouts that start on a 16th
// and last 1 to 4 sixteenths, and the odd stutter that repeats a 16th on the last beat of a bar
function tape(ctx, r, a, L, R) {
  const { g, N } = ctx, aw = Math.min(1, a), s16 = Math.round(g.beat / 4 * SR);
  for (let i = N - 1; i >= 0; i--) {                      // wow and flutter: read a little behind, the delay wobbling
    const tt = i / SR, d = (.008 + aw * (.0045 * Math.sin(TAU * .31 * tt) + .0003 * Math.sin(TAU * 5.1 * tt + 1) + .002 * Math.sin(TAU * .07 * tt + 2))) * SR;
    const idx = Math.max(0, i - d), j = Math.floor(idx), f = idx - j;
    L[i] = L[j] * (1 - f) + L[j + 1] * f; R[i] = R[j] * (1 - f) + R[j + 1] * f;
  }
  const k = 1 + .3 * a, tk = Math.tanh(k);
  for (const x of [L, R]) {
    for (let i = 0; i < N; i++) x[i] = Math.tanh(x[i] * k) / tk;
    const h = bpIn(r.noise(N, .014 * a), 1500, 6500); for (let i = 0; i < N; i++) x[i] += h[i];
  }
  let drops = 0, stutters = 0;
  for (let q = 0; q < ctx.nBars * 16; q++) {
    if (r.random() >= .012 * a) continue;
    const s0 = Math.round(q * g.beat / 4 * SR), n = s16 * r.int(1, 5), dep = r.uniform(.3, .85), pre = 2048;
    if (s0 + n >= N) continue;
    for (const x of [L, R]) {
      const lo = lp(x.subarray(Math.max(0, s0 - pre), s0 + n), 1200), off = s0 - Math.max(0, s0 - pre);
      for (let j = 0; j < n; j++) { const w = 1 - dep * (.5 - .5 * Math.cos(TAU * j / n)); x[s0 + j] = x[s0 + j] * w + lo[off + j] * (1 - w); }
    }
    drops++;
  }
  for (let b = 1; b < ctx.nBars - 1; b++) {
    if (r.random() >= .04 * a) continue;
    const s0 = g.beatAt(b * 4 + 3), reps = r.int(2, 4), xf = Math.round(.002 * SR);
    for (const x of [L, R]) { const src = x.slice(s0, s0 + s16); for (let j = s16; j < s16 * reps && s0 + j < N; j++) { const k2 = j % s16, e = Math.min(1, k2 / xf, (s16 - 1 - k2) / xf); x[s0 + j] = src[k2] * e; } }
    stutters++;
  }
  ctx.events.tapeDropouts = drops; ctx.events.tapeStutters = stutters;
}

// =====================================================================
//  MIX AND MASTER
// =====================================================================
// gentle compressor (follow the level, pull the loud parts down), soft clip, fade in and out, normalise
function master(ctx, L, R) {
  const { N, o } = ctx, a = .0005, samp = []; let lv = 0;
  for (let i = 0; i < N; i++) { lv = a * Math.max(Math.abs(L[i]), Math.abs(R[i])) + (1 - a) * lv; if ((i & 31) === 0) samp.push(lv); }
  samp.sort((p, q) => p - q);
  const thr = samp[Math.floor(.7 * (samp.length - 1))] || 1e-9, T = N / SR, fi = Math.min(6, T / 4), fo = Math.min(10, T / 3);
  lv = 0; let peak = 1e-9;
  for (let i = 0; i < N; i++) {
    lv = a * Math.max(Math.abs(L[i]), Math.abs(R[i])) + (1 - a) * lv;
    const gn = Math.min(1, Math.pow(thr / (lv + 1e-9), .4)) * 1.2, tt = i / SR, fade = Math.min(1, tt / fi) * Math.min(1, (T - tt) / fo);
    L[i] = Math.tanh(L[i] * gn) * fade; R[i] = Math.tanh(R[i] * gn) * fade;
    peak = Math.max(peak, Math.abs(L[i]), Math.abs(R[i]));
  }
  const s = Math.pow(10, o.masterDb / 20) / peak;
  for (let i = 0; i < N; i++) { L[i] *= s; R[i] *= s; }
}

const LAYER_FN = { heart, drone, pad, bed, crackle, am: amNoise, broadcast, stretch, weather, shimmer, sequencer, transmissions };

// render(options, onProgress) -> { sr, L, R, info }. onProgress(message, fraction).
function render(opts, onProgress = () => {}) {
  const ctx = plan(opts), { o } = ctx, t0 = Date.now();
  const active = LAYERS.filter(l => o.layers[l.id] > 0 && l.id !== 'tape'), steps = active.length + 3; let done = 0;
  const say = m => onProgress(m, done / steps); ctx.say = say;
  for (const l of active) { say(l.name); LAYER_FN[l.id](ctx, RNG(hash32(o.seed, l.salt)), o.layers[l.id]); done++; }
  say('reverb');
  const [L, R] = ctx.dry, inPeak = Math.max(maxAbs(ctx.send[0]), maxAbs(ctx.send[1]));
  if (o.reverb > 0 && inPeak > 0) {
    const wl = freeverb(ctx.send[0], .88, .45, 0), wr = freeverb(ctx.send[1], .88, .45, 23), g = inPeak / (Math.max(maxAbs(wl), maxAbs(wr)) + 1e-9) * o.reverb;
    for (let i = 0; i < ctx.N; i++) { L[i] += wl[i] * g; R[i] += wr[i] * g; }
  }
  ctx.send = null; done++;
  if (o.layers.tape > 0) { say('tape'); tape(ctx, RNG(hash32(o.seed, 208)), o.layers.tape, L, R); }
  done++;
  if (!o._raw) { say('mastering'); master(ctx, L, R); }
  done++; onProgress('done', 1);
  return {
    sr: SR, L, R,
    info: {
      version: VERSION, seed: o.seed, bpm: o.bpm, key: ctx.t.name, bars: ctx.nBars, seconds: ctx.N / SR,
      chords: ctx.sections.map(s => ({ bar: s.b0, bars: s.b1 - s.b0, chord: s.ci })), layers: active.map(l => l.id).concat(o.layers.tape > 0 ? ['tape'] : []),
      events: ctx.events, renderMs: Date.now() - t0,
    },
  };
}

// 16-bit stereo WAV with triangular dither
function toWav(out, seed = 0) {
  const { L, R, sr } = out, n = L.length, buf = new ArrayBuffer(44 + n * 4), v = new DataView(buf), d = RNG(hash32(seed, 7777));
  const str = (p, s) => { for (let i = 0; i < s.length; i++) v.setUint8(p + i, s.charCodeAt(i)); };
  str(0, 'RIFF'); v.setUint32(4, 36 + n * 4, true); str(8, 'WAVE'); str(12, 'fmt '); v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 2, true);
  v.setUint32(24, sr, true); v.setUint32(28, sr * 4, true); v.setUint16(32, 4, true); v.setUint16(34, 16, true); str(36, 'data'); v.setUint32(40, n * 4, true);
  for (let i = 0, p = 44; i < n; i++) for (const x of [L, R]) { const s = Math.round(x[i] * 32767 + d.random() - .5 + d.random() - .5); v.setInt16(p, s < -32768 ? -32768 : s > 32767 ? 32767 : s, true); p += 2; }
  return buf;
}

const API = { VERSION, LAYERS, DEFAULTS, NOTE_NAMES, render, toWav, normalizeOptions };
if (typeof module !== 'undefined' && module.exports) module.exports = API;
else root.SmoothJazz = API;

// ---------- worker: { cmd: 'render', options } -> { type: 'progress', message, fraction } ... { type: 'done', wav, info } ----------
if (typeof WorkerGlobalScope !== 'undefined' && root instanceof WorkerGlobalScope) {
  root.onmessage = e => {
    const { cmd, options } = e.data || {};
    if (cmd !== 'render') return;
    try {
      const out = render(options, (message, fraction) => root.postMessage({ type: 'progress', message, fraction }));
      root.postMessage({ type: 'progress', message: 'writing WAV', fraction: 1 });
      const wav = toWav(out, out.info.seed);
      root.postMessage({ type: 'done', wav, info: out.info }, [wav]);
    } catch (err) { root.postMessage({ type: 'error', message: String((err && err.stack) || err) }); }
  };
}
})(typeof self !== 'undefined' ? self : globalThis);
