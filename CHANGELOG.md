# Changelog

All notable changes to **Camera2StudioRecording** (formerly ToneSync Studio) will be documented in this file.

## [Unreleased]

### Changed
- **项目与产物名称统一更名为 `Camera2StudioRecording`**：同步更新 Git 仓库名称、npm 包名（`camera2studiorecording`）、Electron 应用名与 `appId`（`com.camera2studiorecording.app`）、Windows 安装包与便携版文件名（`Camera2StudioRecording-Setup-*.exe` / `Camera2StudioRecording-*-portable.exe`）、桌面窗口与 iPhone 扫码页标题、局域网证书 CN、启动脚本及全套项目文档。

## [0.0.3] - 2026-12-30

### Added & Improved
- **全面兼容 Studio Pro（含 Studio Pro 8）与 Studio One Pro**：
  - `server/studioOne.js` 将 Windows 进程检测与 Win32 快捷键联动匹配升级为 `^Studio (?:Pro|One)(?:[\s._-]|$)`，直接识别新版 `Studio Pro.exe`（如 `D:\Studio Pro 8\Studio Pro.exe`）及经典 `Studio One.exe`，同时精准排除 `PlugInScanner` 与无关进程。
  - 优先锁定带窗口标题的 DAW 主窗口（避免误切后台无标题辅助窗口），并在状态接口返回实际识别的 `dawName`（`Studio Pro` 或 `Studio One`）。
  - 桌面端顶栏状态灯、提示文案与 iPhone 扫码遥控页同步更新，连接 Studio Pro 8 时动态显示 `Studio Pro 就绪`。
- **补全双 DAW 兼容性自动化回归测试**：在 `tests/regression-solver-4.mjs` 与 `tests/regression-solver-5.mjs` 新增 Studio Pro 8 / Studio One Pro 进程匹配、误匹配防护与前端顶栏动态显示断言。

## [0.0.2] - 2026-12-30

### Added
- **Windows 独立 `.exe` 安装包与免安装便携版（零 CMD 黑框）**：集成 `electron-builder`，支持构建 NSIS 标准安装程序（`ToneSync-Studio-Setup-0.0.2.exe`，支持自定义安装目录、桌面与开始菜单快捷方式）及单文件免安装便携版（`ToneSync-Studio-0.0.2-portable.exe`），双击直启桌面窗口，不再弹出 CMD 黑框，也无需本机预装 Node.js。
- **自定义应用图标自动生成管线**：新增 `scripts/generate-icon.mjs` 生成双音轨波纹图标（`build/icon.png` 与多分辨率 `build/icon.ico`），同步应用于窗口、任务栏、桌面快捷方式及安装程序。
- **单实例防多开保护**：打包版启用 Electron `requestSingleInstanceLock()`，重复双击应用时自动聚焦已有主窗口，防止重复实例争抢局域网端口。
- **GitHub Actions 自动化 Windows `.exe` 发布流水线**：新增 `.github/workflows/release-exe.yml`，在发布标签或手动触发时自动运行全量测试、打包 Windows `.exe` 并上传至 GitHub Release。

### Changed & Fixed
- **ASAR 解包与用户数据目录适配**：
  - `server/ffmpeg.js` 新增 `resolveUnpackedAsarPath()`，将 `ffmpeg-static` 与 `ffprobe-static` 解包至 `app.asar.unpacked`，确保打包后可正常执行内嵌 FFmpeg/FFprobe 并剔除非 Win64 冗余二进制以缩减包体。
  - `electron/main.js` 新增 `resolveRuntimeBaseDir()`，打包运行时将 `data/`、`uploads/`、`exports/`、`sessions.json` 与 `lan-cert.pem` 自动持久化至可写目录 `%APPDATA%\ToneSync Studio\`，避免只读安装目录写入失败。
- **版本与文档更新**：将项目版本号升级至 `0.0.2`，同步更新 `README.md` 中的安装包名称与构建指南。

## [0.0.1] - 2026-12-30

### Added
- Windows Electron 45 desktop workstation tailored for `Electric Guitar -> Amp -> Power Attenuator -> Audio Interface -> Studio One Pro` paired with iPhone video recording.
- Two-stage DSP alignment engine (`server/aligner.js`): 500 Hz onset-envelope coarse matching with robust 96th-percentile active-frame normalization (immune to accidental screen taps / stand bumps during quiet headphone sessions) + multi-candidate 4 kHz fine envelope & 16 kHz GCC-PHAT sub-millisecond refinement.
- Sample-accurate FFmpeg export pipeline (`server/ffmpeg.js`) supporting lossless `-c:v copy` MP4 export, frame-accurate trim encode, automatic H.264 transcoding fallback for VP8/ProRes, and `00:00.000` native-aligned stems bundles (`aligned_video.mp4` + 48 kHz 24-bit `aligned_guitar.wav`) for zero-realign Studio One Pro round-tripping.
- Procedural stereo convolution reverb IR generator (`server/reverbIr.js`: Studio Plate, Warm Room, Spring Vibe, Concert Hall + custom `.wav` IR) shared with 0.0000 dB parity between Web Audio `ConvolverNode` real-time preview and FFmpeg `afir=dry=1:wet=1:gtype=none` offline rendering, with atomic writes and bounded LRU cache.
- Studio One Pro persistent UTF-8 PowerShell Win32 transport controller (`SendInput` + foreground focus verification) and stability-debounced `Media/` & round-trip directory watcher (`server/studioOne.js`).
- Zero-install iPhone LAN companion server (`server/lanServer.js` & `server/mobilePage.js`) with high-entropy pairing tokens, `HttpOnly; SameSite=Strict` cookies, per-request CSP nonces, HTTP native-4K camera upload with failure retry cache, 365-day auto-renewing HTTPS live web-camera mode, and WebSocket heartbeat & `state_sync`.
- Comprehensive security layer (`server/security.js`): Electron `sandbox: true`, navigation/popup/permission lockdown, frame-validated IPC, local media allowlist, UNC/mixed-slash device-path defense, and standalone CSRF protection.
- Automated 6-suite verification & regression test suite (`npm run test:all`) + Windows GitHub Actions CI.

### Hardened (Pre-Release V0.0.1 Audit & Feasibility Pass)
- Resolved all 15 audit issues (`#1`–`#15`) plus 6 Round-1 independent audit findings across security, DSP, FFmpeg `loudnorm` resampling, Studio One round-trip state integrity, Electron 45 `webUtils.getPathForFile` drag-and-drop, and Canvas zoomed-drag stability.
- Updated `start.bat` to auto-detect Node.js/npm, auto-install missing dependencies on first launch, and pause with readable diagnostics on error.
- Aligned package version metadata to `0.0.1` and documented the `Node.js >= 22.12.0` runtime requirement for Electron 45.
