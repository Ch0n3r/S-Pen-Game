"""Rebuild the four original S Pen Arcade loops. Requires Python 3 and FFmpeg/libmp3lame.

    python tools/generate_music.py

Set FFMPEG to the executable path if ffmpeg is not on PATH.

Each score and instrument below was made for the game; no samples or third-party
compositions are used. Delays and note tails are rendered onto a circular buffer
so that the start is already in the same acoustic space as the end.
"""

from array import array
from functools import lru_cache
import json
from math import cos, exp, pi, sin, tau
from os import environ
from pathlib import Path
from random import Random
import subprocess
import sys
from tempfile import TemporaryDirectory
import wave

RATE = 44_100
TARGET_LUFS = -22.0
MAX_DBTP = -4.0
FFMPEG = environ.get('FFMPEG', 'ffmpeg')
OUTPUT = Path(__file__).resolve().parents[1] / 'web' / 'public' / 'music'

# Length, attack, release, then (frequency ratio, amplitude, decay seconds).
# Ratios need not be integer: the struck wood, glass and ceramic are resonators.
VOICES = {
    'wood': (.85, .007, .11, ((1, .68, .24), (2.01, .25, .1), (3.98, .15, .05), (6.27, .05, .023))),
    'glass': (1.3, .016, .19, ((1, .6, .36), (2.004, .29, .21), (2.996, .09, .12), (4.17, .052, .09))),
    'bubble': (1.24, .075, .25, ((1, .8, .4), (2, .1, .19), (2.997, .04, .11))),
    'water': (2.8, .55, .8, ((.998, .42, 4), (1.002, .37, 5), (2, .1, 2.5), (3.004, .026, 2))),
    'haze': (5, 1.45, 1.85, ((.9984, .43, 12), (1.0015, .39, 12), (2.001, .12, 7), (2.998, .042, 5))),
    'sonar': (1.65, .036, .31, ((.999, .64, .43), (1.004, .29, .31), (2.005, .10, .21), (3.015, .041, .065))),
    'throb': (1.38, .083, .21, ((1, .63, .34), (2, .24, .2), (3, .10, .125))),
    'nylon': (1.18, .004, .15, ((1, .63, .36), (2, .22, .23), (3, .12, .13), (4, .08, .09),
                                 (5.01, -.063, .075), (7.03, -.027, .045))),
    'thumb': (1.15, .011, .16, ((1, .66, .29), (2, .25, .19), (3, .12, .12), (4.005, .053, .074))),
    'ceramic': (.42, .002, .08, ((1, .45, .081), (1.593, .24, .059), (2.17, .23, .041), (3.863, .15, .022))),
    'mandolin': (.64, .006, .09, ((1, .44, .19), (1.004, .26, .16), (2, .22, .12), (2.008, .11, .10),
                                   (3, .14, .085), (4.009, .09, .057), (6.016, .03, .035))),
    'reed': (.46, .035, .107, ((1, .58, 2.7), (1.004, .23, 1.9), (2, .16, 1.3), (3, .11, .86),
                               (4, .037, .4), (5, .053, .63))),
}


@lru_cache(maxsize=160)
def tone(voice, pitch, length=None):
    seconds, attack, release, partials = VOICES[voice]
    seconds = length if length is not None else seconds
    count = round(seconds * RATE)
    data = array('f', [0]) * count
    frequency = 440 * 2 ** ((pitch - 69) / 12)
    for ratio, amp, decay in partials:
        step = tau * frequency * ratio / RATE
        damping = exp(-1 / (decay * RATE))
        for j in range(count):
            data[j] += amp * sin(j * step)
            amp *= damping
    ramp_in = min(round(attack * RATE), count // 3)
    ramp_out = min(round(release * RATE), count // 2)
    for j in range(ramp_in):
        data[j] *= .5 - .5 * cos(pi * j / ramp_in)
    for j in range(ramp_out):
        data[count - j - 1] *= .5 - .5 * cos(pi * j / ramp_out)
    return data


def brush():
    rng = Random(28153)
    data = array('f')
    body = 0
    for j in range(round(.12 * RATE)):
        white = rng.uniform(-1, 1)
        body = .32 * white + .68 * body
        t = j / RATE
        data.append((white - body) * (1 - exp(-t / .011)) * exp(-t / .028))
    return data


class Loop:
    def __init__(self, bars, beats, unit):
        self.unit = unit
        self.beats = beats
        self.frames = round(bars * beats * unit * RATE)
        self.left = array('f', [0]) * self.frames
        self.right = array('f', [0]) * self.frames

    def place(self, seconds, data, gain, pan):
        start = round(seconds * RATE) % self.frames
        angle = (pan + 1) * pi / 4
        gl, gr = gain * cos(angle), gain * sin(angle)
        left, right = self.left, self.right
        for value in data:
            left[start] += value * gl
            right[start] += value * gr
            start += 1
            if start == self.frames:
                start = 0

    def note(self, bar, beat, voice, pitch, gain, pan=0, *, length=None, echoes=()):
        when = (bar * self.beats + beat) * self.unit
        data = tone(voice, pitch, length)
        self.place(when, data, gain, pan)
        for seconds, level, echo_pan in echoes:
            self.place(when + seconds, data, gain * level, echo_pan)

    def wav(self, path):
        peak = max(max(self.left), max(self.right), -min(self.left), -min(self.right))
        gain = min(1, .94 / peak) * 32767
        pcm = array('h', [0]) * (2 * self.frames)
        pcm[::2] = array('h', (round(value * gain) for value in self.left))
        pcm[1::2] = array('h', (round(value * gain) for value in self.right))
        if sys.byteorder != 'little':
            pcm.byteswap()
        with wave.open(str(path), 'wb') as wav:
            wav.setparams((2, 2, RATE, self.frames, 'NONE', 'not compressed'))
            wav.writeframes(pcm.tobytes())


def shoal():
    """D major with a Lydian bridge. Rounded lead, off-beat marimba and glass.

    A/B/A' (8 bars each), 96 BPM. Theme in the upper voice; A' changes the
    bass inversions and leaves room for the bridge's answering glass figures.
    """
    loop = Loop(24, 4, .625)
    d, a_c, bm, g = (50, 62, 66, 69, 73), (49, 61, 64, 69, 71), (47, 62, 66, 69, 73), (43, 59, 62, 66, 69)
    df, em, a = (42, 57, 61, 62, 66), (40, 59, 62, 66, 67), (45, 57, 62, 66, 67)
    fm, cm_e, d_a, e_b = (42, 57, 61, 64, 69), (40, 59, 61, 64, 68), (45, 61, 62, 66, 69), (47, 59, 62, 64, 68)
    chords = (d, a_c, bm, g, df, em, g, a,
              fm, cm_e, d_a, e_b, bm, g, em, a,
              d, a_c, bm, g, df, em, g, a)
    melody = (
        ((.5, 78), (1.25, 81), (2.5, 85), (3.25, 83)),
        ((0, 81), (1.5, 76), (2.25, 78), (3.5, 73)),
        ((.5, 74), (1.25, 78), (2.5, 81), (3.25, 78)),
        ((0, 79), (1.75, 78), (2.75, 74)),
        ((.5, 78), (1.25, 81), (2, 85), (3.25, 88)),
        ((0, 86), (1.5, 83), (2.25, 78)),
        ((.5, 79), (1.5, 81), (2.75, 86), (3.5, 85)),
        ((.25, 81), (1.5, 78), (2.5, 76)),
        ((0, 73), (1.5, 76), (2.5, 81)),
        ((.75, 80), (1.75, 76), (3, 73)),
        ((.25, 74), (1.25, 78), (2.75, 81), (3.5, 85)),
        ((0, 80), (1.75, 83), (3, 76)),
        ((0, 78), (1.5, 74), (2.5, 73), (3.5, 74)),
        ((.5, 71), (1.75, 74), (2.75, 79)),
        ((.75, 78), (1.5, 76), (2.5, 74)),
        ((0, 76), (2.5, 73), (3.5, 76)),
        ((.5, 78), (1.25, 81), (2.5, 85), (3.25, 86)),
        ((0, 85), (1.5, 81), (2.25, 76)),
        ((.5, 78), (1.25, 81), (2.5, 86), (3.25, 85)),
        ((0, 81), (1.5, 79), (2.75, 78)),
        ((.5, 81), (1.25, 85), (2, 88), (3.25, 90)),
        ((0, 86), (1.5, 83), (2.25, 79)),
        ((.5, 78), (1.5, 79), (2.75, 74)),
        ((.25, 76), (1.5, 73), (3.5, 76)),
    )
    room = ((.047, .15, -.55), (.091, .10, .54))
    trail = ((.087, .13, -.53), (.469, .18, .6), (.938, .08, -.66))
    for bar, (bass, *chord) in enumerate(chords):
        middle = 8 <= bar < 16
        loop.note(bar, 0, 'bubble', bass, .106)
        if bar % 4 != 3:
            loop.note(bar, 2.5 if middle else 2.75, 'bubble', bass + 12, .057)
        for j, pitch in enumerate(chord[1:]):
            loop.note(bar, j * .13, 'water', pitch, .030, (-.57, .32, .56)[j])
        if bar not in (8, 9, 16):
            for j, (beat, index) in enumerate(((.75, 0), (1.5, 2), (2.25, 1), (3.5, 3))):
                gain = (.054, .043, .061, .044)[j] * (.74 if middle else 1)
                loop.note(bar, beat, 'wood', chord[(index + bar % 2) % 4], gain, -.24, echoes=room)
        for j, (beat, pitch) in enumerate(melody[bar]):
            loop.note(bar, beat, 'glass' if middle else 'wood', pitch,
                      (.091, .066, .078, .061)[j], .20 if middle else .12, echoes=trail)
        if (bar % 4 in (1, 3)) and bar not in (7, 15, 23):
            loop.note(bar, 3.18, 'glass', chord[2] + 12, .035, -.45, echoes=trail)
    return loop


def echo():
    """C-sharp Dorian floating over asymmetrical pulse and wide sonar replies."""
    loop = Loop(16, 4, .9375)
    cs, a, e, fs = (37, 56, 59, 63, 64), (45, 56, 59, 61, 64), (40, 56, 59, 63, 66), (42, 57, 61, 63, 68)
    ds, bs, cs6 = (39, 54, 58, 61, 66), (35, 54, 58, 61, 63), (37, 56, 59, 63, 69)
    chords = (cs, cs, a, cs, e, fs, ds, cs, a, e, fs, fs, ds, bs, cs6, cs)
    pings = (
        ((.63, 73),), ((1.85, 80),), ((.38, 78), (2.55, 76)), ((2.3, 71),),
        ((1.15, 75),), ((.45, 73), (2.78, 81)), ((1.74, 78),), (),
        ((.62, 76), (3.08, 83)), ((.86, 87), (2.21, 85)), ((1.35, 81),), ((.48, 80), (2.29, 78)),
        ((.75, 75),), ((1.45, 78), (2.92, 71)), ((1.5, 73),), ((2.6, 68),),
    )
    for bar, (bass, *chord) in enumerate(chords):
        voicing = (-.68, .60, -.32, .43)
        for j, pitch in enumerate(chord):
            loop.note(bar, -.35 + j * .125, 'haze', pitch, (.045, .055, .042, .028)[j], voicing[j])
        loop.note(bar, 0, 'throb', bass, .127 if bar < 12 else .098)
        if bar != 7:
            loop.note(bar, 2.55 if bar % 4 != 3 else 3.02, 'throb', bass + (12 if bar % 4 == 2 else 0), .064)
        if 8 <= bar < 14:
            loop.note(bar, 1.08, 'bubble', chord[0] - 12, .042, -.33)
        for j, (beat, pitch) in enumerate(pings[bar]):
            side = -.45 if (j + bar) % 2 == 0 else .45
            repeats = ((.19, .19, -side), (.73, .40, -side), (1.46, .23, side),
                       (2.19, .12, -.73), (3.02, .07, .71))
            loop.note(bar, beat, 'sonar', pitch, .073 if j == 0 else .048, side, echoes=repeats)
    return loop


def inlay():
    """Three-beat fingerpicking, a separate upper tune and hand-tapped ceramic."""
    loop = Loop(24, 3, .75)
    em, c, g, d = (40, 55, 59, 64), (48, 55, 59, 64), (43, 55, 59, 62), (50, 57, 62, 66)
    am, b7, g_b, em_g = (45, 57, 60, 64), (47, 57, 63, 66), (47, 55, 62, 67), (43, 55, 59, 64)
    chords = (em, c, g, d, em_g, am, c, b7,
              em, g_b, c, d, g, d, am, b7,
              em, c, g_b, d, em_g, am, c, b7)
    melody = (
        ((.50, 71), (1.22, 76), (2.17, 78)), ((0, 76), (1.62, 74), (2.48, 71)),
        ((.18, 74), (1.52, 71), (2.3, 69)), ((.15, 66), (2.4, 69)),
        ((.40, 71), (1.18, 76), (2.10, 83)), ((0, 81), (1.63, 79), (2.46, 76)),
        ((.42, 79), (1.48, 76), (2.18, 74)), ((.11, 75), (1.56, 71), (2.53, 66)),
        ((0, 64),), ((.8, 67), (1.70, 71), (2.47, 74)),
        ((.12, 76), (1.30, 79), (2.17, 83)), ((.13, 81), (1.18, 78), (2.42, 74)),
        ((.12, 79), (1.32, 83), (2.13, 86)), ((.95, 81), (1.72, 78), (2.46, 76)),
        ((.15, 72), (1.57, 76), (2.45, 69)), ((.25, 75), (1.59, 71)),
        ((.5, 71), (1.22, 76), (2.17, 78)), ((0, 76), (1.63, 79), (2.45, 83)),
        ((.22, 81), (1.58, 79), (2.41, 74)), ((.16, 78), (1.55, 76), (2.50, 74)),
        ((.39, 71), (1.73, 76), (2.31, 78)), ((.08, 81), (1.60, 79), (2.36, 76)),
        ((.2, 76), (1.45, 74), (2.16, 72)), ((.34, 71), (1.5, 66), (2.30, 63)),
    )
    wall = ((.039, .12, -.44), (.076, .08, .31), (.131, .057, .56))
    for bar, (bass, *chord) in enumerate(chords):
        loop.note(bar, -.018 if bar % 2 else 0, 'thumb', bass, .12, -.12)
        if bar % 4 != 3:
            loop.note(bar, 1.99, 'thumb', chord[1] - 12, .060, -.10)
        picking = ((.53, 0), (.98, 1), (1.47, 2), (2.52, 1)) if bar % 2 == 0 else (
            (.58, 1), (1.04, 0), (1.49, 2), (2.59, 0))
        for j, (beat, string) in enumerate(picking):
            if bar != 8 or j == 2:
                loop.note(bar, beat, 'nylon', chord[string], (.060, .052, .057, .046)[j], -.26, echoes=wall)
        for j, (beat, pitch) in enumerate(melody[bar]):
            loop.note(bar, beat, 'nylon', pitch, (.152, .117, .097)[j], .17, echoes=wall)
        if bar in (2, 6, 10, 11, 12, 14, 18, 22):
            loop.note(bar, 2.87 if bar % 4 == 2 else 1.92, 'ceramic', 78 + (bar % 3) * 2,
                      .036, .45, echoes=((.057, .17, -.46),))
    return loop


def regatta():
    """A 6/8 D-Mixolydian jig: plucked courses, a small reed and soft percussion."""
    loop = Loop(32, 6, .25)
    d, g, c, a = (38, 54, 57, 62), (43, 55, 59, 62), (48, 55, 60, 64), (45, 57, 61, 64)
    bm, em, g_b, a_sus = (47, 54, 59, 62), (40, 55, 59, 64), (47, 55, 62, 67), (45, 57, 62, 64)
    chords = (d, d, c, g, d, bm, em, a_sus,
              g, g_b, c, g, em, c, d, d,
              bm, bm, g, d, em, g_b, a_sus, a,
              d, d, c, g, d, bm, g, a_sus)
    melody = (
        ((0, 74), (2, 78), (3, 81), (4, 78), (5, 76)),
        ((0, 74), (1, 76), (2, 78), (3, 81), (5, 83)),
        ((0, 84), (2, 83), (3, 79), (5, 76)),
        ((0, 74), (2, 71), (3, 67), (5, 69)),
        ((0, 74), (2, 78), (3, 81), (4, 83), (5, 81)),
        ((0, 78), (1, 74), (2, 71), (3, 74), (5, 78)),
        ((0, 79), (2, 76), (3, 71), (5, 74)),
        ((0, 76), (2, 73), (3, 69), (5, 74)),
        ((0, 79), (2, 81), (3, 83), (5, 86)),
        ((0, 83), (1, 81), (2, 79), (3, 74), (5, 71)),
        ((0, 72), (2, 76), (3, 79), (5, 84)),
        ((0, 83), (2, 79), (3, 74)),
        ((0, 76), (2, 78), (3, 79), (4, 83), (5, 79)),
        ((0, 76), (2, 79), (3, 84), (5, 83)),
        ((0, 81), (2, 78), (3, 74), (5, 76)),
        ((0, 78), (1, 76), (2, 74), (3, 69)),
        ((0, 71), (2, 74), (3, 78), (5, 81)),
        ((0, 83), (2, 81), (3, 78), (5, 74)),
        ((0, 79), (1, 81), (2, 79), (3, 74), (5, 71)),
        ((0, 69), (2, 74), (3, 78)),
        ((0, 76), (1, 79), (2, 81), (3, 83), (5, 79)),
        ((0, 86), (2, 83), (3, 79), (5, 74)),
        ((0, 81), (2, 76), (3, 74), (5, 71)),
        ((0, 73), (2, 76), (3, 69), (5, 73)),
        ((0, 74), (2, 78), (3, 81), (4, 78), (5, 76)),
        ((0, 74), (1, 76), (2, 78), (3, 81), (5, 86)),
        ((0, 84), (2, 83), (3, 79), (5, 76)),
        ((0, 74), (2, 79), (3, 83), (5, 81)),
        ((0, 78), (1, 81), (2, 83), (3, 86), (5, 81)),
        ((0, 78), (2, 74), (3, 71), (5, 78)),
        ((0, 79), (2, 83), (3, 81), (5, 79)),
        ((0, 76), (1, 78), (2, 76), (3, 69), (5, 73)),
    )
    deck = ((.042, .12, -.42), (.084, .071, .45))
    rng = Random(23917)
    soft_brush = brush()
    for bar, (bass, *chord) in enumerate(chords):
        quiet = 16 <= bar < 20
        loop.note(bar, 0, 'thumb', bass, .12)
        loop.note(bar, 3.01, 'thumb', chord[1] - 12, .076)
        for beat, gain in ((1.02, .072), (2.07, .034), (4.04, .062), (5.02, .039)):
            for string, pitch in enumerate(chord if beat in (1.02, 4.04) else chord[1:2]):
                loop.note(bar, beat + string * .047, 'mandolin', pitch, gain * (.76 if quiet else 1), -.35)
        for j, (beat, pitch) in enumerate(melody[bar]):
            voice = 'mandolin' if quiet or bar < 4 else 'reed'
            next_beat = melody[bar][j + 1][0] if j + 1 < len(melody[bar]) else 6
            length = {.25: .236, .5: .425, .75: .59}[min(3, next_beat - beat) * .25]
            gain = .128 if beat in (0, 3) else .098
            loop.note(bar, beat + rng.uniform(-.025, .021), voice, pitch, gain, .24,
                      length=length if voice == 'reed' else None, echoes=deck)
            if bar >= 24 and beat == 3:
                loop.note(bar, beat + .058, 'mandolin', pitch - 12, .049, -.18)
        if not quiet:
            for beat, gain, pan in ((2.02, .030, -.56), (3.11, .019, .37), (5.01, .044, -.49)):
                loop.place((bar * 6 + beat + rng.uniform(-.04, .04)) * loop.unit, soft_brush, gain, pan)
            if 8 <= bar < 16 or bar >= 24:
                loop.note(bar, 4.10, 'ceramic', 67, .033, .41, echoes=deck)
    return loop


TRACKS = (
    ('shoal', 'Sunlit Shoal', shoal),
    ('echo', 'Sonar Bloom', echo),
    ('inlay', 'Gold in the Cracks', inlay),
    ('regatta', 'Paper Sail Regatta', regatta),
)


def ffmpeg(*args):
    return subprocess.run([FFMPEG, '-hide_banner', '-nostdin', *map(str, args)],
                          check=True, capture_output=True)


def measure(path):
    result = ffmpeg('-i', path, '-af', 'loudnorm=I=-22:TP=-4:LRA=11:print_format=json',
                    '-f', 'null', '-')
    stderr = result.stderr.decode('utf-8', errors='replace')
    stat = json.loads(stderr[stderr.rindex('{'):stderr.rindex('}') + 1])
    return float(stat['input_i']), float(stat['input_tp'])


def render(directory, stem, title, score):
    wav, mp3 = directory / 'mix.wav', directory / f'{stem}.mp3'
    loop = score()
    frames = loop.frames
    loop.wav(wav)
    del loop
    tone.cache_clear()
    loudness, peak = measure(wav)
    # Gain only; time-varying normalization would change the loop boundary.
    gain = min(TARGET_LUFS - loudness, MAX_DBTP - peak)
    ffmpeg('-y', '-i', wav, '-af', f'volume={gain:.2f}dB', '-c:a', 'libmp3lame', '-q:a', 3,
           '-write_xing', 1, '-metadata', f'title={title}', '-metadata', 'album=S Pen Arcade',
           '-metadata', 'comment=Original procedural composition for S Pen Arcade; no external samples.', mp3)
    pcm = ffmpeg('-v', 'error', '-i', mp3, '-f', 's16le', '-c:a', 'pcm_s16le', '-').stdout
    if len(pcm) != 4 * frames:
        raise ValueError(f'{stem}: decoded MP3 has {len(pcm) // 4} stereo frames; expected {frames}')
    loudness, peak = measure(mp3)
    if abs(loudness - TARGET_LUFS) > 1.0 or peak > -3.5:
        raise ValueError(f'{stem}: unexpected encoded level ({loudness:.2f} LUFS, {peak:.2f} dBTP)')
    print(f'{mp3.name}: {title} | {frames / RATE:.3f} s | {loudness:.2f} LUFS | {peak:.2f} dBTP', flush=True)
    return mp3


def main():
    with TemporaryDirectory(prefix='.render-', dir=OUTPUT) as temp:
        rendered = [render(Path(temp), *track) for track in TRACKS]
        for path in rendered:
            path.replace(OUTPUT / path.name)


if __name__ == '__main__':
    try:
        main()
    except subprocess.CalledProcessError as exc:
        sys.exit(exc.stderr.decode('utf-8', errors='replace'))
