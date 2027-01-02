# Changelog

All notable changes to **Camera2StudioRecording** (formerly ToneSync Studio) will be documented in this file.

## [0.0.5] - 2027-01-02

### Changed
- **桌面 UI 极简化，移除右侧「音频处理」面板（`#1`）**：
  - 移除右侧检查器中的「音频处理」标签页及整套内置效果链控件，工作流精简为「采集与联动」「导出与回填」双标签，默认无损直通播放（`enabled: false`），音频精修直接交由 Studio Pro 8 / Studio One Pro 等 DAW 完成。
  - 将低频高级项折叠至「高级 DAW 控制与热目录设置」「高级导出选项」折叠卡片，首屏聚焦 DAW 工程目录、视频上传目录、HTTPS 扫码与最近捕获录音。
- **删除「原生 4K 相机（免证书）」分支，仅保留 HTTPS 网页同录（`#2`）**：
  - 桌面端移除 HTTP/HTTPS 模式切换器，二维码与链接默认且固定展示 HTTPS 网页同录（保留本机 Root CA 信任引导卡片）。
  - 移动端 `server/mobilePage.js` 移除原生相机标签页与 `<input type="file" capture>` 分支，仅保留 HTTPS 网页同录（4K30/1080p60、多镜头/变焦、Tally、蓝牙脚踏板、5s NG 重录、流式上传与断点续传）；纯 HTTP 访问自动展示极简 HTTPS 跳转页并保留 `GET /api/ca.cer` 证书下载。
  - 修复摄像轨中途失效时 Tally/HID 停录可能被 `initWebCam()` 阻塞的边界问题。

### Added
- **自定义视频上传目录（`videoUploadDir`，`#3`）**：
  - 桌面端「采集与联动」面板新增视频上传目录选择器（选择目录 / 打开目录），默认 `<baseDir>/uploads`，支持实时持久化与动态切换。
  - `server/lanServer.js` 与 `server/uploadEngine.js` 新增 `setUploadsDir()` 动态生效于全部上传接口，并实现 Windows 跨盘 `EXDEV` 安全移动（目标盘临时文件拷贝 + 同卷原子重命名 + 清理源文件）。
  - `server/security.js` 与 `electron/main.js` 强化目录白名单（拒绝空值/空字符/UNC/符号链接逃逸），同时兼容已切走的历史上传目录与默认目录回放/定位。
- **回归测试**：新增 `tests/regression-v005.mjs` 全面覆盖 `#1`–`#3` 与跨盘 `EXDEV`、安全白名单和 HTTPS-only 移动端校验。

## [0.0.4] - 2026-12-31

### Added (P0 — Core Capture, DAW MIDI & Upload Engine)
- **Studio Pro 8 / Studio One 双向 MIDI (MCU) 控制与 Win32 降级加固 (`#16`)**：
  - 新增零 `node-gyp` 依赖的 `server/dawMidi.js`（Windows `winmm.dll` C# P/Invoke + MCU `0x5F/0x5D/0x5E` 编解码与 Record/Play/Stop LED 实时回传），`DawTransportController` 支持 `auto | mcu_midi | win32_hotkey`，800ms LED 未亮自动提示检查 Record Arm。
  - `server/studioOne.js` 扩展支持 `Fender Studio Pro` 进程名、新增 `OpenProcessToken(TokenElevation)` UIPI 提权比对与同 PID 浮窗焦点放宽，拆分 `hotkeyPsWorker` 与 `backgroundPsWorker` 消除队头阻塞，启动异步预热。
- **统一录制状态机 (FSM)、联合 Pre-roll、电脑端后置宽带打板音与 WS `429` 韧性 (`#17`)**：
  - 引入 `idle | countdown | preroll | recording | stopping` 统一状态机、标准 1000ms 拍倒计时全链路取消、DAW/WebCam/外置相机联合 Pre-roll、T0+250ms 电脑端优先宽带对数扫频打板音、`camReady` Fail-Fast 与失败自动回滚。
  - 手机端持久化 `clientId`，服务端升级前按 `clientId` 主动顶替旧连接（默认并发上限提升至 `8`、心跳缩至 `12s`），彻底根治频繁重连触发 `429`；保护离线独立录制不被 `state_sync(idle)` 误停。
- **Safari 网页直录 4K30 / 1080p60、多镜头/变焦、Wake Lock 与断流抢救 (`#18`)**：
  - 支持 `4K@30fps (30 Mbps)`、`1080p@60fps (20 Mbps)`、`1080p@30fps (14 Mbps)` 预设、默认 `avc1.640033` H.264 High + 可选 HEVC `hvc1`、多镜头枚举、变焦滑块、竖屏自适应、实时 `getSettings()` 回显、Screen Wake Lock、切后台/轨中断 `salvage` 抢救与本地下载兜底。
- **统一媒体上传引擎 `/api/v1/uploads/*` + Shortcuts 原始流 + 本地视频热目录 (`#19`)**：
  - 新增 `server/uploadEngine.js` 支持 8 MiB 分片断点续传（32 GiB 上限、`fs.statfs` 512 MiB 磁盘预检、24h 过期 GC）、WebCam 边录边传（`<50 MB` RAM + 5s 服务端自动 Commit + `-c copy -movflags +faststart` 无损封装）、Shortcuts `POST /api/v1/upload-video` 原始二进制流魔数嗅探；解除 HTTP/HTTPS `requestTimeout = 0`。
  - 手机端新增「保 4K HDR 不转码」相册选项提示与「文件」App 原样入口；桌面端新增 `DirectoryVideoWatcher` 视频热目录监听。

### Added (P1 — HDR/ProRes, Automation Security, Multi-Take Pairing & Drift Compensation)
- **HEVC `hvc1` / 10-bit HDR / ProRes 无损直通与自动 SDR 代理预览 (`#20`)**：
  - 增强 `probeMedia` 返回 `hdrFormat` / `pixFmt` / `rotation` / `displayWidth` / `avStartSkewMs` / `isVfrSuspected` / `capturedAtMs`；ProRes/HDR/高规 HEVC 后台自动生成 8-bit SDR 短 GOP 代理预览（4 GiB LRU），`<video error>` 自动回退代理。
  - HEVC 无损直拷贝强制 `-tag:v hvc1 -map_metadata 0`；ProRes 无损直通自动输出 `.mov` + 24-bit `pcm_s24le`；重编码支持 `preserve_hdr` / `tonemap_sdr` 与 GPU 硬编自动回退软编。
- **Apple 快捷指令 HTTP 控制 API、哈希化分级设备 Token 与局域网安全加固 (`#21`)**：
  - 新增 `server/deviceTokens.js`（`data/lan-tokens.json 0o600`，仅存 SHA-256 哈希与前缀，严限 `record:control` / `upload:write` scope）；新增 `GET /api/v1/status` 与非阻塞 `POST /api/v1/recording/start|stop|toggle`（支持 `Idempotency-Key`）。
  - 强化 `_validateHostHeader` 防 Host 反射与 SAN 污染（上限 24 IP），所有写/控制接口强制 Header Token（禁 Cookie/Query），桌面端开放一键轮换配对码与快捷指令配方卡片。
- **多 Take 生命周期、对称自动对轨与三级视频自动配对 (`#22`)**：
  - 持久化 `RecordingSession`，连录自动新建 Take 防覆写已锁定素材，同会话多轨保留 `candidateRawAudioPaths` 供切换，自动跳过 NG 作废会话 WAV；抽离对称 `_maybeTriggerAutoAlign` + 单 Take 防重入 + 并发=1 串行队列。
  - 实现三级视频自动配对（Tier 1 `sessionId/takeId` → Tier 2 `capturedAtMs` ±60s 与时长 → Tier 3 500 Hz 声学起音包络 `scoreEnvelopeMatch`），支持手机端相册多选与桌面端批量拖放 `importMediaBatch`。
- **容器 `start_time` 偏置补偿、多窗口晶振漂移 (`driftPpm`) 与 VFR→CFR (`#23`)**：
  - `runAutoAlign` 自动补偿 `avStartSkewMs`；`server/aligner.js` 新增 `estimateClockDrift()` 多窗口活跃区加权最小二乘漂移估计（四重门限 `zScore>=7.5, peakRatio>=1.35, R²>=0.85, |driftPpm|<=500, |totalDriftMs|>=5ms`），联动 FFmpeg `asetrate`/`aresample` 与 Web Audio `SyncAudioEngine.setDriftPpm()`。
  - 支持 VFR 告警与 `-fps_mode cfr -r <stdFps>` 恒定帧率导出、粗/精两段 `trim_encode` seek。

### Added (P2 — Hands-Free Tally, mDNS/Root CA, Container Integrity & External Camera PoC)
- **免手录制、全屏 Tally 监看与安全 5 秒 NG 重录 (`#24`)**：
  - 桌面端 `globalShortcut` 注册 `Ctrl+Alt+R` / `Ctrl+Alt+Shift+R` / `Ctrl+Alt+N`（含冲突提示与退出注销）；手机端新增蓝牙 HID 脚踏板监听（含 iOS 音量键边界声明）、全屏 Tally 视图、隔离 `AnalyserNode` 拾音电平/CLIP 表与安全 5 秒 NG 作废重录（绝不向 DAW 盲发 `Ctrl+Z`）。
- **虚拟网卡过滤、mDNS `.local` 服务发现与两级本地 Root CA (`#25`)**：
  - 扩展过滤 Clash/WireGuard/ZeroTier/TUN/`198.18.0.0/15` 等代理虚卡；新增纯 JS `server/mdnsService.js`（零 Token 泄露）与纯 Node `crypto` 两级 PKI `server/localPki.js`（`ca-key.pem 0o600` + `GET /api/ca.cer` + 一键重置 CA），并新增端口退避提示。
- **WAV/RF64/AIFF/FLAC 容器头完整性校验与工程目录监听强化 (`#26`)**：
  - 按 8 字节 chunk header 跳读（上限 2 MiB）修复 >4KB `bext`/`iXML`/`PAD` 截断，严格校验 RF64/BW64 `ds64`、AIFF `FORM` 与 FLAC `fLaC`；录音期文件锁指数退避、受控深度 2 扫描与 DAW 窗口标题工程一致性弱提示。
- **Blackmagic Camera 适配器 PoC 骨架与原生 iOS Companion App RFC (`#27`)**：
  - 新增 `server/externalCamera.js`（`BlackmagicCameraAdapter` / `WebhookCameraAdapter` / `ExternalCameraManager`）接入 FSM；沉淀 `docs/IOS_COMPANION_RFC.md` 远期原生伴侣端架构方案。
- **全面自动化回归测试**：新增跨平台 12 组验收套件 `tests/regression-v004.mjs`，同步接入 `npm run test:all` 与 GitHub Actions CI。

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
