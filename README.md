# Camera2StudioRecording

Windows 桌面电吉他**音画同录、毫秒级自动对轨与独立音频精修工作站**，专为 **「电吉他 → 放大器 → 功率衰减器 → 声卡 → Studio Pro 8 / Studio One Pro」+「iPhone 拍摄」** 链路打造。

## 核心工作流（v0.0.4）

1. **双端联动采集（无需在 iPhone 安装 App，支持 Shortcuts 与免手操作）**
   - 桌面端自动过滤 Clash/WireGuard/ZeroTier 等虚拟代理网卡、通过 mDNS 广播 `<主机名>.local` 与 `_tonesync._tcp.local`，并提供可选**两级本机 Root CA** 永久消除 Safari HTTPS 警告。
   - **原生 4K 相机模式（HTTP 免证书 / Apple 快捷指令）**：拍摄满血 **4K/60fps 10-bit HDR / ProRes**，通过 `/api/v1/uploads/*` **分片断点续传**（支持 32 GiB、多选批量上传与「文件」App 零转码入口）、Shortcuts 原始流或本地视频热目录回传，自动执行三级 Take 配对与串行毫秒对轨。
   - **网页相机模式（HTTPS 一键同启同停）**：支持 **4K@30fps / 1080p@60fps**（8-bit SDR，WebKit 能力上限）、多镜头/变焦、Screen Wake Lock、实时流式边录边传（`<50 MB` 内存）、切后台/断流抢救、全屏 Tally 监看、蓝牙 HID 脚踏板快捷键与 5 秒安全 NG 作废重录。
   - **Studio Pro 8 / Studio One Pro 双向控制**：优先支持零原生依赖的 **WinMM MCU MIDI** 双向控制（确定性停止 + Record LED 实时回传），无 MIDI 时自动降级至加固版 Win32 快捷键（含 UIPI 提权检测与 `Fender Studio Pro` 识别）；`Media/` 二级目录监听支持 Broadcast WAV/RF64/AIFF/FLAC 完整块头校验。

2. **电吉他专用两阶段毫秒级自动对轨 + 晶振漂移补偿**
   - **阶段 1（宽范围瞬态包络互相关，500 Hz）**：抗放大器过载失真、功率衰减低音量与房间混响，快速定位全局偏移并保留 Top-4 候选峰；兼用于三级视频自动配对。
   - **阶段 2（多候选亚毫秒精修，4 kHz 包络 + 16 kHz GCC-PHAT）**：自动补偿容器 `start_time`/`elst` 音画偏置（`avStartSkewMs`），对长录素材（`>= 45s` 重叠）启用多窗口晶振漂移估计（`driftPpm`）并联动实时试听与离线导出。

3. **HDR / ProRes 代理预览与无损成片导出（两种精修路径任选）**
   - **自动 SDR 代理预览**：导入 ProRes / 10-bit HDR / 高规格 HEVC 时后台自动生成 8-bit SDR 短 GOP 预览代理（4 GiB LRU），流畅拖动审片且导出始终使用 4K 原片。
   - **无损直通与色彩策略**：HEVC 直通自动补齐 `-tag:v hvc1 -map_metadata 0`；ProRes 直通自动输出 `.mov` + 24-bit `pcm_s24le`；重编码支持 `preserve_hdr` / `tonemap_sdr`、VFR→CFR 恒定帧率与 GPU 硬编自动回退软编。
   - **往返 Studio Pro / Studio One 精修或内置卷积混响**：支持 00:00.000 同起点分轨包往返零二次对轨，以及内置 Studio Plate / Warm Room / Spring Vibe / Concert Hall 与自定义 `.wav` IR。

## 项目结构

```text
Camera2StudioRecording/
├── electron/
│   ├── main.js            # Electron 主进程、trusted IPC、globalShortcut 与本地 Range 媒体流
│   └── preload.js         # 安全 contextBridge 预加载脚本
├── server/
│   ├── aligner.js         # 纯 JS FFT 两阶段对轨、500Hz 配对评分与多窗口晶振漂移估计
│   ├── appCore.js         # 业务编排核心（统一录制 FSM、三级配对、串行对轨、代理与导出）
│   ├── dawMidi.js         # 零 node-gyp 的 Windows WinMM MCU 双向 MIDI 控制器
│   ├── deviceTokens.js    # SHA-256 哈希化分级设备 API Token 管理（Apple 快捷指令）
│   ├── externalCamera.js  # 可插拔外置相机控制器（Blackmagic REST / Webhook PoC）
│   ├── ffmpeg.js          # FFmpeg/FFprobe 封装、流式封装、SDR 代理、HDR/CFR/漂移导出
│   ├── lanServer.js       # 局域网 HTTP/HTTPS、Host/Auth 边界、/api/v1/* 与 WS 韧性管理
│   ├── localPki.js        # 零依赖两级本地 Root CA 与 365 天叶子 X.509 签发器
│   ├── mdnsService.js     # 零依赖纯 JS RFC 6762/6763 mDNS `.local` 广播响应器
│   ├── mobilePage.js      # iPhone Safari 零安装遥控、网页直录、Tally 与流式上传伴侣页
│   ├── projectStore.js    # Take / RecordingSession 持久化存储（Windows 退避原子写）
│   ├── reverbIr.js        # 立体声卷积混响脉冲响应 (IR) WAV 生成器与原子 LRU 缓存
│   ├── security.js        # 统一安全边界模块（路径/UNC 校验、媒体白名单、令牌与 CSRF 防护）
│   ├── standalone.js      # 可选浏览器独立运行/预览服务
│   ├── studioOne.js       # Windows DAW 进程检测、双 Worker Win32 控制、音视频目录监听与头校验
│   └── uploadEngine.js    # 分片断点续传、流式 5s 自动 Commit 与 Shortcuts 原始流上传引擎
├── renderer/
│   ├── index.html         # 桌面工作站主界面（严格 CSP，零内联脚本）
│   ├── styles.css         # 深色录音棚视觉样式
│   ├── app.js             # 前端状态同步、交互、代理回退与桌面打板音
│   ├── audioEngine.js     # Web Audio 实时同步回放（含 driftPpm 补偿）与卷积混响监听引擎
│   └── waveformCanvas.js  # HiDPI 双轨波形与偏移可视化画布
├── docs/
│   └── IOS_COMPANION_RFC.md  # 远期独立开源原生 iOS 伴侣端（SwiftUI + AVFoundation）RFC
├── tests/
│   ├── verify.mjs               # 核心端到端自动化验证测试
│   ├── regression-solver-1..5.mjs # 历史 5 套安全/DSP/FFmpeg/LAN/前端回归套件
│   └── regression-v004.mjs      # v0.0.4 综合 12 组跨平台回归测试套件（#16–#27）
├── .github/workflows/           # GitHub Actions Windows CI 与 EXE 自动发布流水线
├── start.bat                    # Windows 一键启动脚本
└── package.json
```

## 环境要求与快速启动

- **免配置运行（推荐）**：直接从 GitHub Release 下载 **Windows 独立 `.exe` 版本**（无任何 CMD 黑框、无需安装 Node.js）：
  - `Camera2StudioRecording-0.0.4-portable.exe`：单文件免安装便携版，双击即用；
  - `Camera2StudioRecording-Setup-0.0.4.exe`：标准 Windows 安装版，自动创建桌面与开始菜单快捷方式，启动最快。
- **源码运行与自行打包**：Windows 10/11 + **Node.js >= 22.12.0**（零 `node-gyp` 原生依赖，FFmpeg 与 FFprobe 已随依赖自动打包）：

```bash
npm install
npm start          # 开发模式启动桌面端（或双击 start.bat）
npm run build:exe  # 重新打包 Windows portable.exe 与 Setup.exe（输出到 dist/）
```

## 运行自动化验证测试

```bash
npm test          # 核心 6 项端到端验证测试
npm run test:all  # 全部 7 套端到端与回归测试套件（含 v0.0.4 综合测试）
```

## 使用注意事项（V0.0.4）

- **Safari 网页直录能力边界**：受 iOS WebKit 平台限制，Safari 网页直录最高为 **8-bit SDR `4K@30fps` / `1080p@60fps`**；如需 **4K@60fps 10-bit HDR (HLG/Dolby Vision)** 或 **Apple ProRes**，请使用 iPhone 原生相机（或 Apple 快捷指令自动化）配合扫码页「分片断点续传」或桌面端「视频热目录」导入。远期原生 SwiftUI 伴侣端规划见 [`docs/IOS_COMPANION_RFC.md`](./docs/IOS_COMPANION_RFC.md)。
- **从 iPhone 相册传回原画防转码**：在 iOS 相册选择视频界面左下角点击「选项」→ 格式选择「**当前**」，避免系统自动转码压缩 4K HDR 原片；或先存至「文件」App 再从扫码页「原样选择」上传。
- **Studio Pro 8 / Studio One 推荐配置**：
  - 推荐使用 **MCU MIDI**（配合免费虚拟 MIDI 驱动如 `loopMIDI`，在 DAW 中添加 Mackie Control 设备），可获得确定性启停与真实 Record LED 回传，完全不抢前台焦点也不受管理员提权 UIPI 影响。
  - 若使用 Win32 快捷键模式，推荐将停止键切换为「**小键盘 0**」（确定性停止），并保持两端处于相同权限级别。
- **Apple 快捷指令安全与体积建议**：请在桌面端「Apple 快捷指令自动化」卡片签发带独立权限（`record:control` / `upload:write`）的设备 API Token（磁盘仅存 SHA-256 哈希，支持随时单设备吊销）；通过快捷指令直传原始视频流建议用于 `<300 MB` 短片，超大 4K/ProRes 文件建议走扫码页分片续传或 USB/SSD 热目录。
- **免手操作边界说明**：桌面端支持全局快捷键 `Ctrl+Alt+R`（启停）、`Ctrl+Alt+Shift+R`（NG 重录）、`Ctrl+Alt+N`（新建 Take）；手机端支持蓝牙 HID 翻页脚踏板，但 iOS Safari 无法拦截系统音量键蓝牙自拍器。
- **Windows 防火墙放行**：首次局域网联动请在 Windows 防火墙弹窗放行 `electron.exe`（专用网络 TCP `38470` / `38471` 与 mDNS UDP `5353`）。

## 许可证

本项目基于 [MIT License](./LICENSE) 开源。
