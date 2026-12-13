# smooth-jazz (Python version)

The original Python renderer, kept for reference. The main app is now the JavaScript version in the folder above.

A small desktop window for rendering the Blebbing soundscape (heartbeat, drone, pad,
noise bed, distant radio crackle) to a WAV file, without editing the script.

Started from `audio-blebbing/blebbing_sound.py`.

## Run it

    pip3 install -r requirements.txt     # numpy, scipy (once)
    python3 app.py

Or double-click `smooth-jazz.command` in Finder.

Tkinter comes from Homebrew's `python-tk`. If `python3` in your shell isn't
Homebrew's Python, the window may not open.

## In the window

- **Seed**: the same seed with the same settings always gives the same audio.
- **Minutes**: length of the piece.
- **Mood / Wet / Pulse**: the centre of each slow drift curve, 0 to 1.
- **Save to / File name**: defaults to `renders/blebbing_<seed>.wav` here.

Rendering runs in the background, and the status line shows which layer it's on.

## Command line still works

    python3 sound.py --seed 7 --minutes 10 --mood 0.8 --out flesh.wav

All the deeper settings (chords, levels, reverb, crackle) are in the SETTINGS block
at the top of `sound.py`.
