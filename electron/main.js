const { app, BrowserWindow, ipcMain, dialog, shell } = require('electron');
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { ToneSyncCore } = require('../server/appCore');
const { detectStudioOne } = require('../server/studioOne');

let mainWindow = null;
let core = null;
let mediaServer = null;
let mediaBaseUrl = '';
const mediaToken = crypto.randomBytes(16).toString('hex');

const MIME_MAP = {
  '.mp4': 'video/mp4',
  '.mov': 'video/quicktime',
  '.m4v': 'video/mp4',
  '.webm': 'video/webm',
  '.mkv': 'video/x-matroska',
  '.wav': 'audio/wav',
  '.aif': 'audio/aiff',
  '.aiff': 'audio/aiff',
  '.flac': 'audio/flac',
  '.mp3': 'audio/mpeg',
  '.m4a': 'audio/mp4',
};

function parseQueryNumber(raw) {
  if (raw === null || raw === '') return undefined;
  const n = Number(raw);
  return Number.isFinite(n) ? n : undefined;
}

function startLocalMediaServer() {
  return new Promise((resolve, reject) => {
    mediaServer = http.createServer(async (req, res) => {
      try {
        const urlObj = new URL(req.url, 'http://127.0.0.1');
        if (urlObj.searchParams.get('token') !== mediaToken) {
          res.writeHead(403);
          res.end('Forbidden');
          return;
        }

        let targetPath = null;
        if (urlObj.pathname === '/media') {
          targetPath = urlObj.searchParams.get('path');
        } else if (urlObj.pathname === '/reverb-ir') {
          const presetId = urlObj.searchParams.get('preset') || 'plate';
          const decaySec = parseQueryNumber(urlObj.searchParams.get('decay'));
          const preDelayMs = parseQueryNumber(urlObj.searchParams.get('preDelay'));
          const customIrPath = urlObj.searchParams.get('customPath') || null;
          targetPath = await core.getReverbIrFileAsync({ presetId, decaySec, preDelayMs, customIrPath });
        }

        if (!targetPath || !fs.existsSync(targetPath)) {
          res.writeHead(404);
          res.end('Not found');
          return;
        }

        const stat = fs.statSync(targetPath);
        const ext = path.extname(targetPath).toLowerCase();
        const contentType = MIME_MAP[ext] || 'application/octet-stream';
        const range = req.headers.range;

        if (range) {
          const match = /bytes=(\d*)-(\d*)/.exec(range);
          const start = match && match[1] ? parseInt(match[1], 10) : 0;
          const end = match && match[2] ? Math.min(parseInt(match[2], 10), stat.size - 1) : stat.size - 1;
          if (start >= stat.size || start > end) {
            res.writeHead(416, { 'Content-Range': `bytes */${stat.size}` });
            res.end();
            return;
          }
          res.writeHead(206, {
            'Content-Range': `bytes ${start}-${end}/${stat.size}`,
            'Accept-Ranges': 'bytes',
            'Content-Length': end - start + 1,
            'Content-Type': contentType,
            'Cache-Control': 'no-cache',
            'Access-Control-Allow-Origin': '*',
          });
          fs.createReadStream(targetPath, { start, end }).pipe(res);
        } else {
          res.writeHead(200, {
            'Content-Length': stat.size,
            'Accept-Ranges': 'bytes',
            'Content-Type': contentType,
            'Cache-Control': 'no-cache',
            'Access-Control-Allow-Origin': '*',
          });
          fs.createReadStream(targetPath).pipe(res);
        }
      } catch (err) {
        res.writeHead(500);
        res.end(err.message);
      }
    });

    mediaServer.on('error', reject);
    mediaServer.listen(0, '127.0.0.1', () => {
      const { port } = mediaServer.address();
      mediaBaseUrl = `http://127.0.0.1:${port}`;
      resolve(mediaBaseUrl);
    });
  });
}

function sendToRenderer(payload) {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('tonesync:event', payload);
  }
}

function registerIpc() {
  ipcMain.handle('tonesync:bootstrap', async () => {
    const snap = await core.getFullSnapshot();
    return { ...snap, mediaBaseUrl, mediaToken };
  });

  ipcMain.handle('tonesync:update-settings', async (_ev, patch) => {
    const snap = await core.updateSettings(patch);
    return { ...snap, mediaBaseUrl, mediaToken };
  });

  ipcMain.handle('tonesync:create-take', async (_ev, name) => {
    core.createTake(name);
    return { ...(await core.getFullSnapshot()), mediaBaseUrl, mediaToken };
  });

  ipcMain.handle('tonesync:select-take', async (_ev, takeId) => {
    core.selectTake(takeId);
    return { ...(await core.getFullSnapshot()), mediaBaseUrl, mediaToken };
  });

  ipcMain.handle('tonesync:rename-take', async (_ev, takeId, name) => {
    core.renameTake(takeId, name);
    return { ...(await core.getFullSnapshot()), mediaBaseUrl, mediaToken };
  });

  ipcMain.handle('tonesync:delete-take', async (_ev, takeId) => {
    core.deleteTake(takeId);
    return { ...(await core.getFullSnapshot()), mediaBaseUrl, mediaToken };
  });

  ipcMain.handle('tonesync:pick-file', async (_ev, kind) => {
    const filterMap = {
      video: [{ name: '视频文件', extensions: ['mov', 'mp4', 'm4v', 'webm', 'mkv'] }],
      audio: [{ name: '音频文件', extensions: ['wav', 'aif', 'aiff', 'flac', 'mp3', 'm4a'] }],
      ir: [{ name: '卷积混响 IR (.wav)', extensions: ['wav'] }],
    };
    const res = await dialog.showOpenDialog(mainWindow, {
      title: kind === 'video' ? '选择 iPhone 视频文件' : kind === 'ir' ? '选择混响脉冲响应 IR (.wav)' : '选择 Studio One 音频 WAV',
      properties: ['openFile'],
      filters: filterMap[kind] || [{ name: '所有文件', extensions: ['*'] }],
    });
    if (res.canceled || !res.filePaths[0]) return null;
    return res.filePaths[0];
  });

  ipcMain.handle('tonesync:pick-directory', async (_ev, title) => {
    const res = await dialog.showOpenDialog(mainWindow, {
      title: title || '选择文件夹',
      properties: ['openDirectory'],
    });
    if (res.canceled || !res.filePaths[0]) return null;
    return res.filePaths[0];
  });

  ipcMain.handle('tonesync:reveal-path', async (_ev, targetPath) => {
    if (!targetPath) return false;
    if (fs.existsSync(targetPath)) {
      const st = fs.statSync(targetPath);
      if (st.isDirectory()) {
        await shell.openPath(targetPath);
      } else {
        shell.showItemInFolder(targetPath);
      }
      return true;
    }
    return false;
  });

  ipcMain.handle('tonesync:attach-video', async (_ev, filePath, takeId) => {
    await core.attachVideo(filePath, takeId);
    return { ...(await core.getFullSnapshot()), mediaBaseUrl, mediaToken };
  });

  ipcMain.handle('tonesync:attach-raw-audio', async (_ev, filePath, takeId) => {
    await core.attachRawAudio(filePath, takeId);
    return { ...(await core.getFullSnapshot()), mediaBaseUrl, mediaToken };
  });

  ipcMain.handle('tonesync:attach-processed-audio', async (_ev, filePath, takeId, mode) => {
    await core.attachProcessedAudio(filePath, takeId, mode);
    return { ...(await core.getFullSnapshot()), mediaBaseUrl, mediaToken };
  });

  ipcMain.handle('tonesync:set-audio-source', async (_ev, takeId, mode) => {
    core.setActiveAudioSource(takeId, mode);
    return { ...(await core.getFullSnapshot()), mediaBaseUrl, mediaToken };
  });

  ipcMain.handle('tonesync:auto-align', async (_ev, takeId) => {
    await core.runAutoAlign(takeId);
    const snap = await core.getFullSnapshot();
    const waveforms = await core.getTakeWaveforms(snap.activeTakeId);
    return { ...snap, waveforms, mediaBaseUrl, mediaToken };
  });

  ipcMain.handle('tonesync:update-alignment', async (_ev, takeId, patch) => {
    core.updateAlignment(takeId, patch);
    return { ...(await core.getFullSnapshot()), mediaBaseUrl, mediaToken };
  });

  ipcMain.handle('tonesync:get-waveforms', async (_ev, takeId) => {
    return core.getTakeWaveforms(takeId);
  });

  ipcMain.handle('tonesync:update-fx', async (_ev, takeId, fxPatch) => {
    core.updateFx(takeId, fxPatch);
    return { ...(await core.getFullSnapshot()), mediaBaseUrl, mediaToken };
  });

  ipcMain.handle('tonesync:update-trim', async (_ev, takeId, trimPatch) => {
    core.updateTrim(takeId, trimPatch);
    return { ...(await core.getFullSnapshot()), mediaBaseUrl, mediaToken };
  });

  ipcMain.handle('tonesync:start-recording', async () => {
    return core.startSyncedRecording('desktop');
  });

  ipcMain.handle('tonesync:stop-recording', async () => {
    return core.stopSyncedRecording('desktop');
  });

  ipcMain.handle('tonesync:refresh-studio-one', async () => {
    core.studioOneStatus = await detectStudioOne();
    return { ...(await core.getFullSnapshot()), mediaBaseUrl, mediaToken };
  });

  ipcMain.handle('tonesync:export-stems', async (_ev, takeId, options) => {
    const res = await core.exportAlignedStems(takeId, options);
    const snap = await core.getFullSnapshot();
    return { bundle: res.bundle, snapshot: { ...snap, mediaBaseUrl, mediaToken } };
  });

  ipcMain.handle('tonesync:export-video', async (_ev, takeId, options) => {
    const res = await core.exportFinalVideo(takeId, options, (pct) => {
      sendToRenderer({ type: 'export-progress', progress: pct });
    });
    const snap = await core.getFullSnapshot();
    return { exportRecord: res.exportRecord, snapshot: { ...snap, mediaBaseUrl, mediaToken } };
  });
}

async function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1420,
    height: 900,
    minWidth: 1120,
    minHeight: 720,
    backgroundColor: '#121316',
    title: 'ToneSync Studio — 电吉他音画同录与毫秒对轨工作站',
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
    },
  });

  await mainWindow.loadFile(path.join(__dirname, '..', 'renderer', 'index.html'));
}

app.whenReady().then(async () => {
  core = new ToneSyncCore({ baseDir: path.join(__dirname, '..') });
  await startLocalMediaServer();
  await core.init();
  core.on('event', (ev) => sendToRenderer(ev));
  registerIpc();
  await createWindow();

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('before-quit', async () => {
  if (core) await core.shutdown();
  if (mediaServer) {
    try { mediaServer.close(); } catch {}
  }
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});
