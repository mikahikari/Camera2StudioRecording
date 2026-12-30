# Changelog

All notable changes to **ToneSync Studio** will be documented in this file.

## [1.0.0] - 2026-12-30

### Added
- Windows Electron desktop workstation tailored for `Electric Guitar -> Amp -> Power Attenuator -> Audio Interface -> Studio One Pro` paired with iPhone video recording.
- Two-stage DSP alignment engine (`server/aligner.js`): 500 Hz onset-envelope coarse matching + multi-candidate 4 kHz fine envelope & 16 kHz GCC-PHAT sub-millisecond refinement.
- Sample-accurate FFmpeg export pipeline (`server/ffmpeg.js`) supporting lossless `-c:v copy` MP4 export, frame-accurate trim encode, and `00:00.000` native-aligned stems bundles (`aligned_video.mp4` + 48 kHz 24-bit `aligned_guitar.wav`) for zero-realign Studio One Pro round-tripping.
- Procedural stereo convolution reverb IR generator (`server/reverbIr.js`: Studio Plate, Warm Room, Spring Vibe, Concert Hall + custom `.wav` IR) shared between Web Audio real-time preview and FFmpeg `afir` offline rendering.
- Studio One Pro process detector, configurable Win32 hotkey transport trigger, and stability-debounced `Media/` & round-trip directory watcher (`server/studioOne.js`).
- Zero-install iPhone LAN companion server (`server/lanServer.js` & `server/mobilePage.js`) with HTTP native-4K camera upload, self-signed HTTPS live web-camera sync mode, QR code pairing, and WebSocket bidirectional recording triggers.
- Automated 6-part end-to-end verification suite (`tests/verify.mjs`).
