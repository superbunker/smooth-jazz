"""
sound.py: render the Blebbing soundscape to a WAV file.

A slow heartbeat, a soft low drone, a warm open pad, a faint filtered-noise bed and
the odd spell of distant, dreamlike radio crackle. A few slow "macro"
curves (mood, wetness, pulse) drift over the length of the piece, so it changes
as it goes, and the pad moves through a few chords.

numpy + scipy only.

Usage:
    python3 sound.py                      # default seed/length -> blebbing_<seed>.wav
    python3 sound.py --seed 7 --minutes 10 --out flesh.wav
    python3 sound.py --mood 0.8 --wet 0.6 # bias the drift (0..1)

Or run app.py for a window. Everything else is in SETTINGS below.
"""
import argparse
import numpy as np
from scipy import signal
from scipy.io import wavfile

# =============================================================================
#  SETTINGS: change these to alter the output
# =============================================================================
SR = 44100
SECONDS = 120                  # 360 = 6 minutes
SEED = 112358

# --- how the piece drifts over time ------------------------------------------
# Each macro is a smooth random curve between 0 and 1. "bias" pulls its centre,
# "swing" is how far it wanders, "every" is roughly how many seconds between turns.
MACROS = {
    'mood':  dict(bias=0.22, swing=0.18, every=65),   # 0 serene (III) .. 1 ominous (IV)
    'wet':   dict(bias=0.35, swing=0.25, every=45),   # crackle frequency, bed level
    'pulse': dict(bias=0.45, swing=0.25, every=55),   # heartbeat tempo and weight
}
FADE_IN, FADE_OUT = 6.0, 10.0  # seconds

# --- heartbeat ---------------------------------------------------------------
HEART_BPM = (35, 45)           # tempo range, follows 'pulse' (Blebbing VII runs at ~39)
HEART_DUB_DELAY = 0.27         # seconds between lub and dub
HEART_LUB, HEART_DUB = 0.9, 0.5
HEART_PITCH = (95, 36)         # Hz, start -> end of each thump
HEART_LEVEL = 0.55

# --- drone -------------------------------------------------------------------
ROOT = 55.0                    # Hz (A1); everything is tuned to this
DRONE_VOICES = [(1.0, 0.14), (1.0045, 0.12), (1.498, 0.08)]   # (ratio, gain)
DRONE_CUTOFF = (170, 420)      # lowpass Hz, serene .. ominous
DRONE_Q = (3.0, 7.0)           # resonance, serene .. ominous
DRONE_LFO = (0.04, 80)         # filter sway: rate Hz, depth Hz
DRONE_GRIT = 0.4               # how much of the ominous end blends triangle -> saw
DRONE_LEVEL = 1.6

# --- pad ---------------------------------------------------------------------
# Chords as semitones above A3 (220 Hz). The first is Blebbing's own chord.
PAD_CHORDS = [
    [0, 4, 7, 11, 12],         # A maj7
    [-3, 4, 7, 9, 12],         # F#m7/A colour
    [-7, 0, 4, 7, 11],         # D maj9-ish
    [-5, 2, 7, 9, 12],         # E sus
]
PAD_CHORD_SECONDS = (35, 70)   # how long each chord holds
PAD_CROSSFADE = 9.0
PAD_TREMOLO = (0.03, 0.017)    # base rate + step per voice, Hz
PAD_CUTOFF = 1400
PAD_LEVEL = 1.0                # fades down as mood turns ominous
PAD_DETUNE_CENTS = 4

# --- wet bed (filtered noise) ------------------------------------------------
BED_CENTRE, BED_SWAY, BED_RATE, BED_Q = 600, 150, 0.05, 7.0   # narrower, slower sweep = less woosh
BED_LEVEL = (0.011, 0.022)     # dry .. wet
BED_REVERB = 0.0               # how much of the bed goes to the reverb

# --- crackle: faint, distant radio static, like in a dream --------------------
CRACKLE_GAP = (16.0, 8.0)      # mean seconds between crackle spells, dry .. wet
CRACKLE_SPELL = (0.6, 3.5)     # seconds each spell lasts
CRACKLE_CLICKS = (25, 140)     # clicks per second within a spell
CRACKLE_HISS = 0.25            # faint hiss under the clicks, relative to them
CRACKLE_BAND = (900, 4200)     # Hz, the narrow "radio" band
CRACKLE_DISTANCE = 3000        # Hz lowpass: lower = farther away
CRACKLE_LEVEL = 0.02           # very faint; 0.2 is clearly audible, 0 turns it off
CRACKLE_REVERB = 1.0           # how much goes to the reverb (dreamy smear)

# --- space -------------------------------------------------------------------
REVERB_SECONDS = 3.2
REVERB_MIX = 0.18
STEREO_WIDTH = 0.8             # 0 mono .. 1 wide
MASTER_DB = -1.0               # peak level after the soft compressor
# =============================================================================


def main():
    ap = argparse.ArgumentParser(description=__doc__.split('\n')[1])
    ap.add_argument('--seed', type=int, default=SEED)
    ap.add_argument('--minutes', type=float, default=SECONDS / 60)
    ap.add_argument('--out', default=None)
    ap.add_argument('--mood', type=float, default=None, help='override mood bias, 0..1')
    ap.add_argument('--wet', type=float, default=None, help='override wet bias, 0..1')
    ap.add_argument('--pulse', type=float, default=None, help='override pulse bias, 0..1')
    a = ap.parse_args()
    out = a.out or f'blebbing_{a.seed}.wav'
    render(a.seed, a.minutes * 60, out, mood=a.mood, wet=a.wet, pulse=a.pulse)


# ---------------------------------------------------------------- helpers
def lerp(a, b, x):
    return a + (b - a) * x


def smoothstep(x):
    x = np.clip(x, 0, 1)
    return x * x * (3 - 2 * x)


def macro(rng, n, bias, swing, every):
    """Smooth 0..1 curve: random points every ~`every` s, eased between."""
    dur = n / SR
    pts_t = np.concatenate([[0], np.cumsum(rng.uniform(0.6, 1.4, int(dur / every) + 3) * every)])
    pts_v = np.clip(bias + rng.uniform(-1, 1, len(pts_t)) * swing, 0, 1)
    t = np.arange(n) / SR
    i = np.clip(np.searchsorted(pts_t, t) - 1, 0, len(pts_t) - 2)
    f = smoothstep((t - pts_t[i]) / (pts_t[i + 1] - pts_t[i]))
    return lerp(pts_v[i], pts_v[i + 1], f)


def biquad(kind, f, q):
    f = min(max(f, 10), SR * 0.45)
    w = 2 * np.pi * f / SR
    c, s = np.cos(w), np.sin(w)
    al = s / (2 * q)
    if kind == 'lp':
        b = [(1 - c) / 2, 1 - c, (1 - c) / 2]
    else:   # constant-peak bandpass
        b = [al, 0, -al]
    a = [1 + al, -2 * c, 1 - al]
    return np.array(b) / a[0], np.array(a) / a[0]


def sweep(x, kind, freq, q, block=256):
    """Filter with a cutoff that changes over time (one value per block)."""
    y = np.empty_like(x)
    zi = np.zeros(2)
    qs = np.broadcast_to(q, x.shape)
    for s in range(0, len(x), block):
        e = min(len(x), s + block)
        b, a = biquad(kind, freq[s], qs[s])
        y[s:e], zi = signal.lfilter(b, a, x[s:e], zi=zi)
    return y


def osc(freq, shape='sine', phase=0.0):
    """Oscillator; freq may be a number or a per-sample array."""
    ph = phase + 2 * np.pi * np.cumsum(np.broadcast_to(freq, (N,))) / SR
    if shape == 'sine':
        return np.sin(ph)
    saw = (ph / np.pi) % 2 - 1
    if shape == 'saw':
        return saw
    return 2 * np.abs(saw) - 1   # triangle


def pan(x, p):
    """Equal-power pan, p in -1..1 (scalar or array) -> (2, n)."""
    p = np.asarray(p) * STEREO_WIDTH
    return np.stack([x * np.cos((p + 1) * np.pi / 4), x * np.sin((p + 1) * np.pi / 4)])


# ---------------------------------------------------------------- voices
def heart(rng, mac):
    out = np.zeros(N + SR)
    bpm = lerp(HEART_BPM[0], HEART_BPM[1], mac['pulse'])
    weight = 0.75 + 0.5 * mac['pulse'] + 0.2 * mac['mood']
    tt = np.arange(int(0.45 * SR)) / SR
    # pitch falls exponentially, like the browser version's exponential ramp
    k = np.log(HEART_PITCH[1] / HEART_PITCH[0]) / 0.2
    f = HEART_PITCH[0] * np.exp(k * np.minimum(tt, 0.2))
    env = np.minimum(1, tt / 0.012) * np.exp(-tt / 0.07)
    thump = np.sin(2 * np.pi * np.cumsum(f) / SR) * env
    t = 1.0
    while t < N / SR:
        i = int(t * SR)
        g = weight[i] * rng.uniform(0.9, 1.05)
        for at, amp in ((t, HEART_LUB), (t + HEART_DUB_DELAY, HEART_DUB)):
            j = int(at * SR)
            out[j:j + len(thump)] += thump * amp * g
        t += 60 / bpm[i] * rng.uniform(0.97, 1.03)
    return pan(out[:N] * HEART_LEVEL, 0)


def drone(rng, mac):
    mood = mac['mood']
    x = np.zeros(N)
    for ratio, g in DRONE_VOICES:
        f = ROOT * ratio * (1 + 0.002 * osc(rng.uniform(0.02, 0.06)))
        tri, sw = osc(f, 'tri', rng.uniform(0, 6.3)), osc(f, 'saw', rng.uniform(0, 6.3))
        x += lerp(tri, sw, mood * DRONE_GRIT) * g
    cut = lerp(DRONE_CUTOFF[0], DRONE_CUTOFF[1], mood) + DRONE_LFO[1] * osc(DRONE_LFO[0])
    y = sweep(x, 'lp', cut, lerp(DRONE_Q[0], DRONE_Q[1], mood))
    return pan(y * DRONE_LEVEL, 0)


def pad(rng, mac):
    t = np.arange(N) / SR
    # chord schedule
    starts, chords, s = [], [], 0.0
    ci = 0
    while s < N / SR:
        starts.append(s)
        chords.append(PAD_CHORDS[ci])
        s += rng.uniform(*PAD_CHORD_SECONDS)
        ci = rng.choice([c for c in range(len(PAD_CHORDS)) if c != ci]) if len(PAD_CHORDS) > 1 else 0
    out = np.zeros((2, N))
    gains = [0.02, 0.016, 0.016, 0.01, 0.008]
    level = PAD_LEVEL * (1 - 0.6 * mac['mood'])
    for k, (st, ch) in enumerate(zip(starts, chords)):
        end = starts[k + 1] if k + 1 < len(starts) else N / SR
        w = smoothstep((t - st + PAD_CROSSFADE / 2) / PAD_CROSSFADE) * (1 - smoothstep((t - end + PAD_CROSSFADE / 2) / PAD_CROSSFADE))
        live = np.nonzero(w > 1e-4)[0]
        if not len(live):
            continue
        for v, semi in enumerate(ch):
            f = 220 * 2 ** (semi / 12) * 2 ** (rng.normal(0, PAD_DETUNE_CENTS) / 1200)
            trem = 1 + 0.9 * np.sin(2 * np.pi * (PAD_TREMOLO[0] + v * PAD_TREMOLO[1]) * t + rng.uniform(0, 6.3))
            g = gains[v % len(gains)]
            voice = np.sin(2 * np.pi * f * t + rng.uniform(0, 6.3)) * trem * g * w
            out += pan(voice, np.linspace(-0.7, 0.7, len(ch))[v])
    b, a = signal.butter(2, PAD_CUTOFF / (SR / 2))
    return signal.lfilter(b, a, out, axis=1) * level * 1.6


def bed(rng, mac):
    t = np.arange(N) / SR
    centre = BED_CENTRE + BED_SWAY * np.sin(2 * np.pi * BED_RATE * t)
    lvl = lerp(BED_LEVEL[0], BED_LEVEL[1], mac['wet'])
    l = sweep(rng.normal(0, 1, N), 'bp', centre, BED_Q)
    r = sweep(rng.normal(0, 1, N), 'bp', centre * 1.04, BED_Q)
    return np.stack([l, r]) * lvl * 0.9


def crackle(rng, mac):
    out = np.zeros((2, N + 4 * SR))
    band = signal.butter(2, [CRACKLE_BAND[0] / (SR / 2), CRACKLE_BAND[1] / (SR / 2)], 'band')
    far = signal.butter(2, CRACKLE_DISTANCE / (SR / 2))
    click = rng.normal(0, 1, int(0.004 * SR)) * np.exp(-np.arange(int(0.004 * SR)) / (0.0008 * SR))
    t = rng.uniform(2, 8)
    while t < N / SR:
        i = int(t * SR)
        dur = rng.uniform(*CRACKLE_SPELL)
        n = int(dur * SR)
        # clicks land at random, a few of them much louder (pops)
        imp = np.zeros(n)
        k = rng.poisson(rng.uniform(*CRACKLE_CLICKS) * dur)
        imp[rng.integers(0, n, k)] = rng.uniform(0.2, 1, k) ** 3 * rng.choice([-1, 1], k)
        x = np.convolve(imp, click)[:n] + rng.normal(0, CRACKLE_HISS * 0.05, n)
        x = signal.lfilter(*far, signal.lfilter(*band, x))
        # the signal drifts in and out, like a weak station
        tt = np.arange(n) / n
        fade = np.sin(np.pi * tt) ** 1.5 * (0.6 + 0.4 * np.sin(2 * np.pi * rng.uniform(0.5, 2) * tt * dur + rng.uniform(0, 6.3)))
        out[:, i:i + n] += pan(x * fade * CRACKLE_LEVEL * 4, rng.uniform(-0.7, 0.7))
        t += rng.exponential(lerp(CRACKLE_GAP[0], CRACKLE_GAP[1], mac['wet'][i])) + dur
    return out[:, :N]


def reverb(rng, x):
    n = int(REVERB_SECONDS * SR)
    tt = np.arange(n) / SR
    decay = np.exp(-tt * 6.9 / REVERB_SECONDS)
    irs = []
    for _ in range(2):
        ir = rng.normal(0, 1, n) * decay
        irs.append(signal.lfilter(*signal.butter(1, 4000 / (SR / 2)), ir))
    wet = np.stack([signal.oaconvolve(x[c], irs[c])[:N] for c in range(2)])
    return wet / (np.max(np.abs(wet)) + 1e-9) * np.max(np.abs(x))


def master(x):
    # gentle compressor: follow the level, pull loud parts down
    lvl = signal.lfilter([0.0005], [1, -0.9995], np.max(np.abs(x), axis=0))
    thresh = np.percentile(lvl, 70)
    gain = np.minimum(1, (thresh / (lvl + 1e-9)) ** 0.4)
    y = np.tanh(x * gain * 1.2)
    t = np.arange(N) / SR
    fade = np.minimum(1, t / FADE_IN) * np.minimum(1, (N / SR - t) / FADE_OUT)
    y *= fade
    return y / (np.max(np.abs(y)) + 1e-9) * 10 ** (MASTER_DB / 20)


# ---------------------------------------------------------------- render
def render(seed, seconds, path, mood=None, wet=None, pulse=None, progress=None):
    """Render to `path`. mood/wet/pulse (0..1) override the MACROS biases.
    `progress`, if given, is called with a short status string at each stage."""
    global N
    say = progress or (lambda msg: None)
    N = int(seconds * SR)
    rng = np.random.default_rng(seed)
    biases = {'mood': mood, 'wet': wet, 'pulse': pulse}
    macros = {k: dict(v, bias=v['bias'] if biases[k] is None else biases[k]) for k, v in MACROS.items()}
    mac = {k: macro(rng, N, **v) for k, v in macros.items()}
    layers = {}
    for name, fn in (('drone', drone), ('pad', pad), ('bed', bed), ('heart', heart), ('crackle', crackle)):
        say(f'rendering {name}…')
        layers[name] = fn(rng, mac)
    say('reverb and mastering…')
    dry = sum(layers.values())
    mix = dry + reverb(rng, layers['pad'] + layers['crackle'] * CRACKLE_REVERB + layers['bed'] * BED_REVERB) * REVERB_MIX
    y = master(mix)
    pcm = (y.T * 32767 + rng.uniform(-0.5, 0.5, (N, 2)) + rng.uniform(-0.5, 0.5, (N, 2)))   # TPDF dither
    wavfile.write(path, SR, np.clip(pcm, -32768, 32767).astype(np.int16))
    msg = f'wrote {path}: {seconds / 60:.1f} min, {SR} Hz stereo, seed {seed}'
    print(msg)
    return msg


if __name__ == '__main__':
    main()
