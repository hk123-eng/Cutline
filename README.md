# Cutline

[![CI](https://github.com/hk123-eng/Cutline/actions/workflows/ci.yml/badge.svg)](https://github.com/hk123-eng/Cutline/actions/workflows/ci.yml)

I wanted a video editor that doesn't want my email address. So this one runs entirely on your own computer: no account,
no watermark, no uploads.

It's a small Node.js server, FFmpeg and plain JavaScript in the browser. There is nothing to `npm install`.

![The Cutline editor with a title over a video, text presets on the left and a timeline with video and audio below](docs/screenshots/editor.png)

![Filter previews next to a selected clip](docs/screenshots/filters.png)

## Start it

You need [Node.js](https://nodejs.org) 18 or newer and [FFmpeg](https://ffmpeg.org) on your PATH. Best in Chrome or Edge.

```bash
git clone https://github.com/hk123-eng/Cutline.git
cd Cutline
npm start
```

The editor opens at http://127.0.0.1:5178. On Windows you can also double-click `start.bat`, or run
`make-shortcuts.ps1` once to get a Start menu shortcut. Keep the terminal window open while you edit.

I built and use it on Windows. The tests also run on Linux, but I haven't tried editing there or on a Mac.

## Features

- Projects screen: create (16:9, 9:16, 1:1, 4:5, 4:3, 21:9), open, rename, delete, save/open `.json` project files, autosave
- Media library: import video, audio and photos (drag-and-drop or Import); unusual formats (MKV, HEVC, AVI, WMA…) are converted automatically
- Timeline: main track + overlay layers + audio tracks, drag to move (also between tracks), trim edges, split (S),
  delete / ripple delete, duplicate, copy/paste, snapping, zoom, filmstrip thumbnails and audio waveforms, undo/redo
- Preview: play/pause, frame stepping, full screen, move / scale / rotate clips directly on the preview with centre guides
- Clip properties: position, scale, rotation, opacity, flip, crop, speed 0.25×–4×, volume 0–200 %, mute, audio fades,
  separate audio from video, blurred or coloured background for empty space
- Text: 10 presets, any font, weight, italic, size, colour, alignment, line height, letter spacing, outline, shadow/glow,
  background box, in/out animations (fade, slide, pop, zoom, typewriter)
- Fonts: upload .ttf / .otf / .woff / .woff2 files or a whole family as .zip; weights and variable fonts are detected
- Auto-captions: offline speech-to-text with the whisper.cpp filter built into FFmpeg, with optional translation to
  English, 4 caption styles and .srt download. Needs a speech model, see [below](#auto-captions-optional)
- Filters (12 presets) and adjustments (brightness, contrast, saturation, temperature)
- Transitions: fade to black, dissolve, slide, wipe, zoom, circle reveal
- Export: MP4 (H.264 + AAC) at 720p / 1080p / 1440p / 4K, 24–60 fps, three quality levels, or audio-only MP3.
  Files are saved to the `Exports` folder inside the Cutline folder by default.

Press **?** in the editor for keyboard shortcuts.

## Auto-captions (optional)

1. Use FFmpeg 8 or newer, built with whisper support (`ffmpeg -filters` should list `whisper`).
2. Put a `ggml-*.bin` model from [whisper.cpp's model page](https://huggingface.co/ggerganov/whisper.cpp) in a folder
   called `models`. `ggml-small-q5_1.bin` is a good start. Bigger models are slower but more accurate.
3. Optional: add a [Silero voice detection model](https://huggingface.co/ggml-org/whisper-vad) to the same folder.

If captions fail with "failed to load model", the download was probably cut off. Compare its size with the model page.

## How it works

- `server.js` imports media, stores projects and runs FFmpeg. It only listens on 127.0.0.1 and refuses requests from
  other websites.
- `public/js` is the editor. `engine.js` draws every frame on a canvas, so the preview and the export share the same
  drawing code.
- On export, the browser sends raw frames to FFmpeg, which encodes them and mixes the audio.

Your media, projects and fonts live in `data`, and finished videos in `Exports`. Git ignores both.

## Limits

- Export is slower than real time, because every frame is drawn in the browser. Long 1080p videos take a while.
- No keyframes, green screen or voice recording yet.

## Tests

```bash
npm test
```

They cover projects, importing, video and audio export, and the access rules, on a temporary copy of the app. The editor
screens are not covered by automatic tests yet.
