# RFC: Camera2StudioRecording Native iOS Companion App (SwiftUI + AVFoundation)

- **Status**: Draft / Roadmap (Tracked by Issue #27)
- **Target Scope**: Future standalone open-source repository (`Camera2StudioRecording-iOS`, NOT bundled as an Xcode project inside this Windows Electron repository)
- **Server Protocol Compatibility**: Camera2StudioRecording `v0.0.4+` HTTP/WS LAN API

---

## 1. Motivation & WebKit Boundaries

Camera2StudioRecording `v0.0.4` pushes iPhone Safari WebKit to its practical ceiling (`4K@30fps` / `1080p@60fps` 8-bit SDR streaming upload with `<50 MB` RAM) while supporting Apple Shortcuts + Native Camera for `4K@60fps 10-bit HDR` and `Apple ProRes`.

However, iOS WebKit imposes permanent platform limits that only a native Swift/AVFoundation app can lift:

| Capability | Safari Web Companion (`v0.0.4`) | Native iOS Companion (This RFC) |
|---|---|---|
| `4K@60fps 10-bit HDR (HLG / Dolby Vision)` direct capture | No (Native Camera + upload) | **Yes** (`AVCaptureSession` + `AVAssetWriter`) |
| `Apple ProRes 422 / 422 HQ / Log` direct capture | No | **Yes** (`AVVideoCodecType.proRes422*` on Pro iPhones) |
| Manual Exposure / ISO / Shutter / White Balance / Focus Lock | Limited | **Yes** (`AVCaptureDevice.setExposureModeCustom`, `setFocusModeLocked`) |
| Hardware Volume-Button Bluetooth Selfie Shutter Interception | Blocked by iOS Safari | **Yes** (`AVCaptureEventInteraction` iOS 17.2+) |
| Background Resumable Multi-GB Upload | Paused when Safari suspends | **Yes** (`URLSessionConfiguration.background` + `/api/v1/uploads/*`) |
| Uncompressed 48 kHz 24-bit LPCM Reference Audio | AAC-only via `MediaRecorder` | **Yes** (`kAudioFormatLinearPCM`) |

---

## 2. Architecture Overview

The native iOS Companion App will be maintained as a **separate Swift Package / Xcode project** communicating strictly with Camera2StudioRecording's versioned LAN API (`v0.0.4+`):

1. **Zero-Config Discovery (`NWBrowser`)**:
   - Discovers `_tonesync._tcp.local` via Bonjour/mDNS (`server/mdnsService.js`).
   - Falls back to scanning the desktop pairing QR code (`http://<ip>:<port>/?token=...`) or entering a scoped Device API Token (`Authorization: Bearer tsdev_...`, scopes `record:control` + `upload:write`).
2. **Real-Time Control Plane (WebSocket `/ws`)**:
   - Connects with persistent `clientId` (`UIDevice.current.identifierForVendor`) to prevent `429` reconnect rejections.
   - Participates in the unified Recording FSM (`sync_start` → `sync_preroll` → `recording` → `sync_stop` / `state_sync` / `daw_led`).
   - Reports `{ type: "client_status", mode: "native_app", camReady: true }` so the desktop Fail-Fast gate confirms camera readiness before starting DAW recording.
3. **Capture Pipeline (`AVFoundation`)**:
   - `AVCaptureMultiCamSession` / `AVCaptureSession` configured for `4K@60fps`, `10-bit HLG`, or `ProRes 422`, locked to `48 kHz` audio clock (`AVAudioSession.setPreferredSampleRate(48000)` with `.measurement` mode to bypass speech DSP).
   - Writes directly to app sandbox temporary storage (with optional mirror save to Photos library via `PHPhotoLibrary`).
   - Supports `AVCaptureEventInteraction` so standard Bluetooth volume-button shutters and Action Button can start/stop synchronized DAW + iPhone recording hands-free.
4. **Resumable Chunked Upload (`URLSession` Background Tasks)**:
   - Uploads completed `.mov` files via Camera2StudioRecording `v0.0.4` `/api/v1/uploads/init` → `PUT /chunk` → `POST /complete`, passing `sessionId` and `takeId` for Tier-1 exact Take binding.
   - Supports 5-second NG Discard & Restart (`mobile_request_discard_restart`) cleanly without touching DAW undo history.

---

## 3. Security & Distribution Model

- **Repository Isolation**: Keep this Windows Electron repository free of `.xcodeproj` / Swift artifacts so Windows CI (`npm ci`, `electron-builder`) stays fast and zero-bloat.
- **Credential Storage**: Store scoped Device API Tokens in iOS Keychain (`kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly`). Never broadcast credentials in mDNS TXT records.
- **Distribution Options**: Open-source SwiftUI source (AltStore / Xcode personal team sideloading) + optional TestFlight / App Store release in a future milestone.

---

## 4. Compatibility Contract with `v0.0.4` Desktop Server

No breaking desktop API changes are required to build this app; the `v0.0.4` server already exposes:
- `mDNS`: `_tonesync._tcp.local` (PTR / SRV / TXT / A)
- `GET /api/v1/status`
- `POST /api/v1/recording/start | stop | toggle` (with `Idempotency-Key`)
- `POST /api/v1/uploads/init`, `PUT /api/v1/uploads/:id/chunk`, `GET /api/v1/uploads/:id/status`, `POST /api/v1/uploads/:id/complete`, `DELETE /api/v1/uploads/:id`
- `POST /api/v1/upload-video` (raw binary stream with `X-ToneSync-Session` / `X-ToneSync-Take`)
- `WS /ws?token=...&clientId=...`
