/**
 * Serves the zero-install iPhone Safari companion web app over LAN.
 * Supports two workflows:
 *  1) Native 4K Camera + Studio One Remote (works over plain HTTP with zero TLS warning!)
 *  2) Live Safari Web Camera synchronized Start/Stop (works over HTTPS)
 */

function escapeAttr(str) {
  return String(str || '').replace(/[&<>"']/g, (c) => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;',
  }[c]));
}

function renderMobileCompanionHtml({ httpsUrl, httpUrl, isHttps, pairingToken = '', cspNonce = '' }) {
  const safeHttpsUrl = escapeAttr(httpsUrl);
  const safeNonceAttr = cspNonce ? ` nonce="${escapeAttr(cspNonce)}"` : '';
  const serializedToken = JSON.stringify(String(pairingToken || ''));
  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0, maximum-scale=1.0, user-scalable=no, viewport-fit=cover" />
  <meta name="apple-mobile-web-app-capable" content="yes" />
  <meta name="apple-mobile-web-app-status-bar-style" content="black-translucent" />
  <title>ToneSync iPhone 拍摄端</title>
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
    .big-btn {
      width: 100%; border: 0; border-radius: 12px; padding: 16px;
      font-size: 16px; font-weight: 700; cursor: pointer;
      display: flex; align-items: center; justify-content: center; gap: 8px;
      transition: transform 0.14s ease, opacity 0.14s ease;
    }
    .big-btn:active { transform: scale(0.98); }
    .btn-rec { background: var(--red); color: #fff; }
    .btn-rec.recording { background: #2c2f37; color: #fff; border: 1px solid var(--red); }
    .btn-amber { background: var(--amber); color: #121214; }
    .btn-ghost {
      background: var(--well); color: var(--text); border: 1px solid var(--line);
    }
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
    <div class="brand">ToneSync Studio</div>
    <div class="conn">
      <span class="dot" id="wsDot"></span>
      <span id="wsText">连接中...</span>
    </div>
  </div>

  <div class="tabs" role="tablist">
    <button class="tab active" id="tabNative" type="button">原生 4K 相机 + 遥控</button>
    <button class="tab" id="tabWebCam" type="button">网页同步直录</button>
  </div>

  <!-- Mode 1: Native 4K Camera & Studio One Remote -->
  <section class="panel" id="panelNative">
    <h2>遥控 Studio One Pro 录音</h2>
    <p>抱着吉他直接点下方按钮，远程触发电脑 Studio One Pro 开始或停止录音，并播放同步参考音提示。</p>
    <div class="timer" id="remoteTimer">00:00.0</div>
    <button class="big-btn btn-rec" id="btnRemoteToggle" type="button">开始联动 Studio One 录音</button>
  </section>

  <section class="panel" id="panelUpload">
    <h2>传回 iPhone 原生高清视频</h2>
    <p>用 iPhone 原生相机拍 4K/60fps 后，点击下方按钮通过局域网高速回传到电脑自动毫秒对轨。</p>
    <input type="file" id="fileCapture" accept="video/*" capture="environment" />
    <input type="file" id="fileLibrary" accept="video/*" />
    <button class="big-btn btn-amber" id="btnShootNative" type="button">打开 iPhone 相机拍摄并回传</button>
    <button class="big-btn btn-ghost" id="btnPickLibrary" type="button">从相册选择刚拍的视频上传</button>
    <div class="progress-wrap hidden" id="uploadWrap"><div class="progress-bar" id="uploadBar"></div></div>
    <div class="status-line" id="uploadStatus"></div>
  </section>

  <!-- Mode 2: Live Safari Camera Simultaneous Start/Stop -->
  <section class="panel hidden" id="panelWebCam">
    <h2>网页相机一键同启同停</h2>
    <div id="httpsNotice" class="${isHttps ? 'hidden' : ''}">
      <p>iPhone Safari 启用网页相机需要 HTTPS 加密连接。点击下方切换（首次访问点「高级 → 继续访问」一次即可）。</p>
      <a class="big-btn btn-amber" href="${safeHttpsUrl}" style="text-decoration:none; margin-top:10px;">切换到 HTTPS 同步拍摄模式</a>
    </div>
    <div id="webCamControls" class="${isHttps ? '' : 'hidden'}">
      <video class="preview" id="camPreview" playsinline autoplay muted></video>
      <div class="row" style="margin-top:10px;">
        <button class="big-btn btn-ghost" id="btnStartCam" type="button" style="padding:12px; font-size:14px;">启动摄像头</button>
        <button class="big-btn btn-ghost" id="btnFlipCam" type="button" style="padding:12px; font-size:14px;">前后切换</button>
      </div>
      <div class="timer" id="webCamTimer">00:00.0</div>
      <button class="big-btn btn-rec" id="btnSyncCamToggle" type="button">一键同时录制（iPhone + Studio One）</button>
      <div class="status-line" id="webCamStatus"></div>
    </div>
  </section>

  <div class="countdown-overlay hidden" id="countdownOverlay">
    <div class="countdown-num" id="countdownNum">3</div>
    <p style="font-size:16px; color:#f3f1ec;">准备起拍（同步脉冲音）</p>
  </div>

  <script${safeNonceAttr}>
    const isHttps = ${isHttps ? 'true' : 'false'};
    const pairingToken = ${serializedToken} || new URLSearchParams(location.search).get('token') || '';
    if (window.history && window.history.replaceState && location.search.includes('token=')) {
      const cleanParams = new URLSearchParams(location.search);
      cleanParams.delete('token');
      const nextQuery = cleanParams.toString();
      window.history.replaceState(null, '', location.pathname + (nextQuery ? '?' + nextQuery : '') + location.hash);
    }
    const wsProto = location.protocol === 'https:' ? 'wss:' : 'ws:';
    let ws = null;
    let isRemoteRecording = false;
    let timerHandle = null;
    let recStartAt = 0;

    // WebCam state
    let camStream = null;
    let facingMode = 'environment';
    let mediaRecorder = null;
    let recordedChunks = [];

    const $ = (id) => document.getElementById(id);

    // Tab switching
    $('tabNative').onclick = () => {
      $('tabNative').classList.add('active');
      $('tabWebCam').classList.remove('active');
      $('panelNative').classList.remove('hidden');
      $('panelUpload').classList.remove('hidden');
      $('panelWebCam').classList.add('hidden');
    };
    $('tabWebCam').onclick = () => {
      $('tabWebCam').classList.add('active');
      $('tabNative').classList.remove('active');
      $('panelNative').classList.add('hidden');
      $('panelUpload').classList.add('hidden');
      $('panelWebCam').classList.remove('hidden');
    };

    // Short sharp sync chirp audible to both phone mic & nearby guitar room
    function playSyncBeep(freq = 1200, durMs = 70) {
      try {
        const AudioCtx = window.AudioContext || window.webkitAudioContext;
        const ctx = new AudioCtx();
        const osc = ctx.createOscillator();
        const gain = ctx.createGain();
        osc.type = 'sine';
        osc.frequency.value = freq;
        gain.gain.setValueAtTime(0.4, ctx.currentTime);
        gain.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + durMs / 1000);
        osc.connect(gain);
        gain.connect(ctx.destination);
        osc.start();
        osc.stop(ctx.currentTime + durMs / 1000);
      } catch {}
    }

    async function runCountdown(sec) {
      if (!sec || sec <= 0) return;
      $('countdownOverlay').classList.remove('hidden');
      for (let i = sec; i >= 1; i--) {
        $('countdownNum').textContent = String(i);
        playSyncBeep(880, 65);
        await new Promise((r) => setTimeout(r, 800));
      }
      $('countdownNum').textContent = 'GO';
      playSyncBeep(1760, 110);
      await new Promise((r) => setTimeout(r, 220));
      $('countdownOverlay').classList.add('hidden');
    }

    function startClock(el) {
      recStartAt = performance.now();
      clearInterval(timerHandle);
      el.classList.add('recording');
      timerHandle = setInterval(() => {
        const sec = (performance.now() - recStartAt) / 1000;
        const m = String(Math.floor(sec / 60)).padStart(2, '0');
        const s = (sec % 60).toFixed(1).padStart(4, '0');
        el.textContent = m + ':' + s;
      }, 100);
    }

    function stopClock(el) {
      clearInterval(timerHandle);
      el.classList.remove('recording');
    }

    function connectWs() {
      const wsQuery = pairingToken ? '?token=' + encodeURIComponent(pairingToken) : '';
      ws = new WebSocket(wsProto + '//' + location.host + '/ws' + wsQuery);
      ws.onopen = () => {
        $('wsDot').classList.add('ok');
        $('wsText').textContent = '已连电脑';
        ws.send(JSON.stringify({ type: 'hello', client: 'iphone', userAgent: navigator.userAgent }));
      };
      ws.onclose = () => {
        $('wsDot').classList.remove('ok');
        $('wsText').textContent = '重连中...';
        setTimeout(connectWs, 1500);
      };
      ws.onmessage = async (ev) => {
        let msg;
        try { msg = JSON.parse(ev.data); } catch { return; }
        if (msg.type === 'sync_start') {
          if (msg.countdownSec > 0) await runCountdown(msg.countdownSec);
          isRemoteRecording = true;
          updateRemoteBtn();
          startClock($('remoteTimer'));
          if (camStream && (!mediaRecorder || mediaRecorder.state !== 'recording')) {
            startWebCamRecording();
          }
        } else if (msg.type === 'sync_stop') {
          isRemoteRecording = false;
          updateRemoteBtn();
          stopClock($('remoteTimer'));
          if (mediaRecorder && mediaRecorder.state === 'recording') {
            mediaRecorder.stop();
          }
        }
      };
    }

    function updateRemoteBtn() {
      const btn = $('btnRemoteToggle');
      if (isRemoteRecording) {
        btn.classList.add('recording');
        btn.textContent = '停止 Studio One 录音';
      } else {
        btn.classList.remove('recording');
        btn.textContent = '开始联动 Studio One 录音';
      }
    }

    $('btnRemoteToggle').onclick = () => {
      if (!ws || ws.readyState !== 1) {
        $('uploadStatus').textContent = '未连接到电脑，请确认在同一 Wi-Fi';
        $('uploadStatus').className = 'status-line err';
        return;
      }
      if (!isRemoteRecording) {
        ws.send(JSON.stringify({ type: 'mobile_request_start' }));
      } else {
        ws.send(JSON.stringify({ type: 'mobile_request_stop' }));
      }
    };

    // Native 4K Camera capture & Photos library upload
    $('btnShootNative').onclick = () => $('fileCapture').click();
    $('btnPickLibrary').onclick = () => $('fileLibrary').click();

    function uploadVideoFile(file, statusEl) {
      if (!file) return;
      const wrap = $('uploadWrap');
      const bar = $('uploadBar');
      wrap.classList.remove('hidden');
      bar.style.width = '0%';
      statusEl.className = 'status-line';
      statusEl.textContent = '正在回传 ' + file.name + ' (' + (file.size / 1048576).toFixed(1) + ' MB)...';

      const form = new FormData();
      form.append('video', file, file.name || ('iphone_' + Date.now() + '.mp4'));

      const xhr = new XMLHttpRequest();
      const started = performance.now();
      xhr.open('POST', '/api/upload-video');
      if (pairingToken) {
        xhr.setRequestHeader('X-ToneSync-Token', pairingToken);
      }
      xhr.upload.onprogress = (e) => {
        if (e.lengthComputable) {
          const pct = Math.round((e.loaded / e.total) * 100);
          bar.style.width = pct + '%';
          const elapsed = Math.max(0.1, (performance.now() - started) / 1000);
          const mbps = ((e.loaded / 1048576) / elapsed).toFixed(1);
          statusEl.textContent = '传输中 ' + pct + '% (' + mbps + ' MB/s)';
        }
      };
      xhr.onload = () => {
        if (xhr.status >= 200 && xhr.status < 300) {
          bar.style.width = '100%';
          statusEl.className = 'status-line ok';
          statusEl.textContent = '回传完成！电脑端已自动导入并准备对轨。';
        } else {
          statusEl.className = 'status-line err';
          statusEl.textContent = '上传失败：HTTP ' + xhr.status;
        }
      };
      xhr.onerror = () => {
        statusEl.className = 'status-line err';
        statusEl.textContent = '网络传输中断，请检查局域网连接';
      };
      xhr.send(form);
    }

    $('fileCapture').onchange = (e) => {
      uploadVideoFile(e.target.files[0], $('uploadStatus'));
      e.target.value = '';
    };
    $('fileLibrary').onchange = (e) => {
      uploadVideoFile(e.target.files[0], $('uploadStatus'));
      e.target.value = '';
    };

    // WebCam HTTPS mode
    async function initWebCam() {
      if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
        $('webCamStatus').className = 'status-line err';
        $('webCamStatus').textContent = '当前页面不支持摄像头 API，请使用 HTTPS 模式';
        return;
      }
      if (camStream) {
        camStream.getTracks().forEach((t) => t.stop());
      }
      try {
        camStream = await navigator.mediaDevices.getUserMedia({
          video: { facingMode, width: { ideal: 1920 }, height: { ideal: 1080 }, frameRate: { ideal: 30 } },
          audio: true,
        });
        $('camPreview').srcObject = camStream;
        $('webCamStatus').className = 'status-line ok';
        $('webCamStatus').textContent = '摄像头已就绪，可一键同启同停';
      } catch (err) {
        $('webCamStatus').className = 'status-line err';
        $('webCamStatus').textContent = '无法打开摄像头：' + err.message;
      }
    }

    function startWebCamRecording() {
      if (!camStream) return;
      recordedChunks = [];
      const mimeTypes = ['video/mp4;codecs=avc1', 'video/mp4', 'video/webm;codecs=vp9,opus', 'video/webm'];
      const chosen = mimeTypes.find((m) => window.MediaRecorder && MediaRecorder.isTypeSupported(m)) || '';
      mediaRecorder = chosen ? new MediaRecorder(camStream, { mimeType: chosen }) : new MediaRecorder(camStream);
      mediaRecorder.ondataavailable = (ev) => {
        if (ev.data && ev.data.size > 0) recordedChunks.push(ev.data);
      };
      mediaRecorder.onstop = () => {
        stopClock($('webCamTimer'));
        $('btnSyncCamToggle').classList.remove('recording');
        $('btnSyncCamToggle').textContent = '一键同时录制（iPhone + Studio One）';
        const ext = (chosen.includes('mp4') ? 'mp4' : 'webm');
        const blob = new Blob(recordedChunks, { type: chosen || 'video/mp4' });
        const file = new File([blob], 'iphone_sync_' + Date.now() + '.' + ext, { type: blob.type });
        uploadVideoFile(file, $('webCamStatus'));
      };
      mediaRecorder.start(500);
      startClock($('webCamTimer'));
      $('btnSyncCamToggle').classList.add('recording');
      $('btnSyncCamToggle').textContent = '停止录制并自动回传对轨';
    }

    if ($('btnStartCam')) {
      $('btnStartCam').onclick = initWebCam;
      $('btnFlipCam').onclick = () => {
        facingMode = facingMode === 'environment' ? 'user' : 'environment';
        initWebCam();
      };
      $('btnSyncCamToggle').onclick = async () => {
        if (!camStream) await initWebCam();
        if (!camStream) return;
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
