/**
 * Serves the zero-install iPhone Safari companion web app over LAN.
 * Supports two workflows:
 *  1) Native 4K Camera + Studio One Remote (works over plain HTTP with zero TLS warning!)
 *  2) Live Safari Web Camera synchronized Start/Stop (works over HTTPS)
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

function renderMobileCompanionHtml({ httpsUrl, httpUrl, isHttps, pairingToken = '', cspNonce = '' }) {
  const safeHttpsUrl = escapeHtmlAttr(httpsUrl);
  const safeHttpUrl = escapeHtmlAttr(httpUrl);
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
      display: flex; flex-direction: column; gap: 16px; max-width: 520px; margin: 0 auto;
    }
    .topbar {
      display: flex; align-items: center; justify-content: space-between;
      padding-bottom: 12px; border-bottom: 1px solid var(--line);
    }
    .brand { font-size: 18px; font-weight: 700; letter-spacing: -0.02em; }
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
      padding: 16px; display: flex; flex-direction: column; gap: 14px;
    }
    .hidden { display: none !important; }
    h2 { margin: 0; font-size: 16px; font-weight: 600; }
    p { margin: 0; font-size: 14px; line-height: 1.5; color: var(--muted); }
    .hint {
      font-size: 12px; line-height: 1.5; color: var(--muted);
      background: var(--well); border: 1px solid var(--line); border-radius: 8px; padding: 10px 12px;
    }
    .big-btn {
      width: 100%; border: 0; border-radius: 12px; padding: 16px;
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
    .btn-sm { padding: 11px 12px; font-size: 14px; }
    .row { display: flex; gap: 10px; }
    .row > * { flex: 1; }
    .timer {
      font-size: 32px; font-weight: 700; text-align: center;
      font-variant-numeric: tabular-nums; letter-spacing: 0.02em;
      padding: 8px 0; color: var(--text);
    }
    .timer.recording { color: var(--red); }
    .progress-wrap {
      background: var(--well); border: 1px solid var(--line); border-radius: 8px;
      height: 10px; overflow: hidden;
    }
    .progress-bar {
      height: 100%; width: 0%; background: var(--amber); transition: width 0.15s ease;
    }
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
      position: fixed; inset: 0; background: rgba(10, 11, 14, 0.88);
      display: flex; flex-direction: column; align-items: center; justify-content: center;
      z-index: 99; gap: 10px;
    }
    .countdown-num {
      font-size: 96px; font-weight: 800; color: var(--amber); font-variant-numeric: tabular-nums;
    }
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
    <h2>遥控 Studio Pro / Studio One 录音</h2>
    <p>抱着吉他直接点下方按钮，远程触发电脑 Studio Pro（含 Studio Pro 8）或 Studio One Pro 开始或停止录音，并播放同步参考音提示。</p>
    <div class="timer" id="remoteTimer">00:00.0</div>
    <button class="big-btn btn-rec" id="btnRemoteToggle" type="button">开始联动 Studio Pro / One 录音</button>
  </section>

  <section class="panel" id="panelUpload">
    <h2>传回 iPhone 原生高清视频</h2>
    <p>用 iPhone 原生相机拍 4K/60fps 后，点击下方按钮通过局域网高速回传到电脑自动毫秒对轨。</p>
    <div class="hint">
      提示：如需无压缩 <strong>4K/60fps</strong> 并自动保存到系统「照片」相册，建议先用系统原生相机录制，再点击「从相册选择刚拍的视频上传」。网页内直拍若遇断网，当前页面会自动缓存素材并支持点击「重新上传」防丢片。
    </div>
    <input type="file" id="fileCapture" accept="video/*" capture="environment" />
    <input type="file" id="fileLibrary" accept="video/*" />
    <button class="big-btn btn-amber" id="btnShootNative" type="button">打开 iPhone 相机拍摄并回传</button>
    <button class="big-btn btn-ghost" id="btnPickLibrary" type="button">从相册选择刚拍的视频上传</button>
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
      <video class="preview" id="camPreview" playsinline autoplay muted></video>
      <div class="row" style="margin-top:10px;">
        <button class="big-btn btn-ghost btn-sm" id="btnStartCam" type="button">启动摄像头</button>
        <button class="big-btn btn-ghost btn-sm" id="btnFlipCam" type="button">前后切换</button>
      </div>
      <div class="timer" id="webCamTimer">00:00.0</div>
      <button class="big-btn btn-rec" id="btnSyncCamToggle" type="button">一键同时录制（iPhone + Studio Pro/One）</button>
      <div class="progress-wrap hidden" id="webCamUploadWrap" style="margin-top:12px;"><div class="progress-bar" id="webCamUploadBar"></div></div>
      <div class="row hidden" id="webCamActionRow" style="margin-top:10px;">
        <button class="big-btn btn-amber btn-sm hidden" id="btnWebCamRetryUpload" type="button">重新上传</button>
        <button class="big-btn btn-ghost btn-sm hidden" id="btnWebCamCancelUpload" type="button">取消上传</button>
      </div>
      <div class="status-line" id="webCamStatus" style="margin-top:8px;"></div>
    </div>
  </section>

  <div class="countdown-overlay hidden" id="countdownOverlay">
    <div class="countdown-num" id="countdownNum">3</div>
    <p id="countdownSub" style="font-size:16px; color:#f3f1ec;">准备起拍（同步脉冲音）</p>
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
    let syncSessionSeq = 0;
    let activeCountdownCancel = null;

    // Independent timer handles for Remote & WebCam modes
    const clocks = {
      remote: { handle: null, startAt: 0, elId: 'remoteTimer' },
      webcam: { handle: null, startAt: 0, elId: 'webCamTimer' },
    };

    // Singleton gesture-unlocked AudioContext (prevents iOS Safari hardware quota leak)
    let sharedAudioCtx = null;

    // WebCam state
    let camStream = null;
    let facingMode = 'environment';
    let mediaRecorder = null;
    let recordedChunks = [];

    // Upload concurrency lock & anti-loss retry cache
    let isUploading = false;
    let activeUploadXhr = null;
    let lastUploadFile = null;
    let lastUploadTarget = 'native';
    const UPLOAD_TIMEOUT_MS = 10 * 60 * 1000;

    const $ = (id) => document.getElementById(id);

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
      };
    }

    function updateUploadActionButtons(ui, { showRetry = false, showCancel = false } = {}) {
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
      if (ui.actionRow) {
        ui.actionRow.classList.toggle('hidden', !showRetry && !showCancel);
      }
    }

    // Tab switching
    $('tabNative').onclick = () => {
      unlockAudioContext();
      $('tabNative').classList.add('active');
      $('tabWebCam').classList.remove('active');
      $('panelNative').classList.remove('hidden');
      $('panelUpload').classList.remove('hidden');
      $('panelWebCam').classList.add('hidden');
    };
    $('tabWebCam').onclick = () => {
      unlockAudioContext();
      $('tabWebCam').classList.add('active');
      $('tabNative').classList.remove('active');
      $('panelNative').classList.add('hidden');
      $('panelUpload').classList.add('hidden');
      $('panelWebCam').classList.remove('hidden');
    };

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

    // Unlock audio on the very first touch/click anywhere so desktop-initiated starts also work
    document.addEventListener('touchstart', unlockAudioContext, { once: true, passive: true });
    document.addEventListener('pointerdown', unlockAudioContext, { once: true, passive: true });

    // Short sharp sync chirp audible to both phone mic & nearby guitar room
    function playSyncBeep(freq = 1200, durMs = 70) {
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

    async function runCountdown(sec, syncBeep, expectedSeq) {
      if (!sec || sec <= 0) return expectedSeq === syncSessionSeq;
      $('countdownSub').textContent = syncBeep ? '准备起拍（同步脉冲音）' : '准备起拍（静音倒计时）';
      $('countdownOverlay').classList.remove('hidden');
      for (let i = sec; i >= 1; i--) {
        if (expectedSeq !== syncSessionSeq) {
          $('countdownOverlay').classList.add('hidden');
          return false;
        }
        $('countdownNum').textContent = String(i);
        if (syncBeep) playSyncBeep(880, 65);
        const ok = await waitCancellable(800);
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
      if (syncBeep) playSyncBeep(1760, 110);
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
      el.textContent = formatClockText((performance.now() - slot.startAt) / 1000);
      slot.handle = setInterval(() => {
        const sec = (performance.now() - slot.startAt) / 1000;
        el.textContent = formatClockText(sec);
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

      const wsQuery = pairingToken ? '?token=' + encodeURIComponent(pairingToken) : '';
      const socket = new WebSocket(wsProto + '//' + location.host + '/ws' + wsQuery);
      ws = socket;

      socket.onopen = () => {
        if (ws !== socket) return;
        wsReconnectAttempt = 0;
        $('wsDot').classList.add('ok');
        $('wsText').textContent = '已连电脑';
        try {
          socket.send(JSON.stringify({ type: 'hello', client: 'iphone', userAgent: navigator.userAgent }));
        } catch {}
      };

      socket.onerror = () => {
        if (ws !== socket) return;
        try { socket.close(); } catch {}
      };

      socket.onclose = () => {
        if (ws !== socket) return;
        clearPongWatchdog();
        $('wsDot').classList.remove('ok');
        $('wsText').textContent = '重连中...';
        scheduleWsReconnect(false);
      };

      socket.onmessage = async (ev) => {
        if (ws !== socket) return;
        let msg;
        try { msg = JSON.parse(ev.data); } catch { return; }

        if (msg.type === 'pong') {
          clearPongWatchdog();
          // Re-sync desktop recording state after waking from background
          try {
            socket.send(JSON.stringify({ type: 'hello', client: 'iphone', resume: true }));
          } catch {}
          return;
        }

        if (msg.type === 'state_sync') {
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
            if (mediaRecorder && mediaRecorder.state === 'recording') {
              try { mediaRecorder.stop(); } catch {}
            } else {
              stopClock('webcam');
              resetWebCamRecordButton();
            }
          }
          return;
        }

        if (msg.type === 'sync_start') {
          const mySeq = ++syncSessionSeq;
          cancelCountdown();
          const syncBeep = msg.syncBeep !== false;
          const countdownSec = Math.max(0, Number(msg.countdownSec) || 0);

          if (countdownSec > 0) {
            const completed = await runCountdown(countdownSec, syncBeep, mySeq);
            if (!completed || mySeq !== syncSessionSeq) return;
          } else if (syncBeep) {
            playSyncBeep(1760, 110);
          }

          if (mySeq !== syncSessionSeq) return;
          isRemoteRecording = true;
          updateRemoteBtn();
          startClock('remote', 0);
          if (hasLiveTracks(camStream) && (!mediaRecorder || mediaRecorder.state !== 'recording')) {
            startWebCamRecording();
          }
        } else if (msg.type === 'sync_stop') {
          syncSessionSeq += 1;
          cancelCountdown();
          isRemoteRecording = false;
          updateRemoteBtn();
          stopClock('remote');
          if (mediaRecorder && mediaRecorder.state === 'recording') {
            try { mediaRecorder.stop(); } catch {}
          } else {
            stopClock('webcam');
            resetWebCamRecordButton();
          }
        }
      };
    }

    // Wakeup probe when returning from iPhone native camera / lock screen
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

    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') {
        probeConnectionOnWake();
      }
    });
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
    }

    $('btnRemoteToggle').onclick = () => {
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
    };

    // Native 4K Camera capture & Photos library upload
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
      updateUploadActionButtons(ui, { showRetry: false, showCancel: true });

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
        updateUploadActionButtons(ui, { showRetry: true, showCancel: false });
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
          updateUploadActionButtons(ui, { showRetry: false, showCancel: false });
        } else {
          let detail = 'HTTP ' + xhr.status;
          try {
            const parsed = JSON.parse(xhr.responseText || '{}');
            if (parsed && parsed.error) detail += ' - ' + parsed.error;
          } catch {}
          finishFailed('上传失败：' + detail);
        }
      };

      xhr.onerror = () => {
        finishFailed('网络传输中断，请检查局域网连接');
      };

      xhr.ontimeout = () => {
        finishFailed('上传超时，请检查 Wi-Fi 信号');
      };

      xhr.onabort = () => {
        finishFailed('已取消本次上传');
      };

      xhr.send(form);
      return true;
    }

    function cancelActiveUpload() {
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

    $('fileCapture').onchange = (e) => {
      const f = e.target.files && e.target.files[0];
      e.target.value = '';
      if (f) uploadVideoFile(f, 'native');
    };
    $('fileLibrary').onchange = (e) => {
      const f = e.target.files && e.target.files[0];
      e.target.value = '';
      if (f) uploadVideoFile(f, 'native');
    };

    // WebCam HTTPS mode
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
      if (camStream) {
        try { camStream.getTracks().forEach((t) => t.stop()); } catch {}
        camStream = null;
      }
      const previewEl = $('camPreview');
      if (previewEl) previewEl.srcObject = null;

      try {
        const stream = await navigator.mediaDevices.getUserMedia({
          video: { facingMode, width: { ideal: 1920 }, height: { ideal: 1080 }, frameRate: { ideal: 30 } },
          audio: {
            echoCancellation: false,
            noiseSuppression: false,
            autoGainControl: false,
          },
        });
        camStream = stream;
        if (previewEl) {
          previewEl.srcObject = camStream;
          if (typeof previewEl.play === 'function') {
            previewEl.play().catch(() => {});
          }
        }
        $('webCamStatus').className = 'status-line ok';
        $('webCamStatus').textContent = '摄像头已就绪（已关闭语音降噪，保留原声吉他房间拾音）';
        return true;
      } catch (err) {
        camStream = null;
        $('webCamStatus').className = 'status-line err';
        $('webCamStatus').textContent = '无法打开摄像头：' + (err && err.message ? err.message : String(err));
        return false;
      }
    }

    function startWebCamRecording() {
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

      recordedChunks = [];
      const mimeTypes = [
        'video/mp4;codecs=avc1.42E01E,mp4a.40.2',
        'video/mp4;codecs=avc1,mp4a.40.2',
        'video/mp4',
        'video/webm;codecs=vp9,opus',
        'video/webm;codecs=vp8,opus',
        'video/webm',
      ];
      const isSupported = typeof MediaRecorder.isTypeSupported === 'function'
        ? (m) => { try { return MediaRecorder.isTypeSupported(m); } catch { return false; } }
        : () => false;
      const chosen = mimeTypes.find(isSupported) || '';

      try {
        try {
          mediaRecorder = chosen
            ? new MediaRecorder(camStream, { mimeType: chosen })
            : new MediaRecorder(camStream);
        } catch {
          mediaRecorder = new MediaRecorder(camStream);
        }

        mediaRecorder.ondataavailable = (ev) => {
          if (ev.data && ev.data.size > 0) recordedChunks.push(ev.data);
        };

        mediaRecorder.onerror = (ev) => {
          stopClock('webcam');
          resetWebCamRecordButton();
          const errMsg = ev && ev.error && ev.error.message ? ev.error.message : '录制过程发生异常';
          $('webCamStatus').className = 'status-line err';
          $('webCamStatus').textContent = '网页录制失败：' + errMsg;
        };

        mediaRecorder.onstop = () => {
          stopClock('webcam');
          resetWebCamRecordButton();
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

        mediaRecorder.start(500);
        startClock('webcam', 0);
        $('btnSyncCamToggle').classList.add('recording');
        $('btnSyncCamToggle').textContent = '停止录制并自动回传对轨';
        if ($('btnFlipCam')) $('btnFlipCam').disabled = true;
        if ($('btnStartCam')) $('btnStartCam').disabled = true;
        return true;
      } catch (err) {
        mediaRecorder = null;
        stopClock('webcam');
        resetWebCamRecordButton();
        $('webCamStatus').className = 'status-line err';
        $('webCamStatus').textContent = '无法启动网页录制：' + (err && err.message ? err.message : String(err)) + '（请改用系统 Safari 或原生 4K 相机模式）';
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
            startWebCamRecording();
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
