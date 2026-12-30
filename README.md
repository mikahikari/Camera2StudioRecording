# ToneSync Studio

Windows 桌面电吉他**音画同录、毫秒级自动对轨与独立音频精修工作站**，专为 **「电吉他 → 放大器 → 功率衰减器 → 声卡 → Studio One Pro」+「iPhone 拍摄」** 链路打造。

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
   - **路径 A — 往返 Studio One Pro 精修（零二次对轨）**：一键导出 **00:00.000 同起点对齐分轨包**（无损视频 + 48kHz 24-bit 对齐 WAV），将 WAV 拖入 Studio One 单独加混响/EQ 导出并回填到 ToneSync Studio，沿用已锁定对齐状态一键无损合成成品 MP4。
   - **路径 B — 内置立体声卷积混响与 EQ 效果链**：内置 Studio Plate / Warm Room / Spring Vibe / Concert Hall（支持自定义 `.wav` IR），Web Audio 实时边看视频边试听，导出时 FFmpeg 使用同一份 IR 离线渲染。

## 项目结构

```text
tone-sync-studio/
├── electron/
│   ├── main.js            # Electron 主进程、IPC 桥接、本地 127.0.0.1 Range 媒体流服务
│   └── preload.js         # 安全 contextBridge 预加载脚本
├── server/
│   ├── aligner.js         # 纯 JS Radix-2 FFT 两阶段电吉他瞬态包络 + GCC-PHAT 毫秒对齐引擎
│   ├── appCore.js         # 业务编排核心（Take 管理、对齐、监听、导出与回填）
│   ├── ffmpeg.js          # FFmpeg/FFprobe 封装、样本级对齐、无损直通与分轨包渲染
│   ├── lanServer.js       # 局域网 HTTP/HTTPS 服务器、二维码、WebSocket 与分块流式上传
│   ├── mobilePage.js      # iPhone Safari 零安装遥控与传片伴侣页面
│   ├── projectStore.js    # Take 会话与对齐锁定状态持久化存储
│   ├── reverbIr.js        # 立体声卷积混响脉冲响应 (IR) WAV 生成器
│   ├── standalone.js      # 可选浏览器独立运行/预览服务
│   └── studioOne.js       # Windows Studio One Pro 进程检测、快捷键触发与目录稳定性监听
├── renderer/
│   ├── index.html         # 桌面工作站主界面（含严格 CSP）
│   ├── styles.css         # 深色录音棚视觉样式
│   ├── app.js             # 前端状态同步、交互与快捷键逻辑
│   ├── audioEngine.js     # Web Audio 实时同步回放与卷积混响/EQ/压限监听引擎
│   └── waveformCanvas.js  # HiDPI 双轨波形与偏移可视化画布
├── tests/
│   └── verify.mjs         # 6 项端到端自动化验证测试
├── .github/
│   ├── workflows/ci.yml   # GitHub Actions CI 自动语法检查与测试
│   ├── ISSUE_TEMPLATE/    # Bug / Enhancement Issue 模板
│   └── PULL_REQUEST_TEMPLATE.md
├── start.bat              # Windows 一键启动脚本
├── LICENSE                # MIT License
└── package.json
```

## 快速启动

双击项目根目录下的 `start.bat`，或在终端运行：

```bash
npm install
npm start
```

## 运行自动化验证测试

```bash
npm test
```

## 许可证

本项目基于 [MIT License](./LICENSE) 开源。
