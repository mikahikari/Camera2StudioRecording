# Contributing to Camera2StudioRecording

感谢参与 **Camera2StudioRecording** 的开发与代码审查！

## 开发环境要求

- **Node.js >= 22.12.0**（Electron `45.8.2` 硬性运行要求）
- Windows 10/11（用于完整验证 Electron 窗口、Studio Pro 8 / Studio One Pro 快捷键控制及 Win32 进程检测）
- FFmpeg / FFprobe 已通过 `ffmpeg-static` 和 `ffprobe-static` 自动打包，无需手动安装

## 本地运行与测试

```bash
npm install
npm test          # 运行核心端到端验证测试（tests/verify.mjs）
npm run test:all  # 运行全部 6 套端到端与回归测试套件
npm start         # 启动 Electron 桌面端
```

## 提交规范

- 涉及 `server/aligner.js`、`server/ffmpeg.js` 或 `server/security.js` 的改动必须保持 `npm run test:all` 全部通过，并补充对应的回归测试。
- 涉及 `renderer/` 的改动需保持零控制台报错与严格 CSP 合规，避免引入外部 CDN 依赖。
- 请使用清晰的提交信息与 Issue 引用（例如 `Fixes #1`）。
