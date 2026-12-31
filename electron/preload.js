const { contextBridge, ipcRenderer, webUtils } = require('electron');

function getPathForFile(file) {
  if (!file) return '';
  if (webUtils && typeof webUtils.getPathForFile === 'function') {
    try {
      const resolved = webUtils.getPathForFile(file);
      if (resolved) return resolved;
    } catch {
      // Fall through to legacy File.path fallback if a non-native object is passed
    }
  }
  return typeof file.path === 'string' ? file.path : '';
}

contextBridge.exposeInMainWorld('toneSyncApi', {
  getPathForFile,
  getBootstrap: () => ipcRenderer.invoke('tonesync:bootstrap'),
  updateSettings: (patch) => ipcRenderer.invoke('tonesync:update-settings', patch),
  createTake: (name) => ipcRenderer.invoke('tonesync:create-take', name),
  selectTake: (takeId) => ipcRenderer.invoke('tonesync:select-take', takeId),
  renameTake: (takeId, name) => ipcRenderer.invoke('tonesync:rename-take', takeId, name),
  deleteTake: (takeId) => ipcRenderer.invoke('tonesync:delete-take', takeId),

  pickFile: (kind) => ipcRenderer.invoke('tonesync:pick-file', kind),
  pickDirectory: (title) => ipcRenderer.invoke('tonesync:pick-directory', title),
  revealPath: (filePath) => ipcRenderer.invoke('tonesync:reveal-path', filePath),

  attachVideo: (filePath, takeId) => ipcRenderer.invoke('tonesync:attach-video', filePath, takeId),
  attachRawAudio: (filePath, takeId) => ipcRenderer.invoke('tonesync:attach-raw-audio', filePath, takeId),
  attachProcessedAudio: (filePath, takeId, mode) =>
    ipcRenderer.invoke('tonesync:attach-processed-audio', filePath, takeId, mode),
  setActiveAudioSource: (takeId, mode) => ipcRenderer.invoke('tonesync:set-audio-source', takeId, mode),

  runAutoAlign: (takeId) => ipcRenderer.invoke('tonesync:auto-align', takeId),
  updateAlignment: (takeId, patch) => ipcRenderer.invoke('tonesync:update-alignment', takeId, patch),
  getWaveforms: (takeId) => ipcRenderer.invoke('tonesync:get-waveforms', takeId),

  updateFx: (takeId, fxPatch) => ipcRenderer.invoke('tonesync:update-fx', takeId, fxPatch),
  updateTrim: (takeId, trimPatch) => ipcRenderer.invoke('tonesync:update-trim', takeId, trimPatch),

  startSyncedRecording: () => ipcRenderer.invoke('tonesync:start-recording'),
  stopSyncedRecording: () => ipcRenderer.invoke('tonesync:stop-recording'),
  toggleSyncedRecording: () => ipcRenderer.invoke('tonesync:toggle-recording'),
  discardAndRestartRecording: (uploadId) => ipcRenderer.invoke('tonesync:discard-restart-recording', uploadId),
  refreshStudioOne: () => ipcRenderer.invoke('tonesync:refresh-studio-one'),

  listMidiPorts: () => ipcRenderer.invoke('tonesync:list-midi-ports'),
  listDeviceTokens: () => ipcRenderer.invoke('tonesync:list-device-tokens'),
  createDeviceToken: (opts) => ipcRenderer.invoke('tonesync:create-device-token', opts),
  revokeDeviceToken: (tokenId) => ipcRenderer.invoke('tonesync:revoke-device-token', tokenId),
  rotateLanPairingToken: () => ipcRenderer.invoke('tonesync:rotate-lan-token'),
  resetLocalCa: () => ipcRenderer.invoke('tonesync:reset-local-ca'),
  generateProxy: (takeId) => ipcRenderer.invoke('tonesync:generate-proxy', takeId),
  selectCandidateAudio: (takeId, candidatePath) =>
    ipcRenderer.invoke('tonesync:select-candidate-audio', takeId, candidatePath),
  importMediaBatch: (filePaths) => ipcRenderer.invoke('tonesync:import-media-batch', filePaths),
  probeExternalCamera: () => ipcRenderer.invoke('tonesync:probe-external-camera'),

  exportAlignedStems: (takeId, options) => ipcRenderer.invoke('tonesync:export-stems', takeId, options),
  exportFinalVideo: (takeId, options) => ipcRenderer.invoke('tonesync:export-video', takeId, options),

  onEvent: (handler) => {
    const wrapped = (_event, payload) => handler(payload);
    ipcRenderer.on('tonesync:event', wrapped);
    return () => ipcRenderer.removeListener('tonesync:event', wrapped);
  },
});
