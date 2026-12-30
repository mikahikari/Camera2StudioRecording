const { app, BrowserWindow, ipcMain, dialog, shell, session } = require('electron');
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { ToneSyncCore } = require('../server/appCore');
const { detectStudioOne } = require('../server/studioOne');
const {
  ALLOWED_AUDIO_SOURCE_MODES,
  isPlainObject,
  isUncPath,
  normalizePathForCompare,
  validateMediaFilePath,
  sanitizeSettingsPatch,
  sanitizeExportStemsOptions,
  sanitizeExportVideoOptions,
  sanitizeAlignmentPatch,
  resolveAllowedRevealPath,
  isTrustedRendererUrl,
  createLocalMediaRequestHandler,
} = require('../server/security');

const RENDERER_INDEX_PATH = path.resolve(__dirname, '..', 'renderer', 'index.html');
const APP_ICON_PATH = path.resolve(__dirname, '..', 'build', 'icon.png');

function resolveRuntimeBaseDir() {
  if (app.isPackaged) {
    return app.getPath('userData');
  }
  return path.join(__dirname, '..');
}

let mainWindow = null;
let core = null;
let mediaServer = null;
let mediaBaseUrl = '';
const mediaToken = crypto.randomBytes(32).toString('hex');

const trustedDirs = new Set();
const trustedIrFiles = new Set();

function recordTrustedDir(dirPath) {
  if (typeof dirPath === 'string' && dirPath.trim() && !isUncPath(dirPath)) {
    trustedDirs.add(normalizePathForCompare(dirPath));
  }
}

function recordTrustedIrFile(filePath) {
  if (typeof filePath === 'string' && filePath.trim() && !isUncPath(filePath)) {
    trustedIrFiles.add(normalizePathForCompare(filePath));
  }
}

function seedTrustedPathsFromCore() {
  if (!core) return;
  const state = core.store.getState();
  const settings = state?.settings || {};
  recordTrustedDir(core.exportsDir);
  recordTrustedDir(core.uploadsDir);
  recordTrustedDir(settings.exportDir);
  recordTrustedDir(settings.roundTripWatchDir);
  recordTrustedDir(settings.studioOneSongDir);
  for (const take of state?.takes || []) {
    if (take?.fx?.customIrPath) {
      recordTrustedIrFile(take.fx.customIrPath);
    }
  }
}

function assertTrustedSender(event) {
  const frameUrl = event?.senderFrame?.url;
  if (!isTrustedRendererUrl(frameUrl, RENDERER_INDEX_PATH)) {
    throw new Error('拒绝来自未受信任帧的 IPC 调用');
  }
  if (mainWindow && !mainWindow.isDestroyed() && event.sender !== mainWindow.webContents) {
    throw new Error('拒绝来自非主窗口的 IPC 调用');
  }
}

function handleTrustedIpc(channel, handler) {
  ipcMain.handle(channel, async (event, ...args) => {
    assertTrustedSender(event);
    return handler(event, ...args);
  });
}

function startLocalMediaServer() {
  return new Promise((resolve, reject) => {
    const handler = createLocalMediaRequestHandler({
      core,
      mediaToken,
      trustedIrFiles,
    });
    mediaServer = http.createServer(handler);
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

function assertStringOrNull(val, name) {
  if (val !== null && val !== undefined && typeof val !== 'string') {
    throw new Error(`${name} 必须是字符串`);
  }
}

function registerIpc() {
  handleTrustedIpc('tonesync:bootstrap', async () => {
    const snap = await core.getFullSnapshot();
    return { ...snap, mediaBaseUrl, mediaToken };
  });

  handleTrustedIpc('tonesync:update-settings', async (_ev, patch) => {
    const cleanPatch = sanitizeSettingsPatch(patch);
    for (const dirKey of ['studioOneSongDir', 'roundTripWatchDir', 'exportDir']) {
      if (Object.prototype.hasOwnProperty.call(cleanPatch, dirKey)) {
        const nextDir = cleanPatch[dirKey];
        if (nextDir && !trustedDirs.has(normalizePathForCompare(nextDir))) {
          throw new Error(`不允许未经原生目录选择框授权的路径: ${dirKey}`);
        }
      }
    }
    const snap = await core.updateSettings(cleanPatch);
    seedTrustedPathsFromCore();
    return { ...snap, mediaBaseUrl, mediaToken };
  });

  handleTrustedIpc('tonesync:create-take', async (_ev, name) => {
    assertStringOrNull(name, 'name');
    core.createTake(name);
    return { ...(await core.getFullSnapshot()), mediaBaseUrl, mediaToken };
  });

  handleTrustedIpc('tonesync:select-take', async (_ev, takeId) => {
    if (typeof takeId !== 'string' || !takeId) throw new Error('无效的 takeId');
    core.selectTake(takeId);
    return { ...(await core.getFullSnapshot()), mediaBaseUrl, mediaToken };
  });

  handleTrustedIpc('tonesync:rename-take', async (_ev, takeId, name) => {
    if (typeof takeId !== 'string' || !takeId.trim()) throw new Error('无效的 takeId');
    if (typeof name !== 'string') throw new Error('Take 名称必须是字符串');
    core.renameTake(takeId, name);
    return { ...(await core.getFullSnapshot()), mediaBaseUrl, mediaToken };
  });

  handleTrustedIpc('tonesync:delete-take', async (_ev, takeId) => {
    if (typeof takeId !== 'string' || !takeId) throw new Error('无效的 takeId');
    core.deleteTake(takeId);
    return { ...(await core.getFullSnapshot()), mediaBaseUrl, mediaToken };
  });

  handleTrustedIpc('tonesync:pick-file', async (_ev, kind) => {
    const filterMap = {
      video: [{ name: '视频文件', extensions: ['mov', 'mp4', 'm4v', 'webm', 'mkv'] }],
      audio: [{ name: '音频文件', extensions: ['wav', 'aif', 'aiff', 'flac', 'mp3', 'm4a'] }],
      ir: [{ name: '卷积混响 IR (.wav)', extensions: ['wav'] }],
    };
    if (!Object.prototype.hasOwnProperty.call(filterMap, kind)) {
      throw new Error(`不支持的文件选择类型: ${String(kind)}`);
    }
    const res = await dialog.showOpenDialog(mainWindow, {
      title: kind === 'video' ? '选择 iPhone 视频文件' : kind === 'ir' ? '选择混响脉冲响应 IR (.wav)' : '选择 Studio Pro / Studio One 音频 WAV',
      properties: ['openFile'],
      filters: filterMap[kind],
    });
    if (res.canceled || !res.filePaths[0]) return null;
    const chosen = res.filePaths[0];
    if (isUncPath(chosen)) {
      throw new Error('不支持选择 UNC 网络路径文件');
    }
    if (kind === 'ir') {
      recordTrustedIrFile(chosen);
    }
    return chosen;
  });

  handleTrustedIpc('tonesync:pick-directory', async (_ev, title) => {
    assertStringOrNull(title, 'title');
    const res = await dialog.showOpenDialog(mainWindow, {
      title: title || '选择文件夹',
      properties: ['openDirectory'],
    });
    if (res.canceled || !res.filePaths[0]) return null;
    const chosen = res.filePaths[0];
    if (isUncPath(chosen)) {
      throw new Error('不支持选择 UNC 网络目录');
    }
    recordTrustedDir(chosen);
    return chosen;
  });

  handleTrustedIpc('tonesync:reveal-path', async (_ev, targetPath) => {
    if (!targetPath) return false;
    const allowedRealPath = resolveAllowedRevealPath(core, targetPath, { trustedDirs });
    if (!allowedRealPath) return false;
    const st = fs.statSync(allowedRealPath);
    if (st.isDirectory()) {
      await shell.openPath(allowedRealPath);
    } else {
      shell.showItemInFolder(allowedRealPath);
    }
    return true;
  });

  handleTrustedIpc('tonesync:attach-video', async (_ev, filePath, takeId) => {
    assertStringOrNull(takeId, 'takeId');
    const safePath = validateMediaFilePath(filePath, 'video');
    await core.attachVideo(safePath, takeId);
    return { ...(await core.getFullSnapshot()), mediaBaseUrl, mediaToken };
  });

  handleTrustedIpc('tonesync:attach-raw-audio', async (_ev, filePath, takeId) => {
    assertStringOrNull(takeId, 'takeId');
    const safePath = validateMediaFilePath(filePath, 'audio');
    await core.attachRawAudio(safePath, takeId);
    return { ...(await core.getFullSnapshot()), mediaBaseUrl, mediaToken };
  });

  handleTrustedIpc('tonesync:attach-processed-audio', async (_ev, filePath, takeId, mode) => {
    assertStringOrNull(takeId, 'takeId');
    if (mode !== null && mode !== undefined && !ALLOWED_AUDIO_SOURCE_MODES.has(mode)) {
      throw new Error(`无效的音频源模式: ${String(mode)}`);
    }
    const safePath = validateMediaFilePath(filePath, 'audio');
    await core.attachProcessedAudio(safePath, takeId, mode);
    return { ...(await core.getFullSnapshot()), mediaBaseUrl, mediaToken };
  });

  handleTrustedIpc('tonesync:set-audio-source', async (_ev, takeId, mode) => {
    if (typeof takeId !== 'string' || !takeId) throw new Error('无效的 takeId');
    if (!ALLOWED_AUDIO_SOURCE_MODES.has(mode)) throw new Error(`无效的音频源模式: ${String(mode)}`);
    core.setActiveAudioSource(takeId, mode);
    return { ...(await core.getFullSnapshot()), mediaBaseUrl, mediaToken };
  });

  handleTrustedIpc('tonesync:auto-align', async (_ev, takeId) => {
    assertStringOrNull(takeId, 'takeId');
    await core.runAutoAlign(takeId);
    const snap = await core.getFullSnapshot();
    const waveforms = await core.getTakeWaveforms(snap.activeTakeId);
    return { ...snap, waveforms, mediaBaseUrl, mediaToken };
  });

  handleTrustedIpc('tonesync:update-alignment', async (_ev, takeId, patch) => {
    if (typeof takeId !== 'string' || !takeId.trim()) throw new Error('无效的 takeId');
    const cleanPatch = sanitizeAlignmentPatch(patch);
    core.updateAlignment(takeId, cleanPatch);
    return { ...(await core.getFullSnapshot()), mediaBaseUrl, mediaToken };
  });

  handleTrustedIpc('tonesync:get-waveforms', async (_ev, takeId) => {
    assertStringOrNull(takeId, 'takeId');
    return core.getTakeWaveforms(takeId);
  });

  handleTrustedIpc('tonesync:update-fx', async (_ev, takeId, fxPatch) => {
    if (typeof takeId !== 'string' || !takeId) throw new Error('无效的 takeId');
    if (!isPlainObject(fxPatch)) throw new Error('效果器参数必须是普通对象');
    if (
      Object.prototype.hasOwnProperty.call(fxPatch, 'customIrPath') &&
      fxPatch.customIrPath !== null &&
      fxPatch.customIrPath !== ''
    ) {
      const safeIr = validateMediaFilePath(fxPatch.customIrPath, 'ir');
      if (!trustedIrFiles.has(normalizePathForCompare(safeIr))) {
        throw new Error('自定义 IR 必须通过系统文件选择框授权');
      }
    }
    core.updateFx(takeId, fxPatch);
    return { ...(await core.getFullSnapshot()), mediaBaseUrl, mediaToken };
  });

  handleTrustedIpc('tonesync:update-trim', async (_ev, takeId, trimPatch) => {
    if (typeof takeId !== 'string' || !takeId) throw new Error('无效的 takeId');
    if (!isPlainObject(trimPatch)) throw new Error('裁切参数必须是普通对象');
    core.updateTrim(takeId, trimPatch);
    return { ...(await core.getFullSnapshot()), mediaBaseUrl, mediaToken };
  });

  handleTrustedIpc('tonesync:start-recording', async () => {
    return core.startSyncedRecording('desktop');
  });

  handleTrustedIpc('tonesync:stop-recording', async () => {
    return core.stopSyncedRecording('desktop');
  });

  handleTrustedIpc('tonesync:refresh-studio-one', async () => {
    core.studioOneStatus = await detectStudioOne();
    return { ...(await core.getFullSnapshot()), mediaBaseUrl, mediaToken };
  });

  handleTrustedIpc('tonesync:export-stems', async (_ev, takeId, options) => {
    if (typeof takeId !== 'string' || !takeId) throw new Error('无效的 takeId');
    const cleanOptions = sanitizeExportStemsOptions(options);
    const res = await core.exportAlignedStems(takeId, cleanOptions);
    const snap = await core.getFullSnapshot();
    return { bundle: res.bundle, snapshot: { ...snap, mediaBaseUrl, mediaToken } };
  });

  handleTrustedIpc('tonesync:export-video', async (_ev, takeId, options) => {
    if (typeof takeId !== 'string' || !takeId) throw new Error('无效的 takeId');
    const cleanOptions = sanitizeExportVideoOptions(options);
    const res = await core.exportFinalVideo(takeId, cleanOptions, (pct) => {
      sendToRenderer({ type: 'export-progress', progress: pct });
    });
    const snap = await core.getFullSnapshot();
    return { exportRecord: res.exportRecord, snapshot: { ...snap, mediaBaseUrl, mediaToken } };
  });
}

async function createWindow() {
  const windowOpts = {
    width: 1420,
    height: 900,
    minWidth: 1120,
    minHeight: 720,
    backgroundColor: '#121316',
    title: 'Camera2StudioRecording — 电吉他音画同录与毫秒对轨工作站',
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  };
  if (fs.existsSync(APP_ICON_PATH)) {
    windowOpts.icon = APP_ICON_PATH;
  }
  mainWindow = new BrowserWindow(windowOpts);

  mainWindow.webContents.on('will-navigate', (event, navigationUrl) => {
    if (!isTrustedRendererUrl(navigationUrl, RENDERER_INDEX_PATH)) {
      event.preventDefault();
    }
  });

  mainWindow.webContents.on('will-redirect', (event, navigationUrl) => {
    if (!isTrustedRendererUrl(navigationUrl, RENDERER_INDEX_PATH)) {
      event.preventDefault();
    }
  });

  mainWindow.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));

  await mainWindow.loadFile(RENDERER_INDEX_PATH);
}

const enforceSingleInstance = app.isPackaged && !process.env.TONESYNC_ALLOW_MULTI_INSTANCE;
const gotLock = enforceSingleInstance ? app.requestSingleInstanceLock() : true;
if (!gotLock) {
  app.quit();
} else {
  if (enforceSingleInstance) {
    app.on('second-instance', () => {
      if (mainWindow && !mainWindow.isDestroyed()) {
        if (mainWindow.isMinimized()) mainWindow.restore();
        mainWindow.focus();
      }
    });
  }

  app.whenReady().then(async () => {
    session.defaultSession.setPermissionRequestHandler((_webContents, _permission, callback) => {
      callback(false);
    });
    session.defaultSession.setPermissionCheckHandler(() => false);

    core = new ToneSyncCore({ baseDir: resolveRuntimeBaseDir() });
    await startLocalMediaServer();
    await core.init();
    seedTrustedPathsFromCore();
    core.on('event', (ev) => sendToRenderer(ev));
    registerIpc();
    await createWindow();

    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) createWindow();
    });
  });
}

app.on('before-quit', async () => {
  if (core) await core.shutdown();
  if (mediaServer) {
    try {
      if (typeof mediaServer.closeIdleConnections === 'function') mediaServer.closeIdleConnections();
      if (typeof mediaServer.closeAllConnections === 'function') mediaServer.closeAllConnections();
      mediaServer.close();
    } catch {}
  }
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});
