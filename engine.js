// engine.js — smooth-jazz: a seeded drone machine on a tempo grid. No dependencies.
// Layers: heartbeat, drone, pad, noise bed and dream crackle (from blebbing); AM noise, shortwave broadcast,
// stretched station, space weather, shimmer pad, pulsar, transmissions and tape (from ghost_shortwave / haunt).
// Everything is tuned to one key and placed on one tempo grid: slow things turn on bar lines, hits land on beats.
//
// It plays as an endless stream, made 4 bars at a time (Stream), or renders a fixed length to WAV (render), which is
// simply the first N bars of the same stream.
//
// One file, three ways to run it:
//   Web Worker  load this file's text as a worker; the protocol is at the bottom of the file
//   Node        const { render, toWav } = require('./engine.js')      (bin/render.mjs writes WAVs)
//   page        <script src=engine.js> defines globalThis.SmoothJazz
//
// Same seed + same options = same audio, sample for sample, in a given JS engine.
// Each layer draws from its own random stream, so switching one layer on or off leaves the others as they were.
(function (root) {
'use strict';
const VERSION = '2.0.0';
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
// a filter whose frequency (and Q) move over time: one coefficient set per block. abs0 is the absolute sample
// position of x[0], so blocks fall on the same boundaries whichever chunk renders them.
function sweep(x, type, fFn, Q, block = 256, out = F(x.length), abs0 = 0) {
  const b = new Biquad();
  for (let i = 0; i < x.length;) { const e = Math.min(x.length, i + block - ((abs0 + i) % block)); b.run(x, coefs(type, fFn(i), typeof Q === 'function' ? Q(i) : Q), out, i, e); i = e; }
  return out;
}
function fbDelay(x, D, fb, damp = .5) { const y = F(x.length); let z = 0; for (let i = 0; i < x.length; i++) { const d = i >= D ? y[i - D] : 0; z = d * (1 - damp) + z * damp; y[i] = x[i] + z * fb; } return y; }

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

const LAYERS = [
  // id, name, salt (its own random stream), default level, which group, what it is
  { id: 'heart', name: 'heartbeat', salt: 101, def: 1, group: 'blebbing', desc: 'lub-dub on the beat' },
  { id: 'drone', name: 'drone', salt: 102, def: 1, group: 'blebbing', desc: 'root and fifth, slowly breathing' },
  { id: 'pad', name: 'pad', salt: 103, def: 1, group: 'blebbing', desc: 'open chords' },
  { id: 'bed', name: 'noise bed', salt: 104, def: 1, group: 'blebbing', desc: 'sweeping filtered noise' },
  { id: 'crackle', name: 'dream crackle', salt: 105, def: 1, group: 'blebbing', desc: 'faint distant static' },
  { id: 'am', name: 'AM noise', salt: 201, def: 1, group: 'radio', desc: 'hiss, hum, whistles, static' },
  { id: 'broadcast', name: 'shortwave broadcast', salt: 202, def: 0, group: 'radio', desc: 'looped shortwave station' },
  { id: 'stretch', name: 'stretched station', salt: 203, def: 0, group: 'radio', desc: 'the station, smeared out' },
  { id: 'weather', name: 'space weather', salt: 204, def: 0, group: 'radio', desc: 'whistlers, trills, flares' },
  { id: 'shimmer', name: 'shimmer pad', salt: 205, def: 0, group: 'space', desc: 'high detuned space pad' },
  { id: 'pulsar', name: 'pulsar', salt: 206, def: 0, group: 'space', desc: 'distant radio pulses' },
  { id: 'transmissions', name: 'transmissions', salt: 207, def: 0, group: 'space', desc: 'chimes, voices, beeps' },
  { id: 'tape', name: 'tape', salt: 208, def: 0, group: 'space', desc: 'wow, hiss, dropouts' },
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
  if (p.layers && 'sequencer' in p.layers && !('pulsar' in p.layers)) o.layers.pulsar = p.layers.sequencer;   // the sequencer was renamed
  delete o.layers.sequencer;
  for (const k in o.layers) o.layers[k] = clamp(+o.layers[k] || 0, 0, 2);
  o.seed = Math.floor(Math.abs(+o.seed || 0)) >>> 0;
  if (p.seconds !== undefined && p.seconds !== null && p.seconds !== '') o.minutes = +p.seconds / 60;   // length may be given in seconds instead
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

// =====================================================================
//  TIMELINE: the endless structure every layer reads
// =====================================================================
const CHUNK = 4;      // bars per chunk: the stream renders, and live changes take effect, 4 bars at a time
const CARRY = 20;     // bars a sound may ring on past the end of the chunk that started it
const VERB_K = 1.8;   // reverb return level at reverb = 1: the send/return peak ratio the one-shot version measured (1.5 to 2.2)
const CHORD_NAMES = { major: ['I maj7', 'vi7', 'IV maj9', 'V sus'], minor: ['i m9', 'VI maj7', 'iv m9', 'VII add9'] };

// Drift curves and chord sections, laid out bar by bar from the seed as far ahead as anything asks.
// A curve is its bias (live: read from the options each time) plus seeded wander, turning on multiples of 4 bars.
class Timeline {
  constructor(o, t, g) {
    this.o = o; this.t = t; this.g = g; this.curves = {}; this.sections = []; this.cr = RNG(hash32(o.seed, 14));
    for (const [k, every, swing, salt] of [['mood', 32, .18, 11], ['wet', 24, .25, 12], ['pulse', 32, .25, 13]]) {
      const r = RNG(hash32(o.seed, salt)); this.curves[k] = { every, swing, r, bars: [0], u: [r.uniform(-1, 1)], at: [0], k: 0 };
    }
  }
  curve(name, i) {
    const c = this.curves[name], g = this.g, bar = i / (g.bar * SR);
    while (c.bars[c.bars.length - 1] <= bar + 1) { const b = c.bars[c.bars.length - 1] + Math.max(4, 4 * Math.round(c.every * c.r.uniform(.6, 1.4) / 4)); c.bars.push(b); c.u.push(c.r.uniform(-1, 1)); c.at.push(g.barAt(b)); }
    if (i < c.at[c.k]) c.k = 0;
    while (c.at[c.k + 1] <= i) c.k++;
    return clamp(this.o[name] + lerp(c.u[c.k], c.u[c.k + 1], smoothstep((i - c.at[c.k]) / (c.at[c.k + 1] - c.at[c.k]))) * c.swing, 0, 1);
  }
  extend(bar) {
    while (!this.sections.length || this.sections[this.sections.length - 1].b1 <= bar) {
      const p = this.sections[this.sections.length - 1], ci = p ? this.cr.choice(this.t.chords.map((_, i) => i).filter(i => i !== p.ci)) : 0, b0 = p ? p.b1 : 0;
      this.sections.push({ idx: this.sections.length, b0, b1: b0 + this.cr.choice([16, 24, 32]), ci, chord: this.t.chords[ci] });
    }
  }
  sectionsIn(b0, b1) { this.extend(b1); return this.sections.filter(s => s.b1 > b0 && s.b0 < b1); }
  chordAt(bar) { this.extend(bar); return this.sections.find(s => bar < s.b1); }
}

// reverb that keeps its state from chunk to chunk: 8 damped combs and 4 allpasses
class Reverb {
  constructor(spread = 0) {
    this.combs = [1557, 1617, 1491, 1422, 1277, 1356, 1188, 1116].map(l => ({ buf: F64(Math.floor((l + spread) * SR / 44100 * 1.6)), p: 0, z: 0 }));
    this.aps = [556, 441, 341, 225].map(l => ({ buf: F64(Math.floor((l + spread) * SR / 44100)), p: 0 }));
  }
  run(x, size = .88, damp = .45) {
    const n = x.length, out = F(n);
    for (const c of this.combs) { const buf = c.buf, L = buf.length; let p = c.p, z = c.z; for (let i = 0; i < n; i++) { const y = buf[p]; z = y * (1 - damp) + z * damp; buf[p] = x[i] * .015 + z * size; out[i] += y; if (++p >= L) p = 0; } c.p = p; c.z = z; }
    for (const a of this.aps) { const buf = a.buf, L = buf.length; let p = a.p; for (let i = 0; i < n; i++) { const b = buf[p], y = -out[i] + b; buf[p] = out[i] + b * .5; out[i] = y; if (++p >= L) p = 0; } a.p = p; }
    return out;
  }
}

// =====================================================================
//  STREAM: an endless piece, made CHUNK bars at a time
// =====================================================================
// Continuous layers (drone, pad, bed, hum, hiss, shimmer) compute their waves from absolute time, with a bar of
// pre-roll so their filters are settled, so chunks join without a seam. Event layers start the events that fall
// in this chunk; anything that rings on past its end carries into the next chunks. Reverb, tape and the
// compressor keep their state. Changes made with set() apply from the next chunk.
class Stream {
  constructor(opts) {
    const o = normalizeOptions(opts), keyDraw = RNG(hash32(o.seed, 0)).int(0, 12);
    this.o = o; this.t = tuning(o.key === null ? keyDraw : o.key, o.scale); this.g = grid(o.bpm);
    this.tl = new Timeline(o, this.t, this.g); this.k = 0; this.states = {}; this.clips = new Map(); this.carry = null;
    this.verb = [new Reverb(0), new Reverb(23)]; this.lv = 0; this.thr = null; this.makeup = null;
  }
  get info() { return { version: VERSION, seed: this.o.seed, bpm: this.o.bpm, key: this.t.name, chunkBars: CHUNK, chunkSeconds: CHUNK * this.g.bar }; }
  // live changes: layer levels, mood / wet / pulse, reverb, width. Seed, tempo, key and scale need a new Stream.
  set(p = {}) {
    const n = normalizeOptions(Object.assign({}, this.o, p, { seed: this.o.seed, bpm: this.o.bpm, key: this.o.key, scale: this.o.scale, layers: Object.assign({}, this.o.layers, p.layers || {}) }));
    for (const k of ['layers', 'mood', 'wet', 'pulse', 'reverb', 'width', 'masterDb']) this.o[k] = n[k];
  }
  next(say = () => {}) {
    const { g, o } = this, b0 = this.k * CHUNK, b1 = b0 + CHUNK, i0 = g.barAt(b0), i1 = g.barAt(b1), n = i1 - i0, len = g.barAt(b1 + CARRY) - i0, k = this.k;
    const ctx = {
      o, t: this.t, g, tl: this.tl, k, b0, b1, i0, i1, n, len, pre: Math.min(i0, g.barAt(1)), dry: [F(len), F(len)], send: [F(len), F(len)], events: {}, say, stream: this,
      mac: { mood: i => this.tl.curve('mood', i), wet: i => this.tl.curve('wet', i), pulse: i => this.tl.curve('pulse', i) },
      rng: salt => RNG(hash32(hash32(o.seed, salt), k + 1)),        // this chunk's draws for a layer
      fixed: salt => RNG(hash32(o.seed, salt)),                       // the same draws every chunk: a layer's constants
      state: salt => (this.states[salt] = this.states[salt] || {}),   // what a layer remembers between chunks
    };
    if (this.carry) for (let c = 0; c < 2; c++) { ctx.dry[c].set(this.carry.dry[c].subarray(0, len)); ctx.send[c].set(this.carry.send[c].subarray(0, len)); }
    const active = LAYERS.filter(l => l.id !== 'tape' && o.layers[l.id] > 0);
    for (const l of active) { say(l.name); LAYER_FN[l.id](ctx, o.layers[l.id]); }
    this.carry = { dry: ctx.dry.map(x => x.slice(n)), send: ctx.send.map(x => x.slice(n)) };
    const L = ctx.dry[0].slice(0, n), R = ctx.dry[1].slice(0, n);
    const wl = this.verb[0].run(ctx.send[0].subarray(0, n)), wr = this.verb[1].run(ctx.send[1].subarray(0, n)), vg = o.reverb * VERB_K;
    if (vg > 0) for (let i = 0; i < n; i++) { L[i] += wl[i] * vg; R[i] += wr[i] * vg; }
    tape(ctx, o.layers.tape, L, R);
    if (!o._raw) this.master(L, R, i0);
    this.k++;
    return { L, R, sr: SR, bar0: b0, bars: CHUNK, chord: CHORD_NAMES[this.t.scale][this.tl.chordAt(b0).ci], layers: active.map(l => l.id).concat(o.layers.tape > 0 ? ['tape'] : []), events: ctx.events };
  }
  // gentle compressor (follow the level, pull loud parts down), then a soft clip. The drive into the clip is set from
  // each chunk's loudest moment: a louder chunk lowers it at once, a quieter one lets it creep back up.
  master(L, R, i0) {
    const n = L.length, a = .0005, samp = [];
    let lv = this.lv;
    for (let i = 0; i < n; i++) { lv = a * Math.max(Math.abs(L[i]), Math.abs(R[i])) + (1 - a) * lv; if ((i & 31) === 0) samp.push(lv); }
    samp.sort((p, q) => p - q);
    const pct = Math.max(1e-6, samp[Math.floor(.7 * (samp.length - 1))] || 0);
    this.thr = this.thr === null ? pct : .8 * this.thr + .2 * pct;
    const thr = this.thr, gn = new Float32Array(n); lv = this.lv; let pk = 1e-9;
    for (let i = 0; i < n; i++) { lv = a * Math.max(Math.abs(L[i]), Math.abs(R[i])) + (1 - a) * lv; gn[i] = Math.min(1, Math.pow(thr / (lv + 1e-9), .4)) * 1.2; pk = Math.max(pk, Math.abs(L[i]) * gn[i], Math.abs(R[i]) * gn[i]); }
    this.lv = lv;
    const want = Math.min(20, 1.1 / pk), from = this.makeup === null ? want : this.makeup, to = Math.min(want, from * 1.1), start = to < from ? to : from;
    this.makeup = to;
    const out = Math.pow(10, this.o.masterDb / 20);
    for (let i = 0; i < n; i++) {
      const m = start + (to - start) * i / n, tt = (i0 + i) / SR, fade = Math.min(1, tt / 6);
      L[i] = Math.tanh(L[i] * gn[i] * m) * out * fade; R[i] = Math.tanh(R[i] * gn[i] * m) * out * fade;
    }
  }
}

// ---------------- adding sound to the chunk's buses (positions are absolute sample indices) ----------------
function panGains(p, width) { p = clamp(p, -1, 1) * width; return [Math.cos((p + 1) * Math.PI / 4), Math.sin((p + 1) * Math.PI / 4)]; }
function addMono(ctx, x, at, p, gain, send = 0) {
  const [gl, gr] = panGains(p, ctx.o.width), s0 = Math.floor(at) - ctx.i0, [dl, dr] = ctx.dry, [sl, sr] = ctx.send, e = Math.min(x.length, ctx.len - s0);
  for (let k = Math.max(0, -s0); k < e; k++) { const v = x[k] * gain, i = s0 + k; dl[i] += v * gl; dr[i] += v * gr; if (send) { sl[i] += v * gl * send; sr[i] += v * gr * send; } }
}
function addStereo(ctx, L, R, at, gain, send = 0) {   // width narrows the image towards the middle
  const w = ctx.o.width, s0 = Math.floor(at) - ctx.i0, [dl, dr] = ctx.dry, [sl, sr] = ctx.send, e = Math.min(L.length, ctx.len - s0);
  for (let k = Math.max(0, -s0); k < e; k++) { const m = (L[k] + R[k]) / 2, s = (L[k] - R[k]) / 2 * w, l = (m + s) * gain, r = (m - s) * gain, i = s0 + k; dl[i] += l; dr[i] += r; if (send) { sl[i] += l * send; sr[i] += r * send; } }
}
// continuous layers render the chunk plus its pre-roll; only the chunk itself is added
function addWin(ctx, x, p, gain, send = 0) { const [gl, gr] = panGains(p, ctx.o.width), { pre, n } = ctx, [dl, dr] = ctx.dry, [sl, sr] = ctx.send; for (let j = 0; j < n; j++) { const v = x[pre + j] * gain; dl[j] += v * gl; dr[j] += v * gr; if (send) { sl[j] += v * gl * send; sr[j] += v * gr * send; } } }
function addWinCh(ctx, c, x, send = 0) { const d = ctx.dry[c], s = ctx.send[c], { pre, n } = ctx; for (let j = 0; j < n; j++) { d[j] += x[pre + j]; if (send) s[j] += x[pre + j] * send; } }
function addWinStereo(ctx, L, R, gain, send = 0) { const w = ctx.o.width, { pre, n } = ctx, [dl, dr] = ctx.dry, [sl, sr] = ctx.send; for (let j = 0; j < n; j++) { const a = L[pre + j], b = R[pre + j], m = (a + b) / 2, s = (a - b) / 2 * w, l = (m + s) * gain, r = (m - s) * gain; dl[j] += l; dr[j] += r; if (send) { sl[j] += l * send; sr[j] += r * send; } } }

// =====================================================================
//  BLEBBING LAYERS (ported from blebbing_sound.py, then put on the grid)
// =====================================================================
// heartbeat: lub on a beat, dub a 16th, 8th or dotted 8th later (whichever is nearest the original 0.27 s).
// It beats every bar, every two beats, or every two bars: whichever is nearest a resting heart rate,
// and a high pulse curve pushes it to the faster choice.
function heart(ctx, lvl) {
  const { g, mac } = ctx, r = ctx.rng(101), n = Math.round(.45 * SR), th = F(n), k = Math.log(36 / 95) / .2; let ph = 0;
  for (let j = 0; j < n; j++) { const t = j / SR, f = 95 * Math.exp(k * Math.min(t, .2)); ph += TAU * f / SR; th[j] = Math.sin(ph) * Math.min(1, t / .012) * Math.exp(-t / .07); }
  const dub = [.25, .5, .75, 1].map(m => m * g.beat).reduce((a, b) => Math.abs(b - .27) < Math.abs(a - .27) ? b : a);
  let hits = 0;
  for (let kb = ctx.b0 * 4; kb < ctx.b1 * 4; kb++) {
    const i = g.beatAt(kb), p = mac.pulse(i), per = clamp(Math.pow(2, Math.round(Math.log2(g.bpm / (30 + 30 * p)))), 1, 8);
    if (kb % per) continue;
    const w = (.75 + .5 * p + .2 * mac.mood(i)) * r.uniform(.9, 1.05) * .55 * lvl;
    addMono(ctx, th, i, 0, .9 * w); addMono(ctx, th, i + Math.round(dub * SR), 0, .5 * w); hits++;
  }
  ctx.events.heartbeats = hits;
}

// drone: root, root again and a fifth. The second root is detuned so the two beat exactly once every two bars.
function drone(ctx, lvl) {
  const { g, mac, t, i0, n, pre } = ctx, p0 = i0 - pre, m = pre + n, x = F(m), R0 = t.rootHz, beatHz = 1 / (2 * g.bar), r = ctx.fixed(102);
  for (const [ratio, gain] of [[1, .14], [1 + beatHz / R0, .12], [1.498, .08]]) {
    const f0 = R0 * ratio, vr = r.uniform(.02, .06), pa = r.uniform(0, 6.3), pb = r.uniform(0, 6.3), A = f0 * .002 / vr; let mm = 0;
    for (let j = 0; j < m; j++) {
      const i = p0 + j, tt = i / SR; if ((j & 63) === 0) mm = mac.mood(i) * .4;   // the ominous end blends triangle towards saw
      const base = TAU * f0 * tt - A * Math.cos(TAU * vr * tt);                     // phase with a slow vibrato, from absolute time
      let a = (base + pa) % TAU; if (a < 0) a += TAU; let b = (base + pb) % TAU; if (b < 0) b += TAU;
      const tri = 2 * Math.abs(a / Math.PI - 1) - 1, sw = b / Math.PI - 1;
      x[j] += (tri + (sw - tri) * mm) * gain;
    }
  }
  const lfo = g.syncHz(.04);
  sweep(x, 'lp', j => lerp(170, 420, mac.mood(p0 + j)) + 80 * Math.sin(TAU * lfo * (p0 + j) / SR), j => lerp(3, 7, mac.mood(p0 + j)), 256, x, p0);
  const P = g.barAt(8);
  for (let j = 0; j < m; j++) x[j] *= .85 + .15 * Math.cos(TAU * (p0 + j) / P);   // rolls in and out over 8 bars
  addWin(ctx, x, 0, 1.6 * lvl);
}

// pad: five sine voices per chord, each with a slow tremolo that repeats in whole bars; chords cross-fade over the bar line
function pad(ctx, lvl) {
  const { g, mac, t, o, i0, i1, n, pre } = ctx, p0 = i0 - pre, m = pre + n, L = F(m), R = F(m), xf = Math.max(1, Math.round(9 / g.bar)) * g.bar, gains = [.02, .016, .016, .01, .008];
  for (const s of ctx.tl.sectionsIn(Math.max(0, ctx.b0 - 8), ctx.b1 + 8)) {
    const st = s.b0 * g.bar, en = s.b1 * g.bar, ja = Math.max(p0, Math.floor((st - xf / 2) * SR)) - p0, jb = Math.min(i1, Math.ceil((en + xf / 2) * SR)) - p0;
    if (jb <= ja) continue;
    const r = RNG(hash32(hash32(o.seed, 103), s.idx + 1));
    s.chord.forEach((semi, v) => {
      const f = t.hz(semi, 4) * Math.pow(2, r.normal(0, 4) / 1200), tr = g.syncHz(.03 + v * .017), tp = r.uniform(0, 6.3), vp = r.uniform(0, 6.3), gv = gains[v % 5];
      const [gl, gr] = panGains(-.7 + 1.4 * v / Math.max(1, s.chord.length - 1), o.width);
      for (let j = ja; j < jb; j++) {
        const tt = (p0 + j) / SR, w = smoothstep((tt - st + xf / 2) / xf) * (1 - smoothstep((tt - en + xf / 2) / xf));
        const y = Math.sin(TAU * f * tt + vp) * (1 + .9 * Math.sin(TAU * tr * tt + tp)) * gv * w;
        L[j] += y * gl; R[j] += y * gr;
      }
    });
  }
  lpIn(L, 1400); lpIn(R, 1400);
  for (let j = 0; j < m; j += 64) { const lv = (1 - .6 * mac.mood(p0 + j)) * 1.6 * lvl; for (let q = j; q < Math.min(m, j + 64); q++) { L[q] *= lv; R[q] *= lv; } }
  addWinCh(ctx, 0, L, 1); addWinCh(ctx, 1, R, 1);
}

// noise bed: band-passed noise, its centre sweeping once every few bars
function bed(ctx, lvl) {
  const { g, mac, i0, n, pre } = ctx, p0 = i0 - pre, m = pre + n, r = ctx.rng(104), rate = g.syncHz(.05);
  for (let c = 0; c < 2; c++) {
    const x = r.noise(m), mul = c ? 1.04 : 1;
    sweep(x, 'bp', j => (600 + 150 * Math.sin(TAU * rate * (p0 + j) / SR)) * mul, 7, 256, x, p0);
    for (let j = 0; j < m; j += 64) { const lv = lerp(.011, .022, mac.wet(p0 + j)) * .9 * lvl; for (let q = j; q < Math.min(m, j + 64); q++) x[q] *= lv; }
    addWinCh(ctx, c, x);
  }
}

// dream crackle: spells of faint radio static. Each spell opens with a pop on a 16th and drops a few more pops on 16ths;
// the clicks in between stay random, and the spell drifts in and out like a weak station.
function crackle(ctx, lvl) {
  const { g, mac, i1 } = ctx, r = ctx.rng(105), fx = ctx.fixed(105), st = ctx.state(105), s16 = g.beat / 4, snap = t => Math.ceil(t / s16 - 1e-9) * s16;
  const cn = Math.round(.004 * SR), click = F(cn); for (let k = 0; k < cn; k++) click[k] = fx.normal() * Math.exp(-k / (.0008 * SR));
  if (st.t === undefined) st.t = snap(fx.uniform(2, 8));
  let spells = 0;
  while (st.t < i1 / SR) {
    const i = Math.round(st.t * SR), dur = r.uniform(.6, 3.5), n = Math.round(dur * SR), x = F(n + cn), acc = F(n + cn);
    const k = r.poisson(r.uniform(25, 140) * dur);
    for (let q = 0; q < k; q++) place(x, r.int(0, n), click, Math.pow(r.uniform(.2, 1), 3) * (r.random() < .5 ? -1 : 1));
    place(acc, 0, click, r.random() < .5 ? -1 : 1);
    for (let q = 1; q * s16 < dur; q++) if (r.random() < .25) place(acc, Math.round(q * s16 * SR), click, r.uniform(.4, .9) * (r.random() < .5 ? -1 : 1));
    for (let j = 0; j < n; j++) x[j] += r.normal(0, .25 * .05);
    const y = lp(bp(x, 900, 4200), 3000), ya = lp(bp(acc, 900, 4200), 3000), fr = r.uniform(.5, 2), fp = r.uniform(0, 6.3);
    for (let j = 0; j < y.length; j++) { const tt = Math.min(1, j / n); y[j] = y[j] * Math.pow(Math.sin(Math.PI * tt), 1.5) * (.6 + .4 * Math.sin(TAU * fr * tt * dur + fp)) + ya[j] * .8; }
    addMono(ctx, y, i, r.uniform(-.7, .7), .08 * lvl, 1); spells++;
    st.t = snap(st.t + dur + r.exponential(lerp(16, 8, mac.wet(i))));
  }
  ctx.events.crackle = spells;
}

// =====================================================================
//  RADIO LAYERS
// =====================================================================
// AM noise, different from phrase to phrase and event to event (all of it in key and on the grid):
//  hiss    each 8-bar phrase picks a band (broadcast AM, narrow shortwave, dark, thin), a fade rate, depth and level,
//          and eases into them over 2 bars
//  hum     each 16-bar phrase decides whether there is hum, on which note (root in three octaves, or the fifth), how
//          buzzy, and how it swells; phrases cross-fade over 2 bars
//  carriers  whistles held on notes: steady, drifting between notes, keyed in a 16th or 8th pattern, a beating pair,
//          or pulsing; pure or a little buzzy, sometimes muffled, 2 to 12 bars
//  dial    sweeps onto a note (glide, S-curve, overshoot and settle, or wobble), one whistle or two, with other stations
//          flicking past in 16ths; sometimes muffled or reversed
//  static  on beats: a crack, a burst, a cluster of cracks on 16ths, a low rumble, or a falling zap
function amNoise(ctx, lvl) {
  const { g, mac, t, o, i0, n, pre, b0, b1 } = ctx, p0 = i0 - pre, m = pre + n, r = ctx.rng(201), barN = g.bar * SR, events = { carriers: {}, dial: 0, static: {} };
  const cache = new Map(), seeded = (salt, k) => RNG(hash32(hash32(o.seed, salt), k + 1));

  // ---- hiss ----
  const hissP = k => {
    if (!cache.has('h' + k)) {
      const q = seeded(2011, k), kind = q.choice(['am', 'am', 'sw', 'dark', 'thin']), band = { am: [300, 3500], sw: [500, 2800], dark: [150, 1500], thin: [1200, 4500] }[kind];
      cache.set('h' + k, { lo: band[0] * q.uniform(.8, 1.25), hi: band[1] * q.uniform(.8, 1.25), fade: q.choice([1, 2, 4, 4, 8]) * barN, depth: q.uniform(.3, .9), ph: q.uniform(0, 1), lv: q.uniform(.6, 1.3) });
    }
    return cache.get('h' + k);
  };
  const hissAt = i => { const bar = Math.max(0, i) / barN, k = Math.floor(bar / 8), w = smoothstep((bar - k * 8) / 2); return [k > 0 ? hissP(k - 1) : hissP(k), hissP(k), w]; };
  const fg = (P, i) => { const q = .5 + .5 * Math.cos(TAU * (i / P.fade + P.ph)); return (1 - P.depth + P.depth * q * q) * P.lv; };
  const wq = ctx.fixed(2014), wav = [0, 1, 2].map(() => [wq.uniform(.008, .04), wq.uniform(0, TAU)]);
  for (let c = 0; c < 2; c++) {
    const x = r.noise(m);
    sweep(x, 'hp', j => { const [a, b, w] = hissAt(p0 + j); return lerp(a.lo, b.lo, w) * (c ? 1.03 : 1); }, Math.SQRT1_2, 256, x, p0);
    sweep(x, 'lp', j => { const [a, b, w] = hissAt(p0 + j); return lerp(a.hi, b.hi, w) * (c ? 1.03 : 1); }, Math.SQRT1_2, 256, x, p0);
    for (let j = 0; j < m; j += 64) {
      const i = p0 + j, [a, b, w] = hissAt(i), wl = (.6 + .8 * mac.wet(i)) * .024 * lvl;
      for (let k = j; k < Math.min(m, j + 64); k++) { const ii = p0 + k, tt = ii / SR; let wd = 0; for (const [f, p] of wav) wd += Math.sin(TAU * f * tt + p); x[k] *= lerp(fg(a, ii), fg(b, ii), w) * (.75 + wd / 12) * wl; }
    }
    addWinCh(ctx, c, x, .15);
  }

  // ---- hum ----
  { const hum = F(m), bA = Math.floor(Math.max(0, p0) / barN / 16) - 1, bB = Math.floor((p0 + m) / barN / 16);
    for (let k = Math.max(0, bA); k <= bB; k++) {
      const q = seeded(2012, k); if (q.random() >= .75) continue;
      const f = t.rootHz * q.choice([1, 2, 2, 4, 3]), a2 = q.uniform(0, .8), a3 = q.uniform(0, .5), drive = q.uniform(.6, 3), lv = q.uniform(.5, 1.4), sw = q.choice([4, 8, 16]) * barN, swd = q.uniform(.1, .5);
      for (let j = 0; j < m; j++) {
        const i = p0 + j, bar = i / barN, e = smoothstep((bar - k * 16) / 2) * (1 - smoothstep((bar - (k + 1) * 16) / 2)); if (e <= 0) continue;
        const ph = TAU * f * i / SR; hum[j] += Math.tanh(drive * (Math.sin(ph) + a2 * Math.sin(2 * ph) + a3 * Math.sin(3 * ph))) / Math.tanh(drive) * lv * e * (1 - swd + swd * Math.cos(TAU * i / sw));
      }
    }
    addWin(ctx, hum, 0, .005 * lvl); }

  // ---- events, bar by bar ----
  const s16 = g.beat / 4;
  for (let b = b0; b < b1; b++) {
    if (r.random() < 1 / 10) {                                                     // a carrier
      const kind = r.choice(['steady', 'steady', 'drift', 'keyed', 'beating', 'pulse']), lenB = r.int(2, 13), nn = g.barAt(b + lenB) - g.barAt(b), fn = Math.min(nn / 2, g.barAt(r.int(1, 4)));
      const f0 = r.random() < .85 ? t.pick(r, 700, 3000) : t.pick(r, 3000, 4500), buzz = r.random() < .3 ? r.uniform(1.5, 4) : 0, gn = r.uniform(.0015, .005), x = F(nn);
      const wob = r.uniform(.0003, .0035), wr = r.uniform(.05, .4), path = [f0, t.step(f0, r.choice([-2, -1, 1, 2])), t.step(f0, r.choice([-1, 1]))].slice(0, r.choice([2, 3]));
      const pat = Array.from({ length: 16 }, () => r.random() < .55), gate = r.choice([1, 2]) * s16, pulseP = r.choice([1, 2]) * g.beat, beatHz = r.random() < .5 ? 1 / g.beat : 1 / g.bar;
      let ph = 0, ph2 = 0;
      for (let j = 0; j < nn; j++) {
        const tt = j / SR, u = j / nn; let f = f0, a = 1;
        if (kind === 'drift') { const seg = Math.min(path.length - 1, Math.floor(u * path.length)), v = smoothstep(u * path.length - seg); f = seg + 1 < path.length ? path[seg] * Math.pow(path[seg + 1] / path[seg], v) : path[seg]; }
        if (kind === 'keyed') { const st = Math.floor(tt / gate), inS = tt - st * gate; a = pat[st % 16] ? Math.min(1, inS / .004, (gate - inS) / .004) : 0; }
        if (kind === 'pulse') a = .5 + .5 * Math.cos(TAU * tt / pulseP);
        ph += TAU * f * (1 + wob * Math.sin(TAU * wr * tt)) / SR; let v = Math.sin(ph);
        if (kind === 'beating') { ph2 += TAU * (f + beatHz) / SR; v = (v + Math.sin(ph2)) / 2; }
        if (buzz) v = Math.tanh(v * buzz) / Math.tanh(buzz);
        x[j] = v * a * smoothstep(j / fn) * smoothstep((nn - j) / fn);
      }
      if (r.random() < .4) lpIn(x, r.uniform(1200, 3000));
      addMono(ctx, x, g.barAt(b), r.uniform(-.6, .6), gn * lvl, .3); events.carriers[kind] = (events.carriers[kind] || 0) + 1;
    }
    if (r.random() < .08 + .12 * mac.wet(g.barAt(b))) {                            // the dial
      const at = g.beatAt(b * 4 + r.int(0, 4)) + (r.random() < .3 ? Math.round(g.beat / 2 * SR) : 0), beats = r.choice([1, 2, 2, 3, 4]), nn = Math.round(beats * g.beat * SR), x = F(nn);
      const shape = r.choice(['glide', 'scurve', 'overshoot', 'wobble']), fz = t.pick(r, 600, 3000), voices = r.random() < .3 ? 2 : 1, atk = Math.round(.01 * SR), rel = Math.round(.015 * SR);
      for (let v = 0; v < voices; v++) {
        const tgt = v ? t.step(fz, r.choice([-2, 2])) : fz, fa = t.pick(r, 400, 3500), over = t.step(tgt, fa < tgt ? 1 : -1), amp = v ? .6 : 1; let ph = 0;
        for (let j = 0; j < nn; j++) {
          const u = Math.min(1, j / (nn * .8)); let f;
          if (shape === 'glide') f = fa * Math.pow(tgt / fa, u);
          else if (shape === 'scurve') f = fa * Math.pow(tgt / fa, smoothstep(u));
          else if (shape === 'overshoot') f = u < .6 ? fa * Math.pow(over / fa, smoothstep(u / .6)) : over * Math.pow(tgt / over, smoothstep((u - .6) / .4));
          else f = fa * Math.pow(tgt / fa, u) * (1 + .01 * Math.sin(TAU * 7 * j / SR) * (1 - u));
          ph += TAU * f / SR; x[j] += Math.sin(ph) * Math.min(1, j / atk, (nn - 1 - j) / rel) * .02 * amp;
        }
      }
      const dens = r.uniform(.2, .9), lo = r.uniform(.4, .9), hi = r.uniform(1.2, 2.2), st = Math.round(s16 * SR);
      for (let q = 0; q * st < nn; q++) if (r.random() < dens) { const nz = bp(r.noise(st), fz * lo, fz * hi); for (let k = 0; k < st && q * st + k < nn; k++) x[q * st + k] += nz[k] * Math.exp(-k / (st * r.uniform(.2, .5))) * .05; }
      if (r.random() < .15) x.reverse();
      if (r.random() < .4) lpIn(x, r.uniform(1500, 3000));
      addMono(ctx, x, at, r.uniform(-.6, .6), r.uniform(.6, 1.3) * lvl, .3); events.dial++;
    }
    for (let kb = b * 4; kb < b * 4 + 4; kb++) {                                     // static, on beats
      const i = g.beatAt(kb); if (r.random() >= .03 + .05 * mac.wet(i)) continue;
      const kind = r.choice(['crack', 'crack', 'burst', 'burst', 'cluster', 'rumble', 'zap']); let x;
      const shot = (dur, d) => { const nn = Math.round(dur * SR), y = r.noise(nn); for (let j = 0; j < nn; j++) y[j] *= Math.exp(-d * j / nn) * (r.random() < .02 ? 3 : 1); return y; };
      if (kind === 'crack') x = bp(shot(r.uniform(.04, .12), r.uniform(6, 12)), r.uniform(800, 2000), r.uniform(4000, 7000));
      if (kind === 'burst') x = bp(shot(r.uniform(.15, .4), r.uniform(4, 9)), r.uniform(150, 400), r.uniform(2500, 4500));
      if (kind === 'cluster') { const cnt = r.int(2, 7); x = F(Math.round((cnt * s16 + .15) * SR)); for (let c = 0, q = 0; c < cnt; c++, q += r.choice([1, 1, 2])) place(x, Math.round(q * s16 * SR), bp(shot(r.uniform(.03, .08), 9), 1000, 6000), r.uniform(.4, 1)); }
      if (kind === 'rumble') x = lp(shot(r.uniform(.5, 1.5), r.uniform(2, 4)), r.uniform(120, 600), 4);
      if (kind === 'zap') { const nn = Math.round(r.uniform(.1, .25) * SR), y = shot(nn / SR, 5), fa = r.uniform(2500, 5000), fb = r.uniform(300, 900); x = sweep(y, 'bp', j => fa * Math.pow(fb / fa, j / nn), 6, 64); }
      if (r.random() < .35) lpIn(x, r.uniform(1500, 3000));
      addMono(ctx, x, i, r.uniform(-.7, .7), r.uniform(.03, .08) * (kind === 'rumble' ? 2 : 1) * lvl, .3); events.static[kind] = (events.static[kind] || 0) + 1;
    }
  }
  ctx.events.carriers = events.carriers; ctx.events.dialSweeps = events.dial; ctx.events.static = events.static;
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

// station clips: made on demand, about 16 bars each, upsampled to the main rate. A fresh set of three is used for
// every 96 bars, so a long stream doesn't keep looping the same material; older sets are dropped.
function clip(ctx, e, j) {
  const S = ctx.stream, key = e * 3 + j;
  if (S.clips.has(key)) return S.clips.get(key);
  ctx.say(`tuning in station ${key + 1}`);
  const { g, t, o } = ctx, DUR = clamp(Math.floor(40 / g.bar), 4, 16) * g.bar + 1, bpm = g.bpm > 128 ? g.bpm / 2 : g.bpm;
  const lo = atRate(22050, () => station(hash32(o.seed, 900 + key), DUR, bpm, t));
  const up = resample(lo, 22050 / SR, Math.floor(lo.length * SR / 22050));
  lpIn(lpIn(up, 9000), 9000);
  for (const k of [...S.clips.keys()]) if (k < (e - 1) * 3) S.clips.delete(k);
  S.clips.set(key, up);
  return up;
}

// shortwave broadcast: in some 8-bar phrases, a 1, 2 or 4 bar loop cut from a station clip on a bar line,
// played at the same speed or slowed by whole octaves (so its beat still sits on the grid), through a slow sweeping filter
function broadcast(ctx, lvl) {
  const { g, mac } = ctx, r = ctx.rng(202), xf = Math.round(Math.min(.4, g.beat / 2) * SR), cut = g.syncHz(1 / 53); let on = 0;
  for (let b = ctx.b0; b < ctx.b1; b++) {
    if (b % 8) continue;
    const at = g.barAt(b); if (r.random() >= .3 + .45 * mac.wet(at)) continue;
    const n = g.barAt(b + 9) - at, c = clip(ctx, Math.floor(b / 96), r.int(0, 3)), loopBars = r.choice([1, 2, 2, 4]), ratio = Math.pow(2, r.choice([-24, -12, -12, 0]) / 12);
    const loopLen = Math.round(loopBars * g.bar * SR), need = Math.ceil(loopLen * ratio) + 2;
    const lastBar = Math.max(2, Math.floor((c.length - need) / (g.bar * SR)) - 1), s0 = Math.round(r.int(1, lastBar) * g.bar * SR);
    const seg = resample(sliceArr(c, s0, need), ratio, loopLen); if (r.random() < .2) seg.reverse();
    const x = F(n);
    for (let p = 0, q = 0; p < n; q++, p = Math.round(q * loopBars * g.bar * SR)) for (let k = 0; k < loopLen && p + k < n; k++) x[p + k] += seg[k] * Math.max(0, Math.min(1, k / xf, (loopLen - 1 - k) / xf));
    sweep(x, 'lp', j => 700 + 1500 * (.5 + .5 * Math.sin(TAU * cut * (at + j) / SR)), Math.SQRT1_2, 256, x);
    hpIn(x, 150);
    const fi = g.barAt(2); for (let j = 0; j < n; j++) x[j] *= smoothstep(j / fi) * smoothstep((n - j) / fi);
    addMono(ctx, x, at, r.uniform(-.4, .4), .5 * lvl, .35); on++;
  }
  ctx.events.broadcastPhrases = on;
}

// stretched station: a second or two of the station smeared over 8 or 16 bars, swelling in from a bar line and out again
function stretch(ctx, lvl) {
  const { g, mac } = ctx, r = ctx.rng(203), st = ctx.state(203); let on = 0;
  if (st.busy === undefined) st.busy = 0;
  for (let b = ctx.b0; b < ctx.b1; b++) {
    if (b % 8 || b < st.busy) continue;
    const len = r.choice([8, 16, 16]), at = g.barAt(b); st.busy = b + len;
    if (r.random() >= .4 + .3 * mac.wet(at)) continue;
    const c = clip(ctx, Math.floor(b / 96), r.int(0, 3)), gl = Math.round(r.uniform(1.2, 3.5) * SR), edge = Math.round(1.5 * SR), gs = r.int(edge, Math.max(edge + 1, c.length - gl - edge));
    const grain = c.subarray(gs, gs + gl), n = g.barAt(b + len + 2) - at;
    const ch = [0, 1].map(() => { const y = normalize(bpIn(paulstretch(grain, n, r), 200, 3500)); for (let j = 0; j < n; j++) y[j] *= Math.pow(Math.sin(Math.PI * Math.min(1, j / n)), .7); return y; });
    addStereo(ctx, ch[0], ch[1], at, .3 * lvl, .5); on++;
  }
  ctx.events.stretchedPhrases = on;
}

// space weather: whistlers falling onto a note, trills between two notes in 16ths or 32nds, heterodynes gliding
// note to note, crashes on beats, and flares that pulse in 8ths or quarters
function weather(ctx, lvl) {
  const { g, mac, t } = ctx, r = ctx.rng(204), count = {};
  for (let b = ctx.b0; b < ctx.b1; b++) {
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
// breathing on the half bar. Phases come from time since the section began, so any chunk can render any part of it.
function shimmer(ctx, lvl) {
  const { g, t, o, i0, i1, n, pre } = ctx, p0 = i0 - pre, m = pre + n, x = F(m), c6 = 6 / 1200 * Math.LN2, w7 = TAU * .07;
  for (const s of ctx.tl.sectionsIn(Math.max(0, ctx.b0 - 2), ctx.b1 + 2)) {
    const s0 = Math.max(0, g.barAt(s.b0 - 1)), s1 = g.barAt(s.b1 + 1), dur = (s1 - s0) / SR, ja = Math.max(p0, s0) - p0, jb = Math.min(i1, s1) - p0;
    if (jb <= ja) continue;
    const r = RNG(hash32(hash32(o.seed, 205), s.idx + 1)), freqs = s.chord.map(semi => t.hz(semi, 4)), oscs = [];
    for (const f of freqs) for (let v = 0; v < 3; v++) oscs.push({ f: f * Math.pow(2, r.normal(0, 6) / 1200), p: r.uniform(0, TAU) });
    const sh = freqs.slice(2).map(f => ({ f: f * 2, lf: g.syncHz(r.uniform(.03, .12)), lp: r.uniform(0, TAU) }));
    const atk = Math.min(dur / 3, 2 * g.bar), P = g.syncHz(r.uniform(.02, .06)), raw = F(jb - ja), hi = F(jb - ja);
    for (let j = ja; j < jb; j++) {
      const tt = (p0 + j - s0) / SR, warp = tt + c6 * (1 - Math.cos(w7 * tt)) / w7; let a = 0, b = 0;   // warp: a slow 6-cent bend
      for (const q of oscs) a += saw(q.p + TAU * q.f * warp);
      for (const q of sh) b += Math.sin(TAU * q.f * tt) * (.5 + .5 * Math.sin(TAU * q.lf * tt + q.lp));
      const env = Math.min(1, tt / atk) * Math.min(1, (dur - tt) / atk);
      raw[j - ja] = Math.tanh(a / oscs.length * 2.2) * env; hi[j - ja] = b / Math.max(1, sh.length) * .35 * env;
    }
    sweep(raw, 'lp', k => 500 + 1800 * (.5 + .5 * Math.sin(TAU * P * (p0 + ja + k) / SR - 1.6)), Math.SQRT1_2, 256, raw, p0 + ja);
    for (let k = 0; k < raw.length; k++) x[ja + k] += raw[k] + hi[k];
  }
  hpIn(x, 90);
  const hb = 2 * g.beat * SR;
  for (let j = 0; j < m; j++) { const ph = ((p0 + j) / hb) % 1; x[j] *= .7 + .3 * Math.pow(.5 + .5 * Math.cos(TAU * ph), 2); }
  const d = Math.round(.013 * SR), R = F(m); for (let j = d; j < m; j++) R[j] = x[j - d];   // the right side a few ms late, for width
  addWinStereo(ctx, x, R, .2 * lvl, .8);
}

// pulsar: a slow, regular radio pulse, heard as if received. Each pulse arrives dispersed: a quick fall from high onto a
// note of the current chord, then a soft ring (or just a click). Each 8-bar phrase picks a period on the 16th grid (a quarter,
// a half, a dotted 8th, 5 or 7 sixteenths, so some cycle against the bar), a shape (plain, with a fainter interpulse halfway,
// or drifting step by step through the chord) and a register. Pulses twinkle in strength, sometimes vanish for a bar or two,
// and very occasionally glitch into a brief run of 16ths. It drifts across the stereo field and echoes darkly, if at all.
function pulsar(ctx, lvl) {
  const { g, mac, t } = ctx, r = ctx.rng(206), s16 = g.beat / 4; let on = 0, nulls = 0, glitches = 0;
  const pulse = (f, click, amp) => {
    const n = Math.round((click ? .12 : r.uniform(.25, .6)) * SR), o = F(n), fall = r.uniform(.015, .06), hi = f * Math.pow(2, r.uniform(1.5, 3));
    const dec = click ? r.uniform(25, 45) : r.uniform(6, 14), fm = r.random() < .4 ? r.uniform(.3, 1.2) : 0; let ph = 0;
    for (let j = 0; j < n; j++) { const tt = j / SR, ff = tt < fall ? hi * Math.pow(f / hi, tt / fall) : f; ph += TAU * ff / SR; o[j] = Math.sin(ph + fm * Math.exp(-tt * 20) * Math.sin(2 * ph)) * Math.exp(-tt * dec) * Math.min(1, j / 30) * amp; }
    return o;
  };
  for (let b = ctx.b0; b < ctx.b1; b++) {
    if (b % 8 || r.random() >= .3 + .35 * mac.pulse(g.barAt(b))) continue;
    const at = g.barAt(b), x = F(g.barAt(b + 12) - at), steps = 128;
    const period = r.choice([4, 4, 8, 3, 6, 5, 7, 2]), shape = r.choice(['click', 'tone', 'tone', 'inter', 'drift']), reg = r.choice([2, 4, 4, 8]);
    const pos = s => Math.round((b * 16 + s) * s16 * SR) - at;
    let s = r.int(0, period), idx = 0, nullTo = -1, glitchTo = -1;
    while (s < steps) {
      const chord = ctx.tl.chordAt(b + Math.floor(s / 16)).chord;
      if (s > nullTo && r.random() < .03) { nullTo = s + 16 * r.int(1, 3); nulls++; }          // the pulse vanishes for a bar or two
      if (glitchTo < s && r.random() < .012) { glitchTo = s + r.int(4, 9); glitches++; }       // a brief run of 16ths
      if (s >= nullTo) {
        if (shape === 'drift') { if (r.random() < .5) idx = (idx + 1) % chord.length; } else if (r.random() < .08) idx = r.int(0, chord.length);
        const f = t.hz(chord[idx % chord.length], reg), env = Math.pow(Math.sin(Math.PI * s / steps), .6), tw = Math.min(2, Math.exp(r.normal(0, .45)));   // twinkle
        place(x, pos(s), pulse(f, shape === 'click', .2 * env * tw));
        if (shape === 'inter' && glitchTo < s) place(x, pos(s + Math.max(1, Math.floor(period / 2))), pulse(t.step(f, r.choice([-2, 2])), false, .07 * env * tw));
      }
      s += glitchTo > s ? 1 : period;
    }
    // darker, slowly opening and closing; drifting across the field; dark short echoes, or none
    const P = g.barAt(16);
    sweep(x, 'lp', j => 1200 + 2000 * (.5 + .5 * Math.sin(TAU * (at + j) / P)), Math.SQRT1_2, 256, x, at); hpIn(x, 80);
    const L = F(x.length), R = F(x.length), pp = r.uniform(0, TAU), P8 = g.barAt(8);
    for (let j = 0; j < x.length; j++) { const p = .6 * Math.sin(TAU * (at + j) / P8 + pp); L[j] = x[j] * Math.cos((p + 1) * Math.PI / 4); R[j] = x[j] * Math.sin((p + 1) * Math.PI / 4); }
    const fb = r.random() < .3 ? 0 : r.uniform(.25, .45), D = Math.round(r.choice([.75, 1, 1.5]) * g.beat * SR);
    addStereo(ctx, fb ? fbDelay(L, D, fb, .7) : L, fb ? fbDelay(R, Math.round(D * 1.5), fb * .8, .7) : R, at, .4 * lvl, .7); on++;
  }
  ctx.events.pulsarPhrases = on; if (nulls) ctx.events.pulsarNulls = nulls; if (glitches) ctx.events.pulsarGlitches = glitches;
}

// transmissions: a two-note chime then a garbled PA voice; quindar beeps either side of a stray voice;
// modem and data-tape chirps. Every tone is a note of the key, every event starts on a beat, and the voices speak in 16ths.
function pa(x) { bpIn(x, 450, 3200); const D = Math.round(.007 * SR); for (let i = x.length - 1; i >= D; i--) x[i] += .5 * x[i - D]; for (let i = 0; i < x.length; i++) x[i] = Math.tanh(x[i] * 2.2); return x; }
function tone(f, dur, amp = 1, square = false) { const n = Math.round(dur * SR), o = F(n), a = Math.round(.005 * SR); for (let j = 0; j < n; j++) { const s = Math.sin(TAU * f * j / SR); o[j] = (square ? Math.sign(s) : s) * amp * Math.min(1, j / a, (n - 1 - j) / a); } return o; }
// a PA chime, different every time: 1 to 4 notes walking the pentatonic scale, on 16ths, 8ths, dotted 8ths or quarters,
// in one of five tones (soft sine, tuned bell, glass, a small FM tine, a muted pluck), sometimes muffled with distance,
// sometimes played backwards so it swells up into the beat. Quiet: it is a distant signal, not a doorbell.
function chime(r, t, g) {
  const notes = r.choice([1, 2, 2, 3, 3, 4]), step = g.beat * r.choice([.25, .5, .5, .75, 1]), tone = r.choice(['sine', 'bell', 'glass', 'fm', 'muted']);
  const dec = tone === 'muted' ? r.uniform(6, 12) : r.uniform(.8, 3), len = Math.round(((notes - 1) * step + Math.min(4, 5 / dec)) * SR), sig = F(len);
  let f = r.random() < .8 ? t.pick(r, 500, 1500) : t.pick(r, 250, 500);
  for (let k = 0; k < notes; k++) {
    if (k) f = t.step(f, r.choice([-3, -2, -1, -1, 1, 1, 2, 3]));
    const n = len - Math.round(k * step * SR), a = r.uniform(.6, 1), c = F(n);
    for (let j = 0; j < n; j++) {
      const tt = j / SR, e = Math.exp(-tt * dec) * Math.min(1, j / 80); let v;
      if (tone === 'sine') v = Math.sin(TAU * f * tt);
      else if (tone === 'bell') v = Math.sin(TAU * f * tt) + .4 * Math.sin(TAU * 2 * f * tt) * Math.exp(-tt * 3) + .25 * Math.sin(TAU * 3 * f * tt) * Math.exp(-tt * 6);
      else if (tone === 'glass') v = Math.sin(TAU * f * tt) + .3 * Math.sin(TAU * 4 * f * tt) * Math.exp(-tt * 5);
      else if (tone === 'fm') v = Math.sin(TAU * f * tt + 1.5 * Math.exp(-tt * 8) * Math.sin(TAU * 2 * f * tt));
      else v = Math.sin(TAU * f * tt) + .2 * Math.sin(TAU * 2 * f * tt);
      c[j] = v * e * a;
    }
    place(sig, Math.round(k * step * SR), c);
  }
  if (r.random() < .5) lpIn(sig, r.uniform(1200, 3500));        // further away
  normalize(sig); for (let j = 0; j < len; j++) sig[j] *= .2;
  if (r.random() < .2) { sig.reverse(); return { sig, offset: len }; }   // backwards: swells up and stops on the beat
  return { sig, offset: 0 };
}
function transmissions(ctx, lvl) {
  const { g, mac, t } = ctx, r = ctx.rng(207), count = {}, s16 = g.beat / 4, B = k => Math.round(k * g.beat * SR);
  const VOW = [[730, 1090, 2440], [270, 2290, 3010], [300, 870, 2240], [530, 1840, 2480], [570, 840, 2410]];
  const voice = (n, f0) => {
    const glot = F(n), out = F(n); let p = 0;
    for (let j = 0; j < n; j++) { p += TAU * f0 * (1 + .03 * Math.sin(TAU * 2.3 * j / SR)) / SR; glot[j] = saw(p) + r.normal(0, .08); }
    for (let b = 0; b < n;) {
      const seg = Math.round(s16 * r.choice([1, 1, 2]) * SR);
      if (r.random() >= .2) { const Fm = r.choice(VOW), gl = glot.subarray(b, Math.min(n, b + seg)), L = gl.length, w = F(L); for (let j = 0; j < L; j++) w[j] = Math.min(1, j / (.005 * SR)) * Math.pow(1 - j / L, 1.5); Fm.forEach((f, k) => { const y = bp(gl, f * .9, f * 1.1); for (let j = 0; j < L; j++) out[b + j] += y[j] / (k + 1) * w[j]; }); }
      b += seg;
    }
    return pa(normalize(out));
  };
  for (let b = ctx.b0; b < ctx.b1; b++) {
    if (r.random() >= .06 + .08 * mac.wet(g.barAt(b))) continue;
    const kind = r.choice(['call', 'chime', 'quindar', 'quindar', 'modem', 'datatape']), x = F(g.barAt(6) + SR), beat0 = r.int(0, 4);
    if (kind === 'call' || kind === 'chime') {
      const { sig, offset } = chime(r, t, g);
      place(x, B(4) - offset, sig, 1);                     // the chime's first note (or a reversed chime's peak) lands 4 beats in
      if (kind === 'call') place(x, B(4 + r.choice([3, 4, 6])), voice(Math.round(g.bar * r.choice([1, 1.5, 2]) * SR), t.pick(r, 110, 190, t.scaleSet)), .35);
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
    const lead = kind === 'call' || kind === 'chime' ? B(4) : 0;   // chime events start 4 beats early, to leave room for a swell
    addMono(ctx, x, g.beatAt(b * 4 + beat0) - lead, r.uniform(-.5, .5), .25 * lvl, .5); count[kind] = (count[kind] || 0) + 1;
  }
  ctx.events.transmissions = count;
}

// tape, applied to each finished chunk: wow and flutter (reading a little behind, with the last moments of the previous
// chunk kept so the wow runs on), gentle saturation, hiss, dropouts that start on a 16th and last 1 to 4 sixteenths,
// and the odd stutter that repeats a 16th on the last beat of a bar
function tape(ctx, a, L, R) {
  const { g, n, i0 } = ctx, st = ctx.state(208), H = 2048;
  if (!st.h) st.h = [F(H), F(H)];
  if (!(a > 0)) { st.h = [L.slice(n - H), R.slice(n - H)]; return; }
  const r = ctx.rng(208), aw = Math.min(1, a), s16 = Math.round(g.beat / 4 * SR);
  for (let c = 0; c < 2; c++) {
    const x = c ? R : L, full = F(H + n); full.set(st.h[c]); full.set(x, H); st.h[c] = full.slice(n);
    for (let i = 0; i < n; i++) {
      const tt = (i0 + i) / SR, d = (.008 + aw * (.0045 * Math.sin(TAU * .31 * tt) + .0003 * Math.sin(TAU * 5.1 * tt + 1) + .002 * Math.sin(TAU * .07 * tt + 2))) * SR;
      const idx = H + i - d, j = Math.floor(idx), f = idx - j; x[i] = full[j] * (1 - f) + full[j + 1] * f;
    }
  }
  const k = 1 + .3 * a, tk = Math.tanh(k);
  for (const x of [L, R]) { for (let i = 0; i < n; i++) x[i] = Math.tanh(x[i] * k) / tk; const h = bpIn(r.noise(n, .014 * a), 1500, 6500); for (let i = 0; i < n; i++) x[i] += h[i]; }
  let drops = 0, stutters = 0;
  for (let q = ctx.b0 * 16; q < ctx.b1 * 16; q++) {
    if (r.random() >= .012 * a) continue;
    const s0 = Math.round(q * g.beat / 4 * SR) - i0, len = s16 * r.int(1, 5), dep = r.uniform(.3, .85), pre = 2048;
    if (s0 + len > n) continue;
    for (const x of [L, R]) { const lo = lp(x.subarray(Math.max(0, s0 - pre), s0 + len), 1200), off = s0 - Math.max(0, s0 - pre); for (let j = 0; j < len; j++) { const w = 1 - dep * (.5 - .5 * Math.cos(TAU * j / len)); x[s0 + j] = x[s0 + j] * w + lo[off + j] * (1 - w); } }
    drops++;
  }
  for (let b = ctx.b0; b < ctx.b1; b++) {
    if (r.random() >= .04 * a) continue;
    const s0 = g.beatAt(b * 4 + 3) - i0, reps = r.int(2, 4), xf = Math.round(.002 * SR);
    for (const x of [L, R]) { const src = x.slice(s0, s0 + s16); for (let j = s16; j < s16 * reps && s0 + j < n; j++) { const k2 = j % s16, e = Math.min(1, k2 / xf, (s16 - 1 - k2) / xf); x[s0 + j] = src[k2] * e; } }
    stutters++;
  }
  ctx.events.tapeDropouts = drops; ctx.events.tapeStutters = stutters;
}

const LAYER_FN = { heart, drone, pad, bed, crackle, am: amNoise, broadcast, stretch, weather, shimmer, pulsar, transmissions };

// =====================================================================
//  RENDER: a fixed-length piece is the first N bars of the stream, faded out and normalised
// =====================================================================
function mergeEvents(into, ev) { for (const [k, v] of Object.entries(ev)) { if (typeof v === 'object') { into[k] = into[k] || {}; for (const [a, b] of Object.entries(v)) into[k][a] = (into[k][a] || 0) + b; } else into[k] = (into[k] || 0) + v; } }
function render(opts, onProgress = () => {}) {
  const s = new Stream(opts), { g, o } = s, t0 = Date.now();
  const nBars = Math.max(CHUNK, CHUNK * Math.round(o.minutes * 60 / g.bar / CHUNK)), chunks = nBars / CHUNK, N = g.barAt(nBars);
  const L = F(N), R = F(N), events = {}; let at = 0;
  for (let c = 0; c < chunks; c++) { const ch = s.next(m => onProgress(m, c / chunks)); L.set(ch.L, at); R.set(ch.R, at); at += ch.L.length; mergeEvents(events, ch.events); }
  if (!o._raw) {
    const T = N / SR, fo = Math.min(10, T / 3); let peak = 1e-9;
    for (let i = 0; i < N; i++) { const f = Math.min(1, (T - i / SR) / fo); L[i] *= f; R[i] *= f; peak = Math.max(peak, Math.abs(L[i]), Math.abs(R[i])); }
    const k = Math.pow(10, o.masterDb / 20) / peak; for (let i = 0; i < N; i++) { L[i] *= k; R[i] *= k; }
  }
  onProgress('done', 1);
  const active = LAYERS.filter(l => o.layers[l.id] > 0).map(l => l.id);
  return {
    sr: SR, L, R,
    info: {
      version: VERSION, created: stamp(new Date()), seed: o.seed, bpm: o.bpm, key: s.t.name, bars: nBars, seconds: N / SR,
      chords: s.tl.sectionsIn(0, nBars).map(x => ({ bar: x.b0, bars: Math.min(x.b1, nBars) - x.b0, chord: CHORD_NAMES[s.t.scale][x.ci] })), layers: active, events, renderMs: Date.now() - t0,
      // everything render() needs to make this piece again (the key is the one actually used, even if the seed picked it)
      settings: { seed: o.seed, seconds: Math.round(N / SR * 1000) / 1000, bpm: o.bpm, key: NOTE_NAMES[s.t.key], scale: o.scale, mood: o.mood, wet: o.wet, pulse: o.pulse, reverb: o.reverb, width: o.width, masterDb: o.masterDb, layers: Object.assign({}, o.layers) },
    },
  };
}

// local date and time, compact: 20261215-1641
function stamp(d) { const p = n => String(n).padStart(2, '0'); return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}`; }
const fileName = info => `sj-${info.seed}-${info.created}.wav`;

// the comment embedded in a WAV: a few readable lines, then a "settings: {...}" line of JSON that render() accepts
function commentFor(i) {
  const secs = Math.round(i.seconds), ev = Object.entries(i.events).map(([k, v]) => typeof v === 'object' ? [k, Object.entries(v).map(([a, b]) => `${b} ${a}`).join(', ')] : [k, v]).filter(([, v]) => v).map(([k, v]) => `${k}: ${v}`);
  return [
    `smooth-jazz ${i.version} | seed ${i.seed} | ${i.key} | ${i.bpm} bpm | ${i.bars} bars | ${Math.floor(secs / 60)}:${String(secs % 60).padStart(2, '0')} | ${i.created}`,
    `layers: ${i.layers.map(l => `${l} ${i.settings.layers[l]}`).join(', ')}`,
    `chords: ${i.chords.map(c => `${c.chord} at bar ${c.bar + 1}`).join(', ')}`,
    `events: ${ev.join('; ')}`,
    `settings: ${JSON.stringify(i.settings)}`,
  ].join('\n');
}
// a RIFF LIST/INFO chunk (ISFT = software, ICMT = comment). It goes after the audio, so the audio is untouched.
function infoChunk(info) {
  const bytes = [], str = s => { for (let i = 0; i < s.length; i++) { const c = s.charCodeAt(i); bytes.push(c < 128 ? c : 63); } }, u32 = n => bytes.push(n & 255, n >>> 8 & 255, n >>> 16 & 255, n >>> 24 & 255);
  str('INFO');
  for (const [id, s] of [['ISFT', 'smooth-jazz ' + info.version], ['ICMT', commentFor(info)]]) { str(id); u32(s.length + 1); str(s); bytes.push(0); if (bytes.length & 1) bytes.push(0); }
  const body = bytes.splice(0); str('LIST'); u32(body.length); return Uint8Array.from(bytes.concat(body));
}

// 16-bit stereo WAV with triangular dither; the piece's info is embedded when there is any
function toWav(out, seed = 0) {
  const { L, R, sr } = out, n = L.length, tail = out.info ? infoChunk(out.info) : new Uint8Array(0), buf = new ArrayBuffer(44 + n * 4 + tail.length), v = new DataView(buf), d = RNG(hash32(seed, 7777));
  const str = (p, s) => { for (let i = 0; i < s.length; i++) v.setUint8(p + i, s.charCodeAt(i)); };
  str(0, 'RIFF'); v.setUint32(4, 36 + n * 4 + tail.length, true); str(8, 'WAVE'); str(12, 'fmt '); v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 2, true);
  v.setUint32(24, sr, true); v.setUint32(28, sr * 4, true); v.setUint16(32, 4, true); v.setUint16(34, 16, true); str(36, 'data'); v.setUint32(40, n * 4, true);
  for (let i = 0, p = 44; i < n; i++) for (const x of [L, R]) { const s = Math.round(x[i] * 32767 + d.random() - .5 + d.random() - .5); v.setInt16(p, s < -32768 ? -32768 : s > 32767 ? 32767 : s, true); p += 2; }
  new Uint8Array(buf).set(tail, 44 + n * 4);
  return buf;
}

const API = { VERSION, LAYERS, DEFAULTS, NOTE_NAMES, CHUNK, Stream, render, toWav, fileName, normalizeOptions };
if (typeof module !== 'undefined' && module.exports) module.exports = API;
else root.SmoothJazz = API;

// ---------- worker ----------
//   { cmd: 'render', options }       -> { type: 'progress', message, fraction } ... { type: 'done', wav, info }
//   { cmd: 'stream-start', options } -> { type: 'stream-info', info }
//   { cmd: 'stream-next' }           -> { type: 'chunk', L, R, bar0, bars, chord, layers, events }
//   { cmd: 'stream-set', options }   (live changes; apply from the next chunk)
if (typeof WorkerGlobalScope !== 'undefined' && root instanceof WorkerGlobalScope) {
  let stream = null;
  root.onmessage = e => {
    const { cmd, options } = e.data || {};
    try {
      if (cmd === 'render') {
        const out = render(options, (message, fraction) => root.postMessage({ type: 'progress', message, fraction }));
        root.postMessage({ type: 'progress', message: 'writing WAV', fraction: 1 });
        const wav = toWav(out, out.info.seed);
        root.postMessage({ type: 'done', wav, info: out.info }, [wav]);
      }
      if (cmd === 'stream-start') { stream = new Stream(options); root.postMessage({ type: 'stream-info', info: stream.info }); }
      if (cmd === 'stream-set' && stream) stream.set(options);
      if (cmd === 'stream-next' && stream) { const c = stream.next(); root.postMessage({ type: 'chunk', ...c }, [c.L.buffer, c.R.buffer]); }
    } catch (err) { root.postMessage({ type: 'error', message: String((err && err.stack) || err) }); }
  };
}
})(typeof self !== 'undefined' ? self : globalThis);
