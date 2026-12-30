# Camera2StudioRecording

Windows 桌面电吉他**音画同录、毫秒级自动对轨与独立音频精修工作站**，专为 **「电吉他 → 放大器 → 功率衰减器 → 声卡 → Studio Pro 8 / Studio One Pro」+「iPhone 拍摄」** 链路打造。

## 核心工作流

1. **双端联动采集（无需在 iPhone 安装 App）**
   - 桌面端自动启动局域网服务并生成二维码；iPhone 与电脑在同一 Wi-Fi 下扫码即连。
   - **原生 4K 相机模式（HTTP 免证书）**：抱着吉他直接在 iPhone 端一键远程触发 Studio One Pro 录音/停录，用原生相机拍满血 4K/60fps 后高速回传电脑。
   - **网页相机模式（HTTPS 一键同启同停）**：在手机或电脑任意一端点击开始，双方同步开录、停录自动回传。
   - 桌面端自动监听 Studio One 工程 `Media/` 目录，停录秒抓最新无损 WAV（不抢 ASIO 声卡）。

2. **电吉他专用两阶段毫秒级自动对轨**
   - **阶段 1（宽范围瞬态包络互相关，500 Hz）**：抗放大器过载失真、功率衰减低音量与房间混响，快速定位全局偏移并保留 Top-4 候选峰。
   - **阶段 2（多候选亚毫秒精修，4 kHz 包络 + 16 kHz GCC-PHAT）**：结合峰值置信度评分、可视化双轨波形缩放与「对齐吉他 / 原手机声 / 叠听校验」三模式实时试听，支持 ±1ms / ±10ms 微调与锁定偏移。

3. **先对齐、再单独处理音频，导出原生对齐（两种路径任选）**
   - **路径 A — 往返 Studio Pro / Studio One Pro 精修（零二次对轨）**：一键导出 **00:00.000 同起点对齐分轨包**（无损视频 + 48kHz 24-bit 对齐 WAV），将 WAV 拖入 Studio Pro / Studio One 单独加混响/EQ 导出并回填到 Camera2StudioRecording，沿用已锁定对齐状态一键无损合成成品 MP4。
   - **路径 B — 内置立体声卷积混响与 EQ 效果链**：内置 Studio Plate / Warm Room / Spring Vibe / Concert Hall（支持自定义 `.wav` IR），Web Audio 实时边看视频边试听，导出时 FFmpeg 使用同一份 IR 离线渲染。

## 项目结构

```text
Camera2StudioRecording/
├── electron/
│   ├── main.js            # Electron 主进程、IPC 桥接、本地 127.0.0.1 Range 媒体流服务
│   └── preload.js         # 安全 contextBridge 预加载脚本
├── server/
│   ├── aligner.js         # 纯 JS Radix-2 FFT 两阶段电吉他瞬态包络 + GCC-PHAT 毫秒对齐引擎
│   ├── appCore.js         # 业务编排核心（Take 管理、对齐、监听、导出与回填）
│   ├── ffmpeg.js          # FFmpeg/FFprobe 封装、样本级对齐、无损直通与分轨包渲染
│   ├── lanServer.js       # 局域网 HTTP/HTTPS 服务器、配对鉴权、二维码、WebSocket 与流式上传
│   ├── mobilePage.js      # iPhone Safari 零安装遥控与传片伴侣页面
│   ├── projectStore.js    # Take 会话与对齐锁定状态持久化存储（Windows 退避原子写）
│   ├── reverbIr.js        # 立体声卷积混响脉冲响应 (IR) WAV 生成器与原子 LRU 缓存
│   ├── security.js        # 统一安全边界模块（路径/UNC 校验、媒体白名单、令牌与 CSRF 防护）
│   ├── standalone.js      # 可选浏览器独立运行/预览服务
│   └── studioOne.js       # Windows Studio One Pro 常驻 Win32 快捷键触发与目录稳定性监听
├── renderer/
│   ├── index.html         # 桌面工作站主界面（含严格 CSP）
│   ├── styles.css         # 深色录音棚视觉样式
│   ├── app.js             # 前端状态同步、交互与快捷键逻辑
│   ├── audioEngine.js     # Web Audio 实时同步回放与卷积混响/EQ/压限监听引擎
│   └── waveformCanvas.js  # HiDPI 双轨波形与偏移可视化画布
├── tests/
│   └── verify.mjs         # 6 项端到端自动化验证测试
├── .github/
│   ├── workflows/ci.yml           # GitHub Actions CI 自动语法检查与测试
│   ├── workflows/release-exe.yml  # Windows .exe 自动构建与 GitHub Release 上传
│   ├── ISSUE_TEMPLATE/            # Bug / Enhancement Issue 模板
│   └── PULL_REQUEST_TEMPLATE.md
├── start.bat              # Windows 一键启动脚本
├── LICENSE                # MIT License
└── package.json
```

## 环境要求与快速启动

- **免配置运行（推荐）**：直接从 GitHub Release 下载 **Windows 独立 `.exe` 版本**（无任何 CMD 黑框、无需安装 Node.js）：
  - `Camera2StudioRecording-0.0.3-portable.exe`：单文件免安装便携版，双击即用；
  - `Camera2StudioRecording-Setup-0.0.3.exe`：标准 Windows 安装版，自动创建桌面与开始菜单快捷方式，启动最快。
- **源码运行与自行打包**：Windows 10/11 + **Node.js >= 22.12.0**（FFmpeg 与 FFprobe 已随依赖自动打包，无需单独安装）：

```bash
npm install
npm start          # 开发模式启动桌面端（或双击 start.bat）
npm run build:exe  # 重新打包 Windows portable.exe 与 Setup.exe（输出到 dist/）
```

## 运行自动化验证测试

```bash
npm test          # 核心 6 项端到端验证测试
npm run test:all  # 全部 6 套端到端与回归测试套件
```

## 使用注意事项（V0.0.3）

- **Windows 防火墙首次放行**：若 iPhone 与电脑在同一 Wi-Fi 下扫码无法打开页面，请在 Windows 防火墙弹窗中允许 `electron.exe`（若当前网络为「公用网络」，建议切换为「专用网络」或手动放行局域网入站 TCP 端口 `38470` / `38471`）。
- **iPhone 4K 拍摄推荐流程**：优先使用**原生 4K 相机（HTTP 免证书）模式**，先用 iPhone 自带相机拍摄 4K/60fps 并存相册，再从扫码页点击「从相册选择刚拍的视频上传」；超过 `2 GiB` 的超长 4K 视频建议拷贝至电脑后直接拖入软件窗口。
- **HEVC / 10-bit HDR / ProRes 说明**：iPhone 10-bit HDR（HLG）视频推荐使用「无损直通画质」导出以原样保留 HDR；ProRes `.MOV` 暂不支持窗口内画面预览，但导出时会自动转码为 H.264 MP4 并保留精确同步。
- **Studio Pro 8 / Studio One Pro 联动建议**：已同时兼容新版 `Studio Pro.exe`（含 Studio Pro 8）与经典 `Studio One.exe`。请保持 Camera2StudioRecording 与 DAW 运行在**相同权限级别**（建议均为普通权限）；推荐将停止快捷键设为「小键盘 0」避免未起录时误触播放；录音轨建议使用默认的 `.wav` 格式（Chromium 预览引擎不支持 `.aif/.aiff`）。
- **起录间隔与历史缓存**：双端起录时间差需在 **±2 分钟**以内；上传的原始视频与导出成片分别保存在 `uploads/` 与 `exports/` 目录，长期使用请按需定期清理。

## 许可证

本项目基于 [MIT License](./LICENSE) 开源。
