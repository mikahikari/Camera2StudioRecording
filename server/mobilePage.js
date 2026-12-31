/**
 * Serves the zero-install iPhone Safari companion web app over LAN.
 * Supports:
 *  1) Native 4K60 HDR / ProRes Camera + Studio Pro / Studio One Remote (plain HTTP, zero TLS warning)
 *  2) Live Safari Web Camera 4K30 / 1080p60 synchronized streaming capture (HTTPS)
 *  3) Full-screen Tally monitor, Bluetooth HID foot-pedal shortcuts, 5s safe NG discard & restart,
 *     real-time mic level/CLIP meter, resumable/streaming uploads, and optional Root CA trust guide.
 */

function escapeHtmlAttr(str) {
  return String(str || '').replace(/[&<>"']/g, (c) => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;',
  }[c]));
}

function escapeHtmlText(str) {
  return escapeHtmlAttr(str);
}

function renderMobileCompanionHtml({
  httpsUrl,
  httpUrl,
  isHttps,
  pairingToken = '',
  cspNonce = '',
  caCertUrl = '',
  caFingerprintSha256 = '',
  mdnsHostname = '',
}) {
  const safeHttpsUrl = escapeHtmlAttr(httpsUrl);
  const safeHttpUrl = escapeHtmlAttr(httpUrl);
  const safeCaCertUrl = escapeHtmlAttr(caCertUrl);
  const safeCaFp = escapeHtmlText(caFingerprintSha256);
  const safeMdnsHost = escapeHtmlText(mdnsHostname);
  const safeNonceAttr = cspNonce ? ` nonce="${escapeHtmlAttr(cspNonce)}"` : '';
  const serializedToken = JSON.stringify(String(pairingToken || ''));

  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0, maximum-scale=1.0, user-scalable=no, viewport-fit=cover" />
  <meta name="apple-mobile-web-app-capable" content="yes" />
  <meta name="apple-mobile-web-app-status-bar-style" content="black-translucent" />
  <title>Camera2StudioRecording iPhone 拍摄端</title>
  <style>
    :root {
      --bg: #111215;
      --panel: #191b20;
      --well: #0d0e11;
      --line: rgba(255, 255, 255, 0.09);
      --text: #f3f1ec;
      --muted: #9da2ad;
      --amber: #e5933a;
      --amber-strong: #f0a44f;
      --green: #34c77b;
      --red: #e5484d;
    }
    * { box-sizing: border-box; -webkit-tap-highlight-color: transparent; }
    html, body {
      margin: 0; padding: 0;
      background: var(--bg); color: var(--text);
      font-family: -apple-system, BlinkMacSystemFont, "PingFang SC", "SF Pro Text", sans-serif;
      min-height: 100dvh;
    }
    body {
      padding: calc(16px + env(safe-area-inset-top)) 16px calc(24px + env(safe-area-inset-bottom));
      display: flex; flex-direction: column; gap: 14px; max-width: 540px; margin: 0 auto;
    }
    .topbar {
      display: flex; align-items: center; justify-content: space-between;
      padding-bottom: 12px; border-bottom: 1px solid var(--line);
    }
    .brand { font-size: 17px; font-weight: 700; letter-spacing: -0.02em; }
    .conn {
      font-size: 13px; color: var(--muted); display: flex; align-items: center; gap: 6px;
      font-variant-numeric: tabular-nums;
    }
    .dot { width: 8px; height: 8px; border-radius: 50%; background: var(--red); }
    .dot.ok { background: var(--green); }
    .tabs {
      display: grid; grid-template-columns: 1fr 1fr; gap: 4px;
      background: var(--well); border: 1px solid var(--line); border-radius: 10px; padding: 4px;
    }
    .tab {
      border: 0; background: transparent; color: var(--muted); font-size: 14px; font-weight: 600;
      padding: 10px 8px; border-radius: 7px; cursor: pointer;
    }
    .tab.active { background: var(--panel); color: var(--text); }
    .panel {
      background: var(--panel); border: 1px solid var(--line); border-radius: 14px;
      padding: 16px; display: flex; flex-direction: column; gap: 12px;
    }
    .hidden { display: none !important; }
    h2 { margin: 0; font-size: 16px; font-weight: 600; }
    p { margin: 0; font-size: 14px; line-height: 1.5; color: var(--muted); }
    .hint {
      font-size: 12px; line-height: 1.5; color: var(--muted);
      background: var(--well); border: 1px solid var(--line); border-radius: 8px; padding: 10px 12px;
    }
    .hint-warn { border-color: rgba(229, 147, 58, 0.45); color: #f4d5b0; }
    .big-btn {
      width: 100%; border: 0; border-radius: 12px; padding: 15px;
      font-size: 16px; font-weight: 700; cursor: pointer;
      display: flex; align-items: center; justify-content: center; gap: 8px;
      transition: transform 0.14s ease, opacity 0.14s ease;
    }
    .big-btn:active { transform: scale(0.98); }
    .big-btn:disabled { opacity: 0.5; cursor: not-allowed; }
    .btn-rec { background: var(--red); color: #fff; }
    .btn-rec.recording { background: #2c2f37; color: #fff; border: 1px solid var(--red); }
    .btn-amber { background: var(--amber); color: #121214; }
    .btn-ghost {
      background: var(--well); color: var(--text); border: 1px solid var(--line);
    }
    .btn-sm { padding: 10px 12px; font-size: 13px; }
    .row { display: flex; gap: 8px; align-items: center; }
    .row > * { flex: 1; }
    .select-box {
      width: 100%; background: var(--well); color: var(--text);
      border: 1px solid var(--line); border-radius: 8px; padding: 9px 10px; font-size: 13px;
    }
    .toggle-row {
      display: flex; align-items: center; justify-content: space-between;
      font-size: 13px; color: var(--muted); gap: 8px;
    }
    .timer {
      font-size: 32px; font-weight: 700; text-align: center;
      font-variant-numeric: tabular-nums; letter-spacing: 0.02em;
      padding: 6px 0; color: var(--text);
    }
    .timer.recording { color: var(--red); }
    .progress-wrap {
      background: var(--well); border: 1px solid var(--line); border-radius: 8px;
      height: 10px; overflow: hidden;
    }
    .progress-bar {
      height: 100%; width: 0%; background: var(--amber); transition: width 0.15s ease;
    }
    .meter-row { display: flex; align-items: center; gap: 8px; font-size: 12px; color: var(--muted); }
    .meter-track { flex: 1; height: 8px; background: var(--well); border-radius: 4px; overflow: hidden; border: 1px solid var(--line); }
    .meter-fill { height: 100%; width: 0%; background: linear-gradient(90deg, var(--green), var(--amber), var(--red)); transition: width 0.06s linear; }
    .clip-badge { font-size: 11px; font-weight: 700; color: #fff; background: var(--red); border-radius: 4px; padding: 2px 6px; }
    .status-line {
      font-size: 13px; color: var(--muted); text-align: center; min-height: 20px;
      font-variant-numeric: tabular-nums;
    }
    .status-line.ok { color: var(--green); }
    .status-line.err { color: var(--red); }
    video.preview {
      width: 100%; aspect-ratio: 16 / 9; background: #000; border-radius: 10px; object-fit: cover;
    }
    input[type="file"] { display: none; }
    .countdown-overlay {
      position: fixed; inset: 0; background: rgba(10, 11, 14, 0.92);
      display: flex; flex-direction: column; align-items: center; justify-content: center;
      z-index: 99; gap: 16px; padding: 24px;
    }
    .countdown-num {
      font-size: 96px; font-weight: 800; color: var(--amber); font-variant-numeric: tabular-nums;
    }
    .tally-overlay {
      position: fixed; inset: 0; background: #090a0d; z-index: 95;
      display: flex; flex-direction: column; justify-content: space-between;
      padding: calc(20px + env(safe-area-inset-top)) 20px calc(24px + env(safe-area-inset-bottom));
      border: 6px solid transparent;
    }
    .tally-overlay.recording { border-color: var(--red); }
    .tally-badges { display: flex; gap: 10px; justify-content: center; flex-wrap: wrap; }
    .tally-badge {
      padding: 6px 14px; border-radius: 999px; font-size: 14px; font-weight: 700;
      background: var(--panel); color: var(--muted); border: 1px solid var(--line);
    }
    .tally-badge.rec { background: var(--red); color: #fff; border-color: var(--red); }
    .tally-badge.daw { background: rgba(52, 199, 123, 0.18); color: var(--green); border-color: var(--green); }
    .tally-timer {
      font-size: 76px; font-weight: 800; text-align: center; letter-spacing: 0.02em;
      font-variant-numeric: tabular-nums; color: var(--text);
    }
    .tally-overlay.recording .tally-timer { color: var(--red); }
    details.ca-guide {
      background: var(--well); border: 1px solid var(--line); border-radius: 10px; padding: 10px 12px;
      font-size: 12px; color: var(--muted);
    }
    details.ca-guide summary { cursor: pointer; font-weight: 600; color: var(--text); }
    .mono-fp { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 11px; word-break: break-all; color: #c7cbd4; }
  </style>
</head>
<body>
  <div class="topbar">
    <div class="brand">Camera2StudioRecording</div>
    <div class="conn">
      <span class="dot" id="wsDot"></span>
      <span id="wsText">连接中...</span>
    </div>
  </div>

  <div class="tabs" role="tablist">
    <button class="tab active" id="tabNative" type="button">原生 4K 相机 + 遥控</button>
    <button class="tab" id="tabWebCam" type="button">网页同步直录</button>
  </div>

  <!-- Mode 1: Native 4K Camera & Studio Pro / Studio One Remote -->
  <section class="panel" id="panelNative">
    <div class="row" style="justify-content:space-between;">
      <h2 style="flex:none;">遥控 Studio Pro / Studio One 录音</h2>
      <button class="big-btn btn-ghost btn-sm" id="btnOpenTally" type="button" style="flex:none;width:auto;padding:6px 10px;">全屏 Tally</button>
    </div>
    <p>抱着吉他直接点下方按钮，远程触发电脑 Studio Pro（含 Studio Pro 8）或 Studio One Pro 开始或停止录音，并播放同步参考音提示。</p>
    <div class="timer" id="remoteTimer">00:00.0</div>
    <button class="big-btn btn-rec" id="btnRemoteToggle" type="button">开始联动 Studio Pro / One 录音</button>
    <div class="row hidden" id="ngActionRow">
      <button class="big-btn btn-amber btn-sm" id="btnNgDiscardRestart" type="button">NG 作废并立即重录 (5s)</button>
    </div>
    <label class="toggle-row">
      <span>蓝牙 HID 翻页脚踏板快捷键（Space/PageDown 启停 · Esc/PageUp NG）</span>
      <input type="checkbox" id="chkHidFootPedal" checked />
    </label>
    <div class="hint" id="hidBoundaryNote">
      说明：iOS Safari 无法拦截系统音量键自拍器（仅支持蓝牙键盘/HID 翻页踏板）。
    </div>
  </section>

  <section class="panel" id="panelUpload">
    <h2>传回 iPhone 原生高清视频</h2>
    <p>用 iPhone 原生相机拍 4K/60fps HDR 或 ProRes 后，支持分片断点续传与批量队列回传到电脑自动配对对轨。</p>
    <div class="hint hint-warn">
      <strong>保 4K HDR 原画不转码：</strong>在相册选择器左下角点「选项」→ 格式选「<strong>当前</strong>」；或先存到「文件」App 再用下方原样入口上传。
    </div>
    <input type="file" id="fileCapture" accept="video/*" capture="environment" />
    <input type="file" id="fileLibrary" accept="video/*" multiple />
    <input type="file" id="fileRawFiles" multiple />
    <button class="big-btn btn-amber" id="btnShootNative" type="button">打开 iPhone 相机拍摄并回传</button>
    <button class="big-btn btn-ghost" id="btnPickLibrary" type="button">从相册选择视频上传（支持多选批量）</button>
    <button class="big-btn btn-ghost btn-sm" id="btnPickRawFiles" type="button">从「文件」App 原样选择（零转码）</button>
    <div class="progress-wrap hidden" id="uploadWrap"><div class="progress-bar" id="uploadBar"></div></div>
    <div class="row hidden" id="uploadActionRow">
      <button class="big-btn btn-amber btn-sm hidden" id="btnRetryUpload" type="button">重新上传</button>
      <button class="big-btn btn-ghost btn-sm hidden" id="btnCancelUpload" type="button">取消上传</button>
    </div>
    <div class="status-line" id="uploadStatus"></div>
  </section>

  <!-- Mode 2: Live Safari Camera Simultaneous Start/Stop -->
  <section class="panel hidden" id="panelWebCam">
    <h2>网页相机一键同启同停</h2>
    <div id="httpsNotice" class="${isHttps ? 'hidden' : ''}">
      <p>iPhone Safari 启用网页相机需要 HTTPS 加密连接。点击下方切换（首次访问点「高级 → 继续访问」一次即可）。</p>
      <a class="big-btn btn-amber" id="linkSwitchHttps" href="${safeHttpsUrl}" data-http-url="${safeHttpUrl}" style="text-decoration:none; margin-top:10px;">切换到 HTTPS 同步拍摄模式</a>
    </div>
    <div id="webCamControls" class="${isHttps ? '' : 'hidden'}">
      <div class="hint" style="margin-bottom:10px;">
        WebKit 能力边界：网页直录最高支持 <strong>8-bit SDR 4K@30fps / 1080p@60fps</strong>（流式边录边传 &lt;50MB 内存）；如需 4K60 HDR / ProRes 请切回「原生 4K 相机」模式。
      </div>
      <video class="preview" id="camPreview" playsinline autoplay muted></video>
      <div class="status-line" id="camActualInfo" style="margin-top:4px;font-size:12px;"></div>
      <div class="meter-row" id="camMeterRow" style="margin-top:6px;">
        <span>拾音电平</span>
        <div class="meter-track"><div class="meter-fill" id="camMeterFill"></div></div>
        <span class="clip-badge hidden" id="camClipBadge">CLIP</span>
      </div>
      <div class="row" style="margin-top:10px;">
        <select class="select-box" id="selCamPreset" aria-label="画质预设">
          <option value="4k30">4K · 30fps (30 Mbps)</option>
          <option value="1080p60">1080p · 60fps (20 Mbps)</option>
          <option value="1080p30" selected>1080p · 30fps (14 Mbps)</option>
        </select>
        <select class="select-box hidden" id="selCamLens" aria-label="镜头选择"></select>
      </div>
      <div class="row hidden" id="camZoomRow" style="margin-top:8px;">
        <span style="flex:none;font-size:12px;color:var(--muted);">变焦</span>
        <input type="range" id="rngCamZoom" min="1" max="5" step="0.1" value="1" />
        <span id="valCamZoom" style="flex:none;font-size:12px;color:var(--muted);">1.0x</span>
      </div>
      <label class="toggle-row" style="margin-top:8px;">
        <span>优先尝试 HEVC (hvc1) 编码（默认 H.264 High）</span>
        <input type="checkbox" id="chkCamHevc" />
      </label>
      <div class="row" style="margin-top:10px;">
        <button class="big-btn btn-ghost btn-sm" id="btnStartCam" type="button">启动摄像头</button>
        <button class="big-btn btn-ghost btn-sm" id="btnFlipCam" type="button">前后切换</button>
      </div>
      <div class="timer" id="webCamTimer">00:00.0</div>
      <button class="big-btn btn-rec" id="btnSyncCamToggle" type="button">一键同时录制（iPhone + Studio Pro/One）</button>
      <div class="row hidden" id="webCamNgRow" style="margin-top:8px;">
        <button class="big-btn btn-amber btn-sm" id="btnWebCamNgRestart" type="button">NG 作废并立即重录 (5s)</button>
      </div>
      <div class="progress-wrap hidden" id="webCamUploadWrap" style="margin-top:12px;"><div class="progress-bar" id="webCamUploadBar"></div></div>
      <div class="row hidden" id="webCamActionRow" style="margin-top:10px;">
        <button class="big-btn btn-amber btn-sm hidden" id="btnWebCamRetryUpload" type="button">重新上传</button>
        <button class="big-btn btn-ghost btn-sm hidden" id="btnWebCamCancelUpload" type="button">取消上传</button>
        <button class="big-btn btn-ghost btn-sm hidden" id="btnWebCamDownloadFallback" type="button">保存到「文件」兜底</button>
      </div>
      <div class="status-line" id="webCamStatus" style="margin-top:8px;"></div>
    </div>
  </section>

  <!-- Optional Local Root CA 3-step trust guide (Issue #25) -->
  <details class="ca-guide" id="caGuideDetails">
    <summary>永久消除 HTTPS 证书警告（可选 · 3 步安装本机 Root CA）</summary>
    <div style="margin-top:8px;display:flex;flex-direction:column;gap:6px;line-height:1.5;">
      <div>1. 点击下载本机根证书描述文件：${safeCaCertUrl ? `<a id="linkDownloadCa" href="${safeCaCertUrl}" style="color:var(--amber);">下载 Camera2StudioRecording-RootCA.cer</a>` : '请通过电脑端配对链接访问'}</div>
      <div>2. iPhone「设置 → 通用 → VPN 与设备管理」中安装已下载的描述文件。</div>
      <div>3. iPhone「设置 → 通用 → 关于本机 → 证书信任设置」中开启该根证书完全信任。</div>
      ${safeMdnsHost ? `<div>固定局域网域名：<span class="mono-fp">${safeMdnsHost}</span></div>` : ''}
      ${safeCaFp ? `<div>SHA-256 指纹：<span class="mono-fp">${safeCaFp}</span></div>` : ''}
    </div>
  </details>

  <!-- Full-screen Tally Monitor Overlay (Issue #24) -->
  <div class="tally-overlay hidden" id="tallyOverlay">
    <div class="tally-badges">
      <span class="tally-badge" id="tallyRecBadge">STANDBY</span>
      <span class="tally-badge" id="tallyDawBadge">DAW READY</span>
      <button class="tally-badge" id="btnCloseTally" type="button" style="cursor:pointer;">退出全屏</button>
    </div>
    <div class="tally-timer" id="tallyTimer">00:00.0</div>
    <div class="row">
      <button class="big-btn btn-rec" id="btnTallyStop" type="button" style="padding:20px;font-size:18px;">开始 / 停止联动录音</button>
      <button class="big-btn btn-amber" id="btnTallyNg" type="button" style="padding:20px;font-size:16px;flex:0.7;">NG 重录</button>
    </div>
  </div>

  <div class="countdown-overlay hidden" id="countdownOverlay">
    <div class="countdown-num" id="countdownNum">3</div>
    <p id="countdownSub" style="font-size:16px; color:#f3f1ec;">准备起拍（同步脉冲音）</p>
    <button class="big-btn btn-ghost" id="btnCancelCountdown" type="button" style="max-width:260px;">取消倒计时</button>
  </div>

  <script${safeNonceAttr}>
    const isHttps = ${isHttps ? 'true' : 'false'};
    const pairingToken = ${serializedToken} || (typeof URLSearchParams === 'function' && location.search ? new URLSearchParams(location.search).get('token') : '') || '';
    if (window.history && window.history.replaceState && location.search && location.search.includes('token=')) {
      const cleanParams = new URLSearchParams(location.search);
      cleanParams.delete('token');
      const nextQuery = cleanParams.toString();
      window.history.replaceState(null, '', (location.pathname || '/') + (nextQuery ? '?' + nextQuery : '') + (location.hash || ''));
    }
    const wsProto = location.protocol === 'https:' ? 'wss:' : 'ws:';
    let ws = null;
    let wsReconnectTimer = null;
    let wsReconnectAttempt = 0;
    let wsPongTimer = null;
    let isRemoteRecording = false;
    let currentPhase = 'idle';
    let currentSessionId = null;
    let syncSessionSeq = 0;
    let activeCountdownCancel = null;
    let activeClientMode = 'native';
    let localStandaloneRecording = false;
    let lastStreamUploadId = null;
    let ngWindowTimer = null;

    // Persistent clientId to prevent WS 429 on reconnect (Issue #17)
    let clientId = '';
    try {
      if (typeof localStorage !== 'undefined' && localStorage) {
        clientId = localStorage.getItem('tonesync_client_id') || '';
        if (!clientId) {
          clientId = 'mob_' + Math.random().toString(36).slice(2, 10) + Date.now().toString(36).slice(-4);
          localStorage.setItem('tonesync_client_id', clientId);
        }
      }
    } catch {}
    if (!clientId) {
      clientId = 'mob_' + Math.random().toString(36).slice(2, 10) + Date.now().toString(36).slice(-4);
    }

    // Independent timer handles for Remote & WebCam modes
    const clocks = {
      remote: { handle: null, startAt: 0, elId: 'remoteTimer' },
      webcam: { handle: null, startAt: 0, elId: 'webCamTimer' },
    };

    // Singleton gesture-unlocked AudioContext (prevents iOS Safari hardware quota leak)
    let sharedAudioCtx = null;

    // WebCam state & meter resources (NEVER routed to ctx.destination!)
    let camStream = null;
    let facingMode = 'environment';
    let selectedDeviceId = '';
    let mediaRecorder = null;
    let recordedChunks = [];
    let camMeterSource = null;
    let camMeterAnalyser = null;
    let camMeterTimer = null;
    let wakeLockSentinel = null;
    let activeStreamUpload = null; // { uploadId, seq, queue, failed, salvage, ext, mimeType }

    // Upload concurrency lock, batch queue, & anti-loss retry cache
    let isUploading = false;
    let activeUploadXhr = null;
    let activeUploadAbort = null;
    let lastUploadFile = null;
    let lastUploadTarget = 'native';
    let pendingBatchQueue = [];
    let batchTotalCount = 0;
    let batchDoneCount = 0;
    const UPLOAD_TIMEOUT_MS = 10 * 60 * 1000;
    const CHUNK_SIZE_BYTES = 8 * 1024 * 1024;

    const CAM_PRESETS = {
      '4k30': { width: 3840, height: 2160, fps: 30, videoBps: 30000000 },
      '1080p60': { width: 1920, height: 1080, fps: 60, videoBps: 20000000 },
      '1080p30': { width: 1920, height: 1080, fps: 30, videoBps: 14000000 },
    };

    const $ = (id) => document.getElementById(id);

    function supportsChunkedFetchUpload() {
      return (
        typeof fetch === 'function' &&
        typeof Blob !== 'undefined' &&
        Blob.prototype &&
        typeof Blob.prototype.slice === 'function'
      );
    }

    function sendClientStatus() {
      if (!ws || ws.readyState !== 1) return;
      try {
        ws.send(JSON.stringify({
          type: 'client_status',
          clientId,
          mode: activeClientMode,
          camReady: hasLiveTracks(camStream),
        }));
      } catch {}
    }

    function getUploadUi(target) {
      if (target === 'webcam') {
        return {
          target: 'webcam',
          statusEl: $('webCamStatus'),
          wrapEl: $('webCamUploadWrap'),
          barEl: $('webCamUploadBar'),
          actionRow: $('webCamActionRow'),
          retryBtn: $('btnWebCamRetryUpload'),
          cancelBtn: $('btnWebCamCancelUpload'),
          downloadBtn: $('btnWebCamDownloadFallback'),
        };
      }
      return {
        target: 'native',
        statusEl: $('uploadStatus'),
        wrapEl: $('uploadWrap'),
        barEl: $('uploadBar'),
        actionRow: $('uploadActionRow'),
        retryBtn: $('btnRetryUpload'),
        cancelBtn: $('btnCancelUpload'),
        downloadBtn: null,
      };
    }

    function updateUploadActionButtons(ui, { showRetry = false, showCancel = false, showDownload = false } = {}) {
      if (!ui) return;
      if (ui.retryBtn) {
        ui.retryBtn.classList.toggle('hidden', !showRetry);
        if (showRetry && lastUploadFile) {
          const mb = (lastUploadFile.size / 1048576).toFixed(1);
          ui.retryBtn.textContent = '重新上传 (' + mb + ' MB)';
        }
      }
      if (ui.cancelBtn) {
        ui.cancelBtn.classList.toggle('hidden', !showCancel);
      }
      if (ui.downloadBtn) {
        ui.downloadBtn.classList.toggle('hidden', !showDownload);
      }
      if (ui.actionRow) {
        ui.actionRow.classList.toggle('hidden', !showRetry && !showCancel && !showDownload);
      }
    }

    function showNgWindow(show, uploadId = null) {
      if (ngWindowTimer) {
        clearTimeout(ngWindowTimer);
        ngWindowTimer = null;
      }
      if (uploadId) lastStreamUploadId = uploadId;
      if ($('ngActionRow')) $('ngActionRow').classList.toggle('hidden', !show);
      if ($('webCamNgRow')) $('webCamNgRow').classList.toggle('hidden', !show);
      if (show) {
        ngWindowTimer = setTimeout(() => {
          ngWindowTimer = null;
          if ($('ngActionRow')) $('ngActionRow').classList.add('hidden');
          if ($('webCamNgRow')) $('webCamNgRow').classList.add('hidden');
        }, 5500);
      }
    }

    function updateTallyUi(dawStatus = null) {
      const overlay = $('tallyOverlay');
      if (!overlay) return;
      overlay.classList.toggle('recording', isRemoteRecording);
      if ($('tallyRecBadge')) {
        $('tallyRecBadge').textContent = isRemoteRecording ? 'REC ●' : (currentPhase === 'countdown' ? 'COUNTDOWN' : 'STANDBY');
        $('tallyRecBadge').classList.toggle('rec', isRemoteRecording);
      }
      if ($('tallyDawBadge') && dawStatus) {
        const dawOk = Boolean(dawStatus.running || dawStatus.recordLed);
        $('tallyDawBadge').textContent = dawStatus.recordLed ? 'DAW REC LED' : (dawOk ? 'DAW OK' : 'DAW WAIT');
        $('tallyDawBadge').classList.toggle('daw', dawOk);
      }
      if ($('btnTallyStop')) {
        $('btnTallyStop').textContent = isRemoteRecording ? '停止联动录音' : '开始联动录音';
      }
    }

    // Tab switching
    $('tabNative').onclick = () => {
      unlockAudioContext();
      activeClientMode = 'native';
      $('tabNative').classList.add('active');
      $('tabWebCam').classList.remove('active');
      $('panelNative').classList.remove('hidden');
      $('panelUpload').classList.remove('hidden');
      $('panelWebCam').classList.add('hidden');
      sendClientStatus();
    };
    $('tabWebCam').onclick = () => {
      unlockAudioContext();
      activeClientMode = 'webcam';
      $('tabWebCam').classList.add('active');
      $('tabNative').classList.remove('active');
      $('panelNative').classList.add('hidden');
      $('panelUpload').classList.add('hidden');
      $('panelWebCam').classList.remove('hidden');
      sendClientStatus();
    };

    if ($('btnOpenTally')) {
      $('btnOpenTally').onclick = () => {
        unlockAudioContext();
        if ($('tallyOverlay')) $('tallyOverlay').classList.remove('hidden');
        updateTallyUi();
      };
    }
    if ($('btnCloseTally')) {
      $('btnCloseTally').onclick = () => {
        if ($('tallyOverlay')) $('tallyOverlay').classList.add('hidden');
      };
    }

    // Screen Wake Lock management (Issue #18)
    async function requestWakeLock() {
      try {
        if (typeof navigator !== 'undefined' && navigator.wakeLock && typeof navigator.wakeLock.request === 'function') {
          if (wakeLockSentinel) return;
          wakeLockSentinel = await navigator.wakeLock.request('screen');
          if (wakeLockSentinel && typeof wakeLockSentinel.addEventListener === 'function') {
            wakeLockSentinel.addEventListener('release', () => {
              wakeLockSentinel = null;
            });
          }
        }
      } catch {}
    }

    function releaseWakeLock() {
      if (wakeLockSentinel && typeof wakeLockSentinel.release === 'function') {
        try { wakeLockSentinel.release().catch(() => {}); } catch {}
      }
      wakeLockSentinel = null;
    }

    // Gesture-unlocked singleton AudioContext
    function getAudioContext() {
      const AudioCtx = window.AudioContext || window.webkitAudioContext;
      if (!AudioCtx) return null;
      if (!sharedAudioCtx || sharedAudioCtx.state === 'closed') {
        sharedAudioCtx = new AudioCtx();
      }
      return sharedAudioCtx;
    }

    function unlockAudioContext() {
      try {
        const ctx = getAudioContext();
        if (!ctx) return null;
        if (ctx.state === 'suspended' && typeof ctx.resume === 'function') {
          ctx.resume().catch(() => {});
        }
        if (typeof ctx.createBuffer === 'function' && typeof ctx.createBufferSource === 'function') {
          const silent = ctx.createBuffer(1, 1, ctx.sampleRate || 44100);
          const src = ctx.createBufferSource();
          src.buffer = silent;
          src.connect(ctx.destination);
          src.onended = () => {
            try { src.disconnect(); } catch {}
          };
          src.start(0);
        }
        return ctx;
      } catch {
        return null;
      }
    }

    document.addEventListener('touchstart', unlockAudioContext, { once: true, passive: true });
    document.addEventListener('pointerdown', unlockAudioContext, { once: true, passive: true });

    // Real-time WebCam microphone level & CLIP meter (STRICTLY disconnected from ctx.destination!)
    function stopCamAudioMeter() {
      if (camMeterTimer) {
        clearInterval(camMeterTimer);
        camMeterTimer = null;
      }
      if (camMeterSource) {
        try { camMeterSource.disconnect(); } catch {}
        camMeterSource = null;
      }
      if (camMeterAnalyser) {
        try { camMeterAnalyser.disconnect(); } catch {}
        camMeterAnalyser = null;
      }
      if ($('camMeterFill')) $('camMeterFill').style.width = '0%';
      if ($('camClipBadge')) $('camClipBadge').classList.add('hidden');
    }

    function startCamAudioMeter(stream) {
      stopCamAudioMeter();
      try {
        const ctx = getAudioContext();
        if (!ctx || typeof ctx.createMediaStreamSource !== 'function' || typeof ctx.createAnalyser !== 'function') {
          return;
        }
        if (!stream || (typeof stream.getAudioTracks === 'function' && stream.getAudioTracks().length === 0)) {
          return;
        }
        camMeterSource = ctx.createMediaStreamSource(stream);
        camMeterAnalyser = ctx.createAnalyser();
        camMeterAnalyser.fftSize = 256;
        // CRITICAL: Never connect analyser or stream source to ctx.destination (prevents acoustic feedback!)
        camMeterSource.connect(camMeterAnalyser);
        const buf = new Float32Array(camMeterAnalyser.fftSize || 256);
        camMeterTimer = setInterval(() => {
          if (!camMeterAnalyser || typeof camMeterAnalyser.getFloatTimeDomainData !== 'function') return;
          try {
            camMeterAnalyser.getFloatTimeDomainData(buf);
            let peak = 0;
            for (let i = 0; i < buf.length; i++) {
              const a = Math.abs(buf[i]);
              if (a > peak) peak = a;
            }
            const pct = Math.min(100, Math.round(peak * 100));
            if ($('camMeterFill')) $('camMeterFill').style.width = pct + '%';
            if ($('camClipBadge')) $('camClipBadge').classList.toggle('hidden', peak < 0.96);
          } catch {}
        }, 80);
      } catch {}
    }

    // Short sharp sync chirp audible to both phone mic & nearby guitar room
    function playSyncBeep(freq = 1200, durMs = 70, sweepToFreq = null) {
      try {
        const ctx = getAudioContext();
        if (!ctx) return;
        if (ctx.state === 'suspended' && typeof ctx.resume === 'function') {
          ctx.resume().catch(() => {});
        }
        const now = ctx.currentTime;
        const endAt = now + durMs / 1000;
        const osc = ctx.createOscillator();
        const gain = ctx.createGain();
        osc.type = 'sine';
        osc.frequency.setValueAtTime(freq, now);
        if (sweepToFreq && typeof osc.frequency.exponentialRampToValueAtTime === 'function') {
          osc.frequency.exponentialRampToValueAtTime(sweepToFreq, endAt);
        }
        gain.gain.setValueAtTime(0.4, now);
        gain.gain.exponentialRampToValueAtTime(0.001, endAt);
        osc.connect(gain);
        gain.connect(ctx.destination);
        osc.onended = () => {
          try { osc.disconnect(); } catch {}
          try { gain.disconnect(); } catch {}
        };
        osc.start(now);
        osc.stop(endAt);
      } catch {}
    }

    function cancelCountdown() {
      if (activeCountdownCancel) {
        const fn = activeCountdownCancel;
        activeCountdownCancel = null;
        fn();
      }
      $('countdownOverlay').classList.add('hidden');
    }

    if ($('btnCancelCountdown')) {
      $('btnCancelCountdown').onclick = () => {
        syncSessionSeq += 1;
        cancelCountdown();
        if (ws && ws.readyState === 1) {
          try { ws.send(JSON.stringify({ type: 'mobile_request_cancel' })); } catch {}
        }
      };
    }

    function waitCancellable(ms) {
      return new Promise((resolve) => {
        const timer = setTimeout(() => {
          if (activeCountdownCancel === cancelFn) activeCountdownCancel = null;
          resolve(true);
        }, ms);
        const cancelFn = () => {
          clearTimeout(timer);
          resolve(false);
        };
        activeCountdownCancel = cancelFn;
      });
    }

    async function runCountdown(sec, syncBeep, expectedSeq, { beatMs = 1000, desktopChirpPrimary = false } = {}) {
      if (!sec || sec <= 0) return expectedSeq === syncSessionSeq;
      $('countdownSub').textContent = syncBeep ? '准备起拍（同步脉冲音）' : '准备起拍（静音倒计时）';
      $('countdownOverlay').classList.remove('hidden');
      for (let i = sec; i >= 1; i--) {
        if (expectedSeq !== syncSessionSeq) {
          $('countdownOverlay').classList.add('hidden');
          return false;
        }
        $('countdownNum').textContent = String(i);
        if (syncBeep && !desktopChirpPrimary) playSyncBeep(880, 65);
        const ok = await waitCancellable(beatMs);
        if (!ok || expectedSeq !== syncSessionSeq) {
          $('countdownOverlay').classList.add('hidden');
          return false;
        }
      }
      if (expectedSeq !== syncSessionSeq) {
        $('countdownOverlay').classList.add('hidden');
        return false;
      }
      $('countdownNum').textContent = 'GO';
      if (syncBeep && !desktopChirpPrimary) playSyncBeep(1760, 110);
      const okGo = await waitCancellable(220);
      $('countdownOverlay').classList.add('hidden');
      return okGo && expectedSeq === syncSessionSeq;
    }

    function formatClockText(sec) {
      const safe = Math.max(0, Number(sec) || 0);
      const m = String(Math.floor(safe / 60)).padStart(2, '0');
      const s = (safe % 60).toFixed(1).padStart(4, '0');
      return m + ':' + s;
    }

    function startClock(key, initialElapsedMs = 0) {
      const slot = clocks[key];
      if (!slot) return;
      const el = $(slot.elId);
      if (!el) return;
      clearInterval(slot.handle);
      slot.startAt = performance.now() - Math.max(0, initialElapsedMs);
      el.classList.add('recording');
      const initText = formatClockText((performance.now() - slot.startAt) / 1000);
      el.textContent = initText;
      if (key === 'remote' && $('tallyTimer')) $('tallyTimer').textContent = initText;
      slot.handle = setInterval(() => {
        const sec = (performance.now() - slot.startAt) / 1000;
        const txt = formatClockText(sec);
        el.textContent = txt;
        if (key === 'remote' && $('tallyTimer')) $('tallyTimer').textContent = txt;
      }, 100);
    }

    function stopClock(key) {
      const slot = clocks[key];
      if (!slot) return;
      clearInterval(slot.handle);
      slot.handle = null;
      const el = $(slot.elId);
      if (el) el.classList.remove('recording');
    }

    function hasLiveTracks(stream) {
      return Boolean(
        stream &&
        typeof stream.getTracks === 'function' &&
        stream.getTracks().some((t) => t.readyState === 'live')
      );
    }

    function inferRecordingFormat(recorderMime, firstChunkType, chosenMime) {
      const rawMime = String(recorderMime || firstChunkType || chosenMime || 'video/mp4').trim();
      const lower = rawMime.toLowerCase();
      let ext = 'mp4';
      if (lower.includes('webm')) {
        ext = 'webm';
      } else if (lower.includes('quicktime') || lower.includes('mov')) {
        ext = 'mov';
      } else if (lower.includes('x-matroska') || lower.includes('mkv')) {
        ext = 'mkv';
      } else {
        ext = 'mp4';
      }
      return {
        mimeType: rawMime || (ext === 'webm' ? 'video/webm' : 'video/mp4'),
        ext,
      };
    }

    function scheduleWsReconnect(immediate = false) {
      if (wsReconnectTimer) {
        clearTimeout(wsReconnectTimer);
        wsReconnectTimer = null;
      }
      const delayMs = immediate ? 50 : Math.min(8000, 1000 * Math.pow(2, Math.min(wsReconnectAttempt, 3)));
      wsReconnectAttempt += 1;
      wsReconnectTimer = setTimeout(() => {
        wsReconnectTimer = null;
        connectWs();
      }, delayMs);
    }

    function clearPongWatchdog() {
      if (wsPongTimer) {
        clearTimeout(wsPongTimer);
        wsPongTimer = null;
      }
    }

    function connectWs() {
      if (wsReconnectTimer) {
        clearTimeout(wsReconnectTimer);
        wsReconnectTimer = null;
      }
      clearPongWatchdog();
      if (ws) {
        const old = ws;
        ws = null;
        old.onopen = null;
        old.onclose = null;
        old.onerror = null;
        old.onmessage = null;
        try { old.close(); } catch {}
      }

      const qp = [];
      if (pairingToken) qp.push('token=' + encodeURIComponent(pairingToken));
      if (clientId) qp.push('clientId=' + encodeURIComponent(clientId));
      const wsQuery = qp.length > 0 ? '?' + qp.join('&') : '';
      const socket = new WebSocket(wsProto + '//' + location.host + '/ws' + wsQuery);
      ws = socket;

      socket.onopen = () => {
        if (ws !== socket) return;
        wsReconnectAttempt = 0;
        $('wsDot').classList.add('ok');
        $('wsText').textContent = '已连电脑';
        try {
          socket.send(JSON.stringify({
            type: 'hello',
            client: 'iphone',
            clientId,
            mode: activeClientMode,
            camReady: hasLiveTracks(camStream),
            userAgent: navigator.userAgent,
          }));
        } catch {}
      };

      socket.onerror = () => {
        if (ws !== socket) return;
        try { socket.close(); } catch {}
      };

      socket.onclose = (ev) => {
        if (ws !== socket) return;
        clearPongWatchdog();
        $('wsDot').classList.remove('ok');
        const code = ev && ev.code ? ev.code : 0;
        if (code === 1008) {
          $('wsText').textContent = '配对码已失效，请重新扫码';
          return;
        }
        $('wsText').textContent = '重连中...';
        scheduleWsReconnect(false);
      };

      socket.onmessage = async (ev) => {
        if (ws !== socket) return;
        let msg;
        try { msg = JSON.parse(ev.data); } catch { return; }

        if (msg.type === 'pong') {
          clearPongWatchdog();
          try {
            socket.send(JSON.stringify({
              type: 'hello',
              client: 'iphone',
              clientId,
              mode: activeClientMode,
              camReady: hasLiveTracks(camStream),
              resume: true,
            }));
          } catch {}
          return;
        }

        if (msg.type === 'daw_led') {
          updateTallyUi({ running: true, recordLed: Boolean(msg.ledState && msg.ledState.recordLed) });
          return;
        }

        if (msg.type === 'recording_error') {
          const errText = msg.message || '联动录音启动失败';
          $('uploadStatus').className = 'status-line err';
          $('uploadStatus').textContent = errText;
          if ($('webCamStatus')) {
            $('webCamStatus').className = 'status-line err';
            $('webCamStatus').textContent = errText;
          }
          return;
        }

        if (msg.type === 'sync_preroll') {
          currentPhase = 'preroll';
          if (msg.sessionId) currentSessionId = msg.sessionId;
          if (hasLiveTracks(camStream) && (!mediaRecorder || mediaRecorder.state !== 'recording')) {
            startWebCamRecording({ standalone: false });
          }
          return;
        }

        if (msg.type === 'sync_chirp') {
          if (!msg.desktopChirpPrimary) {
            playSyncBeep(300, 60, 3600);
          }
          return;
        }

        if (msg.type === 'state_sync') {
          currentPhase = msg.phase || (msg.isRecording ? 'recording' : 'idle');
          if (msg.sessionId !== undefined) currentSessionId = msg.sessionId;
          if (msg.daw) updateTallyUi(msg.daw);
          if (msg.isRecording) {
            if (!isRemoteRecording) {
              isRemoteRecording = true;
              updateRemoteBtn();
              const elapsed = msg.startedAt
                ? Math.max(0, (msg.serverTimeMs || Date.now()) - msg.startedAt)
                : 0;
              startClock('remote', elapsed);
            }
          } else {
            syncSessionSeq += 1;
            cancelCountdown();
            isRemoteRecording = false;
            updateRemoteBtn();
            stopClock('remote');
            // NEVER kill a local standalone recording when server reports idle on reconnect!
            if (!localStandaloneRecording) {
              if (mediaRecorder && mediaRecorder.state === 'recording') {
                try { mediaRecorder.stop(); } catch {}
              } else {
                stopClock('webcam');
                resetWebCamRecordButton();
              }
            }
          }
          updateTallyUi(msg.daw || null);
          return;
        }

        if (msg.type === 'sync_start') {
          const mySeq = ++syncSessionSeq;
          cancelCountdown();
          showNgWindow(false);
          currentPhase = 'countdown';
          currentSessionId = msg.sessionId || null;
          const syncBeep = msg.syncBeep !== false;
          const desktopChirpPrimary = msg.desktopChirpPrimary === true;
          const countdownSec = Math.max(0, Number(msg.countdownSec) || 0);
          const beatMs = Number(msg.beatMs) || 800;

          if (countdownSec > 0) {
            const completed = await runCountdown(countdownSec, syncBeep, mySeq, { beatMs, desktopChirpPrimary });
            if (!completed || mySeq !== syncSessionSeq) return;
          } else if (syncBeep && !desktopChirpPrimary) {
            playSyncBeep(1760, 110);
          }

          if (mySeq !== syncSessionSeq) return;
          currentPhase = 'recording';
          isRemoteRecording = true;
          updateRemoteBtn();
          updateTallyUi();
          startClock('remote', 0);
          if (hasLiveTracks(camStream) && (!mediaRecorder || mediaRecorder.state !== 'recording')) {
            startWebCamRecording({ standalone: false });
          }
        } else if (msg.type === 'sync_stop') {
          syncSessionSeq += 1;
          cancelCountdown();
          currentPhase = 'idle';
          isRemoteRecording = false;
          updateRemoteBtn();
          updateTallyUi();
          stopClock('remote');
          if (mediaRecorder && mediaRecorder.state === 'recording') {
            if (msg.discard && activeStreamUpload && activeStreamUpload.uploadId) {
              activeStreamUpload.discarded = true;
            }
            try { mediaRecorder.stop(); } catch {}
          } else {
            stopClock('webcam');
            resetWebCamRecordButton();
          }
          if (!msg.discard) {
            showNgWindow(true, lastStreamUploadId);
          }
        }
      };
    }

    function probeConnectionOnWake() {
      if (!ws || ws.readyState === WebSocket.CLOSED || ws.readyState === WebSocket.CLOSING) {
        wsReconnectAttempt = 0;
        connectWs();
        return;
      }
      if (ws.readyState === WebSocket.OPEN) {
        clearPongWatchdog();
        try {
          ws.send(JSON.stringify({ type: 'ping', ts: Date.now() }));
          wsPongTimer = setTimeout(() => {
            wsPongTimer = null;
            wsReconnectAttempt = 0;
            connectWs();
          }, 2500);
        } catch {
          wsReconnectAttempt = 0;
          connectWs();
        }
      }
    }

    function triggerEmergencySalvage(reason) {
      if (!mediaRecorder || mediaRecorder.state !== 'recording') return;
      if (activeStreamUpload) activeStreamUpload.salvage = true;
      if (ws && ws.readyState === 1) {
        try { ws.send(JSON.stringify({ type: 'mobile_webcam_interrupted', reason })); } catch {}
      }
      try { mediaRecorder.stop(); } catch {}
    }

    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') {
        probeConnectionOnWake();
        if (hasLiveTracks(camStream)) requestWakeLock();
      } else if (document.visibilityState === 'hidden') {
        triggerEmergencySalvage('visibility_hidden');
      }
    });
    window.addEventListener('pagehide', () => triggerEmergencySalvage('pagehide'));
    window.addEventListener('pageshow', () => probeConnectionOnWake());
    window.addEventListener('online', () => probeConnectionOnWake());

    function updateRemoteBtn() {
      const btn = $('btnRemoteToggle');
      if (isRemoteRecording) {
        btn.classList.add('recording');
        btn.textContent = '停止 Studio Pro / One 录音';
      } else {
        btn.classList.remove('recording');
        btn.textContent = '开始联动 Studio Pro / One 录音';
      }
    }

    function resetWebCamRecordButton() {
      const btn = $('btnSyncCamToggle');
      if (btn) {
        btn.classList.remove('recording');
        btn.textContent = '一键同时录制（iPhone + Studio Pro/One）';
      }
      if ($('btnFlipCam')) $('btnFlipCam').disabled = false;
      if ($('btnStartCam')) $('btnStartCam').disabled = false;
      localStandaloneRecording = false;
    }

    function triggerRemoteToggle() {
      unlockAudioContext();
      if (!ws || ws.readyState !== 1) {
        $('uploadStatus').textContent = '未连接到电脑，请确认在同一 Wi-Fi';
        $('uploadStatus').className = 'status-line err';
        probeConnectionOnWake();
        return;
      }
      if (!isRemoteRecording) {
        ws.send(JSON.stringify({ type: 'mobile_request_start' }));
      } else {
        ws.send(JSON.stringify({ type: 'mobile_request_stop' }));
      }
    }

    function triggerNgDiscardRestart() {
      unlockAudioContext();
      showNgWindow(false);
      if (activeStreamUpload) {
        activeStreamUpload.discarded = true;
        if (activeStreamUpload.uploadId) {
          lastStreamUploadId = activeStreamUpload.uploadId;
        }
      }
      const targetUploadId = lastStreamUploadId || null;
      if (ws && ws.readyState === 1) {
        ws.send(JSON.stringify({
          type: 'mobile_request_discard_restart',
          uploadId: targetUploadId,
        }));
      } else if (targetUploadId && typeof fetch === 'function') {
        const headers = pairingToken ? { 'X-ToneSync-Token': pairingToken } : {};
        fetch('/api/v1/uploads/' + targetUploadId, { method: 'DELETE', headers }).catch(() => {});
        lastStreamUploadId = null;
      }
    }

    $('btnRemoteToggle').onclick = triggerRemoteToggle;
    if ($('btnTallyStop')) $('btnTallyStop').onclick = triggerRemoteToggle;
    if ($('btnNgDiscardRestart')) $('btnNgDiscardRestart').onclick = triggerNgDiscardRestart;
    if ($('btnWebCamNgRestart')) $('btnWebCamNgRestart').onclick = triggerNgDiscardRestart;
    if ($('btnTallyNg')) $('btnTallyNg').onclick = triggerNgDiscardRestart;

    // Bluetooth HID foot-pedal keyboard listener (Issue #24)
    document.addEventListener('keydown', (e) => {
      const hidChk = $('chkHidFootPedal');
      if (hidChk && hidChk.checked === false) return;
      const tag = e && e.target && e.target.tagName ? String(e.target.tagName).toUpperCase() : '';
      if (tag === 'INPUT' || tag === 'SELECT' || tag === 'TEXTAREA') return;
      const key = e && (e.code || e.key);
      if (key === 'Space' || key === ' ' || key === 'Enter' || key === 'PageDown' || key === 'ArrowRight') {
        if (e && typeof e.preventDefault === 'function') e.preventDefault();
        triggerRemoteToggle();
      } else if (key === 'Escape' || key === 'PageUp' || key === 'ArrowLeft') {
        if (e && typeof e.preventDefault === 'function') e.preventDefault();
        if (currentPhase === 'countdown') {
          syncSessionSeq += 1;
          cancelCountdown();
          if (ws && ws.readyState === 1) {
            try { ws.send(JSON.stringify({ type: 'mobile_request_cancel' })); } catch {}
          }
        } else {
          triggerNgDiscardRestart();
        }
      }
    });

    // Native 4K Camera capture & Photos/Files upload
    $('btnShootNative').onclick = () => {
      unlockAudioContext();
      if (isUploading) {
        $('uploadStatus').className = 'status-line err';
        $('uploadStatus').textContent = '当前有视频正在上传，请等待完成或先点击取消上传';
        return;
      }
      $('fileCapture').click();
    };
    $('btnPickLibrary').onclick = () => {
      unlockAudioContext();
      if (isUploading) {
        $('uploadStatus').className = 'status-line err';
        $('uploadStatus').textContent = '当前有视频正在上传，请等待完成或先点击取消上传';
        return;
      }
      $('fileLibrary').click();
    };
    if ($('btnPickRawFiles')) {
      $('btnPickRawFiles').onclick = () => {
        unlockAudioContext();
        if (isUploading) {
          $('uploadStatus').className = 'status-line err';
          $('uploadStatus').textContent = '当前有视频正在上传，请等待完成或先点击取消上传';
          return;
        }
        if ($('fileRawFiles')) $('fileRawFiles').click();
      };
    }

    function offerLocalDownloadFallback(file) {
      if (!file || typeof URL === 'undefined' || typeof URL.createObjectURL !== 'function') return;
      try {
        const url = URL.createObjectURL(file);
        const a = document.createElement('a');
        a.href = url;
        a.download = file.name || ('iphone_salvage_' + Date.now() + '.mp4');
        a.click();
        setTimeout(() => { try { URL.revokeObjectURL(url); } catch {} }, 10000);
      } catch {}
    }

    async function uploadVideoFileChunked(file, ui) {
      const ctrl = typeof AbortController === 'function' ? new AbortController() : null;
      activeUploadAbort = ctrl;
      const headersBase = pairingToken ? { 'X-ToneSync-Token': pairingToken } : {};
      const fp = [file.name || 'video', file.size, file.lastModified || 0].join(':');
      const batchPrefix = batchTotalCount > 1 ? ('[' + (batchDoneCount + 1) + '/' + batchTotalCount + '] ') : '';

      try {
        const initRes = await fetch('/api/v1/uploads/init', {
          method: 'POST',
          headers: { ...headersBase, 'Content-Type': 'application/json' },
          body: JSON.stringify({
            fileName: file.name || ('iphone_' + Date.now() + '.mp4'),
            totalSize: file.size,
            mode: 'resumable',
            fingerprint: fp,
            sessionId: currentSessionId,
          }),
          signal: ctrl ? ctrl.signal : undefined,
        });
        const initData = await initRes.json();
        if (!initRes.ok || !initData.ok) {
          throw new Error(initData.error || ('HTTP ' + initRes.status));
        }

        const uploadId = initData.uploadId;
        const chunkSize = initData.chunkSizeBytes || CHUNK_SIZE_BYTES;
        let offset = Number(initData.receivedBytes) || 0;
        let seq = Number(initData.nextSeq) || 0;
        const started = performance.now();

        while (offset < file.size) {
          const end = Math.min(file.size, offset + chunkSize);
          const slice = file.slice(offset, end);
          const putRes = await fetch('/api/v1/uploads/' + uploadId + '/chunk?seq=' + seq + '&offset=' + offset, {
            method: 'PUT',
            headers: { ...headersBase, 'Content-Type': 'application/octet-stream' },
            body: slice,
            signal: ctrl ? ctrl.signal : undefined,
          });
          const putData = await putRes.json();
          if (!putRes.ok || !putData.ok) {
            throw new Error(putData.error || ('HTTP ' + putRes.status));
          }
          offset = end;
          seq += 1;
          const pct = Math.round((offset / Math.max(1, file.size)) * 100);
          ui.barEl.style.width = pct + '%';
          const elapsed = Math.max(0.1, (performance.now() - started) / 1000);
          const mbps = ((offset / 1048576) / elapsed).toFixed(1);
          ui.statusEl.textContent = batchPrefix + '分片传输中 ' + pct + '% (' + mbps + ' MB/s)';
        }

        const doneRes = await fetch('/api/v1/uploads/' + uploadId + '/complete', {
          method: 'POST',
          headers: { ...headersBase, 'Content-Type': 'application/json' },
          body: JSON.stringify({ salvage: false }),
          signal: ctrl ? ctrl.signal : undefined,
        });
        const doneData = await doneRes.json();
        if (!doneRes.ok || !doneData.ok) {
          throw new Error(doneData.error || ('HTTP ' + doneRes.status));
        }

        isUploading = false;
        activeUploadAbort = null;
        lastUploadFile = null;
        batchDoneCount += 1;
        ui.barEl.style.width = '100%';
        ui.statusEl.className = 'status-line ok';
        ui.statusEl.textContent = batchPrefix + '回传完成！电脑端已自动导入并准备对轨。';
        updateUploadActionButtons(ui, { showRetry: false, showCancel: false, showDownload: false });
        drainBatchQueue(ui.target);
      } catch (err) {
        isUploading = false;
        activeUploadAbort = null;
        ui.statusEl.className = 'status-line err';
        const isAbort = err && err.name === 'AbortError';
        ui.statusEl.textContent = (isAbort ? '已取消本次上传' : ('上传失败：' + (err.message || String(err)))) + '（支持断点续传，点「重新上传」防丢片）';
        updateUploadActionButtons(ui, { showRetry: true, showCancel: false, showDownload: ui.target === 'webcam' });
      }
    }

    function drainBatchQueue(target) {
      if (isUploading || pendingBatchQueue.length === 0) {
        if (pendingBatchQueue.length === 0) {
          batchTotalCount = 0;
          batchDoneCount = 0;
        }
        return;
      }
      const nextFile = pendingBatchQueue.shift();
      if (nextFile) uploadVideoFile(nextFile, target);
    }

    function enqueueFilesForUpload(fileList, target = 'native') {
      const arr = Array.from(fileList || []).filter(Boolean);
      if (arr.length === 0) return;
      if (arr.length === 1 && !isUploading) {
        batchTotalCount = 1;
        batchDoneCount = 0;
        uploadVideoFile(arr[0], target);
        return;
      }
      batchTotalCount = (isUploading ? batchTotalCount : 0) + arr.length;
      if (!isUploading) batchDoneCount = 0;
      pendingBatchQueue.push(...arr);
      drainBatchQueue(target);
    }

    function uploadVideoFile(file, target = 'native') {
      if (!file) return false;
      const ui = getUploadUi(target);
      if (isUploading) {
        ui.statusEl.className = 'status-line err';
        ui.statusEl.textContent = '已有视频正在上传中，请等待完成或点击「取消上传」';
        return false;
      }

      isUploading = true;
      lastUploadFile = file;
      lastUploadTarget = ui.target;

      ui.wrapEl.classList.remove('hidden');
      ui.barEl.style.width = '0%';
      ui.statusEl.className = 'status-line';
      ui.statusEl.textContent = '正在回传 ' + (file.name || 'iphone_video.mp4') + ' (' + (file.size / 1048576).toFixed(1) + ' MB)...';
      updateUploadActionButtons(ui, { showRetry: false, showCancel: true, showDownload: false });

      // Use resumable chunked upload when modern fetch + Blob.slice is available; fallback to XHR for legacy/sandbox (C6)
      if (supportsChunkedFetchUpload()) {
        uploadVideoFileChunked(file, ui);
        return true;
      }

      const form = new FormData();
      form.append('video', file, file.name || ('iphone_' + Date.now() + '.mp4'));

      const xhr = new XMLHttpRequest();
      activeUploadXhr = xhr;
      const started = performance.now();
      xhr.open('POST', '/api/upload-video');
      if (pairingToken && typeof xhr.setRequestHeader === 'function') {
        xhr.setRequestHeader('X-ToneSync-Token', pairingToken);
      }
      xhr.timeout = UPLOAD_TIMEOUT_MS;

      const finishFailed = (msg) => {
        isUploading = false;
        activeUploadXhr = null;
        ui.statusEl.className = 'status-line err';
        ui.statusEl.textContent = msg + '（素材已保留，可点「重新上传」防丢片）';
        updateUploadActionButtons(ui, { showRetry: true, showCancel: false, showDownload: ui.target === 'webcam' });
      };

      xhr.upload.onprogress = (e) => {
        if (e.lengthComputable) {
          const pct = Math.round((e.loaded / e.total) * 100);
          ui.barEl.style.width = pct + '%';
          const elapsed = Math.max(0.1, (performance.now() - started) / 1000);
          const mbps = ((e.loaded / 1048576) / elapsed).toFixed(1);
          ui.statusEl.textContent = '传输中 ' + pct + '% (' + mbps + ' MB/s)';
        }
      };

      xhr.onload = () => {
        if (xhr.status >= 200 && xhr.status < 300) {
          isUploading = false;
          activeUploadXhr = null;
          lastUploadFile = null;
          ui.barEl.style.width = '100%';
          ui.statusEl.className = 'status-line ok';
          ui.statusEl.textContent = '回传完成！电脑端已自动导入并准备对轨。';
          updateUploadActionButtons(ui, { showRetry: false, showCancel: false, showDownload: false });
          drainBatchQueue(ui.target);
        } else {
          let detail = 'HTTP ' + xhr.status;
          try {
            const parsed = JSON.parse(xhr.responseText || '{}');
            if (parsed && parsed.error) detail += ' - ' + parsed.error;
          } catch {}
          finishFailed('上传失败：' + detail);
        }
      };

      xhr.onerror = () => finishFailed('网络传输中断，请检查局域网连接');
      xhr.ontimeout = () => finishFailed('上传超时，请检查 Wi-Fi 信号');
      xhr.onabort = () => finishFailed('已取消本次上传');

      xhr.send(form);
      return true;
    }

    function cancelActiveUpload() {
      pendingBatchQueue = [];
      if (activeUploadAbort) {
        try { activeUploadAbort.abort(); } catch {}
      }
      if (activeUploadXhr) {
        try { activeUploadXhr.abort(); } catch {}
      }
    }

    function retryLastUpload(target) {
      if (!lastUploadFile || isUploading) return;
      uploadVideoFile(lastUploadFile, target || lastUploadTarget);
    }

    $('btnRetryUpload').onclick = () => retryLastUpload('native');
    $('btnCancelUpload').onclick = () => cancelActiveUpload();
    if ($('btnWebCamRetryUpload')) {
      $('btnWebCamRetryUpload').onclick = () => retryLastUpload('webcam');
      $('btnWebCamCancelUpload').onclick = () => cancelActiveUpload();
    }
    if ($('btnWebCamDownloadFallback')) {
      $('btnWebCamDownloadFallback').onclick = () => offerLocalDownloadFallback(lastUploadFile);
    }

    $('fileCapture').onchange = (e) => {
      const f = e.target.files && e.target.files[0];
      e.target.value = '';
      if (f) uploadVideoFile(f, 'native');
    };
    $('fileLibrary').onchange = (e) => {
      const list = e.target.files;
      e.target.value = '';
      if (list && list.length > 0) enqueueFilesForUpload(list, 'native');
    };
    if ($('fileRawFiles')) {
      $('fileRawFiles').onchange = (e) => {
        const list = e.target.files;
        e.target.value = '';
        if (list && list.length > 0) enqueueFilesForUpload(list, 'native');
      };
    }

    // Dynamic preview aspect ratio for portrait / landscape video
    function syncPreviewAspectRatio() {
      const previewEl = $('camPreview');
      if (!previewEl || !previewEl.style) return;
      const vw = Number(previewEl.videoWidth) || 0;
      const vh = Number(previewEl.videoHeight) || 0;
      if (vw > 0 && vh > 0) {
        previewEl.style.aspectRatio = vw + ' / ' + vh;
      }
    }
    if ($('camPreview') && typeof $('camPreview').addEventListener === 'function') {
      $('camPreview').addEventListener('loadedmetadata', syncPreviewAspectRatio);
      $('camPreview').addEventListener('resize', syncPreviewAspectRatio);
    }

    async function refreshCameraDeviceList() {
      const sel = $('selCamLens');
      if (!sel || !navigator.mediaDevices || typeof navigator.mediaDevices.enumerateDevices !== 'function') return;
      try {
        const devices = await navigator.mediaDevices.enumerateDevices();
        const cams = devices.filter((d) => d && d.kind === 'videoinput');
        if (cams.length <= 1) {
          sel.classList.add('hidden');
          return;
        }
        sel.innerHTML = '';
        const autoOpt = document.createElement('option');
        autoOpt.value = '';
        autoOpt.textContent = '自动选择镜头';
        sel.appendChild(autoOpt);
        cams.forEach((d, idx) => {
          const opt = document.createElement('option');
          opt.value = d.deviceId || '';
          opt.textContent = d.label || ('摄像头 ' + (idx + 1));
          if (selectedDeviceId && d.deviceId === selectedDeviceId) opt.selected = true;
          sel.appendChild(opt);
        });
        sel.classList.remove('hidden');
      } catch {}
    }

    // WebCam HTTPS mode (Issue #18)
    async function initWebCam() {
      if (mediaRecorder && mediaRecorder.state === 'recording') {
        $('webCamStatus').className = 'status-line err';
        $('webCamStatus').textContent = '正在录制中，请先停止录制再切换或重启摄像头';
        return false;
      }
      if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
        $('webCamStatus').className = 'status-line err';
        $('webCamStatus').textContent = '当前页面不支持摄像头 API，请使用 HTTPS 模式';
        return false;
      }
      stopCamAudioMeter();
      if (camStream) {
        try { camStream.getTracks().forEach((t) => t.stop()); } catch {}
        camStream = null;
      }
      const previewEl = $('camPreview');
      if (previewEl) previewEl.srcObject = null;

      const presetKey = ($('selCamPreset') && $('selCamPreset').value) || '1080p30';
      const preset = CAM_PRESETS[presetKey] || CAM_PRESETS['1080p30'];
      const videoConstraint = {
        width: { ideal: preset.width },
        height: { ideal: preset.height },
        frameRate: { ideal: preset.fps },
      };
      if (selectedDeviceId) {
        videoConstraint.deviceId = { exact: selectedDeviceId };
      } else {
        videoConstraint.facingMode = facingMode;
      }

      // Preserve exact C6 audio constraint contract when getSupportedConstraints is absent
      const audioConstraint = {
        echoCancellation: false,
        noiseSuppression: false,
        autoGainControl: false,
      };
      if (
        typeof navigator.mediaDevices.getSupportedConstraints === 'function' &&
        navigator.mediaDevices.getSupportedConstraints().sampleRate
      ) {
        audioConstraint.sampleRate = { ideal: 48000 };
      }

      try {
        const stream = await navigator.mediaDevices.getUserMedia({
          video: videoConstraint,
          audio: audioConstraint,
        });
        camStream = stream;
        if (previewEl) {
          previewEl.srcObject = camStream;
          if (typeof previewEl.play === 'function') {
            previewEl.play().catch(() => {});
          }
        }

        // Attach track ended / mute interruption salvage listeners & inspect actual settings/zoom
        const vTracks = typeof camStream.getVideoTracks === 'function' ? camStream.getVideoTracks() : [];
        const allTracks = typeof camStream.getTracks === 'function' ? camStream.getTracks() : [];
        allTracks.forEach((tr) => {
          if (tr && typeof tr.addEventListener === 'function') {
            tr.addEventListener('ended', () => triggerEmergencySalvage('track_ended'));
            tr.addEventListener('mute', () => triggerEmergencySalvage('track_muted'));
          }
        });

        const vTrack = vTracks[0];
        if (vTrack && typeof vTrack.getSettings === 'function' && $('camActualInfo')) {
          const st = vTrack.getSettings() || {};
          if (st.width && st.height) {
            $('camActualInfo').textContent = '实际协商画质：' + st.width + '×' + st.height + (st.frameRate ? (' @ ' + Math.round(st.frameRate) + 'fps') : '');
          }
        }
        if (vTrack && typeof vTrack.getCapabilities === 'function' && $('camZoomRow') && $('rngCamZoom')) {
          const caps = vTrack.getCapabilities() || {};
          if (caps.zoom && typeof caps.zoom.min === 'number' && typeof caps.zoom.max === 'number' && caps.zoom.max > caps.zoom.min) {
            $('rngCamZoom').min = String(caps.zoom.min);
            $('rngCamZoom').max = String(caps.zoom.max);
            $('rngCamZoom').step = String(caps.zoom.step || 0.1);
            $('rngCamZoom').value = String(caps.zoom.min);
            if ($('valCamZoom')) $('valCamZoom').textContent = Number(caps.zoom.min).toFixed(1) + 'x';
            $('camZoomRow').classList.remove('hidden');
          } else {
            $('camZoomRow').classList.add('hidden');
          }
        }

        startCamAudioMeter(camStream);
        await refreshCameraDeviceList();
        requestWakeLock();
        sendClientStatus();

        $('webCamStatus').className = 'status-line ok';
        $('webCamStatus').textContent = '摄像头已就绪（已关闭语音降噪，保留原声吉他房间拾音）';
        return true;
      } catch (err) {
        camStream = null;
        sendClientStatus();
        $('webCamStatus').className = 'status-line err';
        $('webCamStatus').textContent = '无法打开摄像头：' + (err && err.message ? err.message : String(err));
        return false;
      }
    }

    if ($('selCamPreset')) {
      $('selCamPreset').onchange = () => {
        if (hasLiveTracks(camStream)) initWebCam();
      };
    }
    if ($('selCamLens')) {
      $('selCamLens').onchange = (e) => {
        selectedDeviceId = e.target.value || '';
        initWebCam();
      };
    }
    if ($('rngCamZoom')) {
      $('rngCamZoom').oninput = (e) => {
        const z = Number(e.target.value) || 1;
        if ($('valCamZoom')) $('valCamZoom').textContent = z.toFixed(1) + 'x';
        try {
          const vTrack = camStream && typeof camStream.getVideoTracks === 'function' ? camStream.getVideoTracks()[0] : null;
          if (vTrack && typeof vTrack.applyConstraints === 'function') {
            vTrack.applyConstraints({ advanced: [{ zoom: z }] }).catch(() => {});
          }
        } catch {}
      };
    }

    function selectPreferredWebCamMime() {
      const wantHevc = Boolean($('chkCamHevc') && $('chkCamHevc').checked);
      const mimeTypes = wantHevc
        ? [
            'video/mp4;codecs=hvc1.1.6.L150.B0,mp4a.40.2',
            'video/mp4;codecs=hvc1,mp4a.40.2',
            'video/mp4;codecs=avc1.640033,mp4a.40.2',
            'video/mp4;codecs=avc1.640028,mp4a.40.2',
            'video/mp4;codecs=avc1,mp4a.40.2',
            'video/mp4',
            'video/webm;codecs=vp9,opus',
            'video/webm;codecs=vp8,opus',
            'video/webm',
          ]
        : [
            'video/mp4;codecs=avc1.640033,mp4a.40.2',
            'video/mp4;codecs=avc1.640028,mp4a.40.2',
            'video/mp4;codecs=avc1,mp4a.40.2',
            'video/mp4',
            'video/webm;codecs=vp9,opus',
            'video/webm;codecs=vp8,opus',
            'video/webm',
          ];
      const isSupported = typeof MediaRecorder.isTypeSupported === 'function'
        ? (m) => { try { return MediaRecorder.isTypeSupported(m); } catch { return false; } }
        : () => false;
      return mimeTypes.find(isSupported) || '';
    }

    function startWebCamRecording({ standalone = false } = {}) {
      if (!hasLiveTracks(camStream)) {
        $('webCamStatus').className = 'status-line err';
        $('webCamStatus').textContent = '摄像头流未就绪或已失效，请重新点击「启动摄像头」';
        return false;
      }
      if (typeof window.MediaRecorder === 'undefined') {
        $('webCamStatus').className = 'status-line err';
        $('webCamStatus').textContent = '当前浏览器不支持网页录制（MediaRecorder），请使用 iPhone 系统 Safari 打开或改用「原生 4K 相机」模式';
        return false;
      }

      localStandaloneRecording = Boolean(standalone);
      recordedChunks = [];
      activeStreamUpload = null;
      const chosen = selectPreferredWebCamMime();
      const presetKey = ($('selCamPreset') && $('selCamPreset').value) || '1080p30';
      const preset = CAM_PRESETS[presetKey] || CAM_PRESETS['1080p30'];
      const useStreamUpload = supportsChunkedFetchUpload();

      if (useStreamUpload) {
        const initHeaders = pairingToken ? { 'X-ToneSync-Token': pairingToken, 'Content-Type': 'application/json' } : { 'Content-Type': 'application/json' };
        const initFmt = inferRecordingFormat('', '', chosen);
        const streamState = {
          uploadId: null,
          seq: 0,
          failed: false,
          salvage: false,
          discarded: false,
          ext: initFmt.ext,
          mimeType: initFmt.mimeType,
          queue: Promise.resolve(),
        };
        activeStreamUpload = streamState;
        streamState.queue = fetch('/api/v1/uploads/init', {
          method: 'POST',
          headers: initHeaders,
          body: JSON.stringify({
            fileName: 'iphone_sync_' + Date.now() + '.' + initFmt.ext,
            mode: 'stream',
            mimeType: initFmt.mimeType,
            codecHint: chosen,
            sessionId: currentSessionId,
          }),
        })
          .then((r) => r.json())
          .then((d) => {
            if (d && d.ok && d.uploadId) {
              streamState.uploadId = d.uploadId;
              lastStreamUploadId = d.uploadId;
            } else {
              streamState.failed = true;
            }
          })
          .catch(() => {
            streamState.failed = true;
          });
      }

      try {
        const recOpts = { videoBitsPerSecond: preset.videoBps, audioBitsPerSecond: 192000 };
        if (chosen) recOpts.mimeType = chosen;
        try {
          mediaRecorder = new MediaRecorder(camStream, recOpts);
        } catch {
          try {
            mediaRecorder = chosen ? new MediaRecorder(camStream, { mimeType: chosen }) : new MediaRecorder(camStream);
          } catch {
            mediaRecorder = new MediaRecorder(camStream);
          }
        }

        mediaRecorder.ondataavailable = (ev) => {
          if (!ev.data || ev.data.size <= 0) return;
          if (activeStreamUpload && !activeStreamUpload.failed) {
            const chunkBlob = ev.data;
            const st = activeStreamUpload;
            st.queue = st.queue.then(async () => {
              if (st.failed || !st.uploadId) {
                recordedChunks.push(chunkBlob);
                return;
              }
              const seqNum = st.seq++;
              const putHeaders = pairingToken ? { 'X-ToneSync-Token': pairingToken, 'Content-Type': 'application/octet-stream' } : { 'Content-Type': 'application/octet-stream' };
              const res = await fetch('/api/v1/uploads/' + st.uploadId + '/chunk?seq=' + seqNum, {
                method: 'PUT',
                headers: putHeaders,
                body: chunkBlob,
              });
              if (!res.ok) {
                st.failed = true;
                recordedChunks.push(chunkBlob);
              }
            }).catch(() => {
              st.failed = true;
              recordedChunks.push(chunkBlob);
            });
          } else {
            recordedChunks.push(ev.data);
          }
        };

        mediaRecorder.onerror = (ev) => {
          stopClock('webcam');
          resetWebCamRecordButton();
          const errMsg = ev && ev.error && ev.error.message ? ev.error.message : '录制过程发生异常';
          $('webCamStatus').className = 'status-line err';
          $('webCamStatus').textContent = '网页录制失败：' + errMsg;
          if (ws && ws.readyState === 1) {
            try { ws.send(JSON.stringify({ type: 'mobile_rec_failed', reason: errMsg })); } catch {}
          }
        };

        mediaRecorder.onstop = () => {
          const wasStandalone = localStandaloneRecording;
          stopClock('webcam');
          resetWebCamRecordButton();
          const st = activeStreamUpload;
          activeStreamUpload = null;

          if (st && !st.failed) {
            const ui = getUploadUi('webcam');
            st.queue.then(async () => {
              if (!st.uploadId || st.failed) return;
              const headers = pairingToken ? { 'X-ToneSync-Token': pairingToken, 'Content-Type': 'application/json' } : { 'Content-Type': 'application/json' };
              if (st.discarded) {
                await fetch('/api/v1/uploads/' + st.uploadId, { method: 'DELETE', headers }).catch(() => {});
                if (lastStreamUploadId === st.uploadId) lastStreamUploadId = null;
                ui.statusEl.className = 'status-line';
                ui.statusEl.textContent = '已作废本次 NG 录制分片';
                return;
              }
              // Signal endOfStream (arms 5s server-side deferred auto-commit)
              const eosRes = await fetch('/api/v1/uploads/' + st.uploadId + '/chunk?seq=' + (st.seq++) + '&endOfStream=1', {
                method: 'PUT',
                headers: pairingToken ? { 'X-ToneSync-Token': pairingToken } : {},
                body: new Uint8Array(0),
              });
              if (!eosRes.ok) {
                throw new Error('结束分片通知失败 HTTP ' + eosRes.status);
              }

              // Re-check discarded in case NG was clicked while endOfStream was in flight
              if (st.discarded) {
                await fetch('/api/v1/uploads/' + st.uploadId, { method: 'DELETE', headers }).catch(() => {});
                if (lastStreamUploadId === st.uploadId) lastStreamUploadId = null;
                ui.statusEl.className = 'status-line';
                ui.statusEl.textContent = '已作废本次 NG 录制分片';
                return;
              }

              // Emergency salvage or standalone offline recording commits immediately
              if (st.salvage || wasStandalone) {
                const compRes = await fetch('/api/v1/uploads/' + st.uploadId + '/complete', {
                  method: 'POST',
                  headers,
                  body: JSON.stringify({ salvage: Boolean(st.salvage) }),
                });
                const compData = await compRes.json();
                if (compRes.ok && compData.ok) {
                  ui.wrapEl.classList.remove('hidden');
                  ui.barEl.style.width = '100%';
                  ui.statusEl.className = 'status-line ok';
                  ui.statusEl.textContent = st.salvage
                    ? '已从中断中抢救封装视频并自动导入对轨！'
                    : '流式直传已完成！电脑端已自动导入并准备对轨。';
                } else {
                  ui.statusEl.className = 'status-line err';
                  ui.statusEl.textContent = '流式封装失败：' + ((compData && compData.error) || ('HTTP ' + compRes.status));
                }
                return;
              }

              // Normal synced stop: defer to server's 5s auto-commit so user has a real 5s NG Discard window
              lastStreamUploadId = st.uploadId;
              showNgWindow(true, st.uploadId);
              ui.wrapEl.classList.remove('hidden');
              ui.barEl.style.width = '100%';
              ui.statusEl.className = 'status-line ok';
              ui.statusEl.textContent = '流式片段已全部上传！5 秒内可点「NG 作废并立即重录」，否则自动入库对轨。';
            }).catch((err) => {
              ui.statusEl.className = 'status-line err';
              ui.statusEl.textContent = '流式收尾异常：' + (err && err.message ? err.message : String(err));
            });
            return;
          }

          const firstType = recordedChunks[0] && recordedChunks[0].type ? recordedChunks[0].type : '';
          const recMime = mediaRecorder && mediaRecorder.mimeType ? mediaRecorder.mimeType : '';
          const fmt = inferRecordingFormat(recMime, firstType, chosen);
          const blob = new Blob(recordedChunks, { type: fmt.mimeType });
          if (!blob.size) {
            $('webCamStatus').className = 'status-line err';
            $('webCamStatus').textContent = '未捕获到有效视频数据（0 字节），请重试或切换原生相机模式';
            return;
          }
          const file = new File([blob], 'iphone_sync_' + Date.now() + '.' + fmt.ext, { type: fmt.mimeType });
          uploadVideoFile(file, 'webcam');
        };

        mediaRecorder.start(1000);
        startClock('webcam', 0);
        requestWakeLock();
        $('btnSyncCamToggle').classList.add('recording');
        $('btnSyncCamToggle').textContent = '停止录制并自动回传对轨';
        if ($('btnFlipCam')) $('btnFlipCam').disabled = true;
        if ($('btnStartCam')) $('btnStartCam').disabled = true;
        return true;
      } catch (err) {
        mediaRecorder = null;
        activeStreamUpload = null;
        stopClock('webcam');
        resetWebCamRecordButton();
        const msg = err && err.message ? err.message : String(err);
        $('webCamStatus').className = 'status-line err';
        $('webCamStatus').textContent = '无法启动网页录制：' + msg + '（请改用系统 Safari 或原生 4K 相机模式）';
        if (ws && ws.readyState === 1) {
          try { ws.send(JSON.stringify({ type: 'mobile_rec_failed', reason: msg })); } catch {}
        }
        return false;
      }
    }

    if ($('btnStartCam')) {
      $('btnStartCam').onclick = () => {
        unlockAudioContext();
        initWebCam();
      };
      $('btnFlipCam').onclick = async () => {
        unlockAudioContext();
        if (mediaRecorder && mediaRecorder.state === 'recording') {
          $('webCamStatus').className = 'status-line err';
          $('webCamStatus').textContent = '正在录制中，请先停止录制再切换摄像头';
          return;
        }
        const prevFacing = facingMode;
        selectedDeviceId = '';
        facingMode = facingMode === 'environment' ? 'user' : 'environment';
        const ok = await initWebCam();
        if (!ok) {
          facingMode = prevFacing;
        }
      };
      $('btnSyncCamToggle').onclick = async () => {
        unlockAudioContext();
        if (!hasLiveTracks(camStream)) {
          await initWebCam();
        }
        if (!hasLiveTracks(camStream)) return;
        if (!mediaRecorder || mediaRecorder.state !== 'recording') {
          if (ws && ws.readyState === 1) {
            ws.send(JSON.stringify({ type: 'mobile_request_start' }));
          } else {
            startWebCamRecording({ standalone: true });
          }
        } else {
          if (ws && ws.readyState === 1) {
            ws.send(JSON.stringify({ type: 'mobile_request_stop' }));
          } else {
            mediaRecorder.stop();
          }
        }
      };
    }

    connectWs();
  </script>
</body>
</html>`;
}

module.exports = { renderMobileCompanionHtml };
