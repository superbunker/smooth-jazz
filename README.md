# smooth-jazz

A drone machine on a tempo grid. It renders long, slowly changing pieces to WAV: a heartbeat, a low drone,
open chords, radio noise, a distant shortwave station, space weather and transmissions. Everything is tuned
to one key, and everything sits on one tempo. Slow things change on bar lines, and hits land on beats.

It grew from `audio-blebbing/blebbing_sound.py` (now in [`python/`](python/)) and borrows layers from
`ghost_shortwave` (the junkyard station, orbital hotel) and haunt.

## Use it

Double-click **`index.html`**. It opens in your browser and needs no install or internet connection.
Settings are remembered in that browser.

- **Play** streams an endless piece, made 4 bars at a time. Changes to drift, layers and space are heard from the
  next 4 bars not yet made (about 5 to 8 bars after you make them). Changing seed, BPM, key or scale starts it again.
- **Render** makes a fixed length (the first N bars of the same stream, faded out) to listen to and **Save WAV**.
  In the artifact version, saving gives the WAV inside a zip.

Files are named `sj-[seed]-[date]-[time].wav`, e.g. `sj-112358-20261215-1641.wav` (local time when the render finished).
Each WAV also carries a comment with everything about the piece, including the settings to make it again. To read it:

    tail -c 3000 sj-112358-20261215-1641.wav | strings

From the terminal (Node 18 or newer):

    node bin/render.mjs --seed 7 --seconds 360 --bpm 140 --key D --scale minor --out renders/
    node bin/render.mjs --layers heart=1,drone=1,am=1.5,broadcast=1,tape=0.6
    node bin/render.mjs --all          # every layer at level 1

## Parameters

| | |
|---|---|
| **seed** | everything follows from it. The same seed and settings always give the same piece. |
| **seconds** | length of a render (in the Render box), rounded to whole 4-bar steps, up to 12 minutes |
| **BPM** | the grid. Default 140. |
| **key, scale** | major or minor; "from the seed" lets the seed pick the key |
| **mood** | serene to ominous: the drone darkens and grits up, the pad recedes |
| **wet** | dry to wet: more crackle, radio, weather and transmissions |
| **pulse** | calm to driving: the heart can double its rate, and the sequencer plays more often |
| **reverb, width** | how much space, and how wide the stereo image is |

Mood, wet and pulse set the centre of three slow curves. They wander around that value and turn on bar lines every few dozen bars.

## Layers

Each layer has an on/off switch and a level (0.05 to 2). Each draws from its own random stream, so switching
one on or off leaves the rest of the piece unchanged.

| layer | what it is |
|---|---|
| heartbeat | lub on a beat, dub a 16th, 8th or dotted 8th later. It beats every bar (or every 2 beats or 2 bars), whichever is closest to a resting heart rate. |
| drone | root, root and fifth. The two roots are detuned to beat once every two bars, and the whole drone swells over 8 bars. |
| pad | five sine voices per chord; chords change every 16, 24 or 32 bars and cross-fade over the bar line |
| noise bed | band-passed noise with its centre sweeping, in whole bars |
| dream crackle | faint distant static. Each spell opens with a pop on a 16th. |
| AM noise | different from phrase to phrase and event to event: hiss whose band, fading and level change every 8 bars; mains hum on notes of the key (or none) every 16 bars; carriers (steady, drifting, keyed beacons, beating pairs, pulsing); dial sweeps gliding onto notes in several shapes; static on beats (cracks, bursts, 16th clusters, rumbles, zaps) |
| shortwave broadcast | the junkyard station from ghost_shortwave, retuned to the key: loops of 1, 2 or 4 bars, cut on bar lines and slowed by whole octaves so they stay on the grid |
| stretched station | a second or two of the station smeared out over 8 or 16 bars |
| space weather | whistlers falling onto a note, trills in 16ths or 32nds, heterodynes, crashes on beats, flares pulsing in 8ths |
| shimmer pad | orbital hotel's detuned space pad, breathing on the half bar |
| pulsar | a distant radio pulse: each pulse falls quickly onto a note of the chord, then rings or clicks. Each 8-bar phrase picks a period on the 16th grid (some cycle against the bar), a shape and a register; pulses twinkle, sometimes vanish for a bar or two, and rarely glitch into 16ths |
| transmissions | faint PA chimes, different every time (1 to 4 notes, five tones, sometimes muffled or reversed), sometimes followed by a PA voice; quindar beeps, modem and data-tape chirps. Every tone is a note of the key, and voices speak in 16ths. |
| tape | wow, saturation, hiss, dropouts and stutters on the 16th grid |

The station is made a clip at a time (about 16 bars), so the broadcast and stretched-station layers add the
most render time. Streaming with every layer on takes about a tenth of real time on a laptop; a 6-minute render takes about 40 seconds.

## Files

```
index.html        the app: open it in a browser (the engine is inlined into it)
engine.js         the sound engine: one file, no dependencies; an endless Stream (4 bars at a time) or render(); runs in a worker, in Node, or on a page
bin/render.mjs    command-line WAV renderer
test/test.mjs     checks determinism, layer independence, hits on the grid, pitches in the key, seamless chunks, live changes and speed (~1 min)
tools/inline.mjs  after editing engine.js, run: node tools/inline.mjs   (copies it into index.html)
python/           the original Python renderer and Tkinter window
```

Rendered WAVs and the `renders/` folder are ignored by git.
