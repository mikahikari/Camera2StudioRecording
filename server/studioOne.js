const { execFile } = require('child_process');
const EventEmitter = require('events');
const fs = require('fs');
const path = require('path');

const AUDIO_EXTS = new Set(['.wav', '.aif', '.aiff', '.flac', '.mp3', '.m4a']);

// Virtual key codes for Windows SendInput / keybd_event
const HOTKEY_MAP = Object.freeze({
  numpad_multiply: Object.freeze({ label: '小键盘 * (默认录音)', vk: 0x6a, ctrl: false }),
  space: Object.freeze({ label: '空格 Space (停止/播放)', vk: 0x20, ctrl: false }),
  numpad_0: Object.freeze({ label: '小键盘 0 (停止)', vk: 0x60, ctrl: false }),
  r: Object.freeze({ label: 'R 键', vk: 0x52, ctrl: false }),
  ctrl_r: Object.freeze({ label: 'Ctrl + R', vk: 0x52, ctrl: true }),
});

function isValidHotkeyId(hotkeyId) {
  return typeof hotkeyId === 'string' && Object.prototype.hasOwnProperty.call(HOTKEY_MAP, hotkeyId);
}

function runPowerShell(script, timeoutMs = 6000) {
  return new Promise((resolve, reject) => {
    execFile(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-Command', script],
      { timeout: timeoutMs, windowsHide: true },
      (err, stdout, stderr) => {
        if (err) {
          reject(new Error(stderr?.trim() || err.message));
          return;
        }
        resolve({ stdout: stdout.trim(), stderr: stderr.trim() });
      }
    );
  });
}

async function detectStudioOne() {
  const ps = `
    $procs = Get-Process -ErrorAction SilentlyContinue | Where-Object { $_.ProcessName -match '^Studio One' }
    if ($procs) {
      $p = $procs | Select-Object -First 1
      [PSCustomObject]@{
        running = $true
        pid = $p.Id
        processName = $p.ProcessName
        windowTitle = $p.MainWindowTitle
      } | ConvertTo-Json -Compress
    } else {
      '{"running":false}'
    }
  `;
  try {
    const { stdout } = await runPowerShell(ps);
    return JSON.parse(stdout || '{"running":false}');
  } catch (err) {
    return { running: false, error: err.message };
  }
}

function buildTriggerHotkeyScript(hotkeyId) {
  if (!isValidHotkeyId(hotkeyId)) {
    throw new Error(`无效的 Studio One 快捷键 ID: ${String(hotkeyId)}`);
  }
  const safeHotkeyId = Object.keys(HOTKEY_MAP).find((k) => k === hotkeyId);
  const spec = HOTKEY_MAP[safeHotkeyId];
  if (!spec || !Number.isInteger(spec.vk) || typeof spec.ctrl !== 'boolean') {
    throw new Error(`无效的快捷键映射: ${safeHotkeyId}`);
  }
  const script = `
    Add-Type -TypeDefinition @"
    using System;
    using System.Runtime.InteropServices;
    public class ToneSyncWin32 {
      [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);
      [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);
      [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr hWnd);
      [DllImport("user32.dll")] public static extern void keybd_event(byte bVk, byte bScan, uint dwFlags, UIntPtr dwExtraInfo);
      public const uint KEYEVENTF_KEYUP = 0x0002;
    }
"@
    $proc = Get-Process -ErrorAction SilentlyContinue | Where-Object { $_.ProcessName -match '^Studio One' -and $_.MainWindowHandle -ne 0 } | Select-Object -First 1
    if (-not $proc) {
      '{"ok":false,"reason":"not_running","message":"未检测到正在运行的 Studio One Pro 窗口"}'
      exit 0
    }
    $hwnd = $proc.MainWindowHandle
    if ([ToneSyncWin32]::IsIconic($hwnd)) {
      [ToneSyncWin32]::ShowWindow($hwnd, 9) | Out-Null
    }
    [ToneSyncWin32]::SetForegroundWindow($hwnd) | Out-Null
    Start-Sleep -Milliseconds 90
    ${spec.ctrl ? '[ToneSyncWin32]::keybd_event(0x11, 0, 0, [UIntPtr]::Zero)' : ''}
    [ToneSyncWin32]::keybd_event(${spec.vk}, 0, 0, [UIntPtr]::Zero)
    Start-Sleep -Milliseconds 40
    [ToneSyncWin32]::keybd_event(${spec.vk}, 0, [ToneSyncWin32]::KEYEVENTF_KEYUP, [UIntPtr]::Zero)
    ${spec.ctrl ? '[ToneSyncWin32]::keybd_event(0x11, 0, [ToneSyncWin32]::KEYEVENTF_KEYUP, [UIntPtr]::Zero)' : ''}
    [PSCustomObject]@{
      ok = $true
      pid = $proc.Id
      windowTitle = $proc.MainWindowTitle
    } | ConvertTo-Json -Compress
  `;
  return { safeHotkeyId, script };
}

async function triggerStudioOneHotkey(hotkeyId = 'numpad_multiply') {
  if (!isValidHotkeyId(hotkeyId)) {
    return {
      ok: false,
      reason: 'invalid_hotkey',
      message: '无效的 Studio One 快捷键配置',
    };
  }
  const { safeHotkeyId, script } = buildTriggerHotkeyScript(hotkeyId);
  try {
    const { stdout } = await runPowerShell(script, 7000);
    const parsed = JSON.parse(stdout || '{"ok":false,"message":"空响应"}');
    if (parsed && parsed.ok) {
      return { ...parsed, hotkey: safeHotkeyId };
    }
    return parsed;
  } catch (err) {
    return { ok: false, reason: 'error', message: `触发 Studio One 失败: ${err.message}` };
  }
}

/**
 * Resolves the effective Studio One audio watch folder (prefers `<songDir>/Media` when present).
 */
function resolveMediaFolder(songDir) {
  if (!songDir || !fs.existsSync(songDir)) return null;
  const mediaSub = path.join(songDir, 'Media');
  if (fs.existsSync(mediaSub) && fs.statSync(mediaSub).isDirectory()) {
    return mediaSub;
  }
  return songDir;
}

function listRecentAudioFiles(dirPath, limit = 25) {
  const effective = resolveMediaFolder(dirPath);
  if (!effective || !fs.existsSync(effective)) return [];
  const entries = fs.readdirSync(effective, { withFileTypes: true });
  const files = [];
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    const ext = path.extname(entry.name).toLowerCase();
    if (!AUDIO_EXTS.has(ext)) continue;
    const fullPath = path.join(effective, entry.name);
    try {
      const st = fs.statSync(fullPath);
      if (st.size < 1024) continue;
      files.push({
        path: fullPath,
        fileName: entry.name,
        sizeBytes: st.size,
        mtimeMs: st.mtimeMs,
      });
    } catch {
      // Ignore transient locked files
    }
  }
  files.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return files.slice(0, limit);
}

/**
 * Watches a Studio One Song `Media/` folder AND a Round-Trip Processed Audio folder.
 * Uses file-size/mtime stability verification so Studio One finishes flushing its WAV header
 * before ToneSync Studio grabs the file.
 */
class DirectoryAudioWatcher extends EventEmitter {
  constructor() {
    super();
    this.rawDir = null;
    this.roundTripDir = null;
    this.knownRaw = new Map();
    this.knownRoundTrip = new Map();
    this.pending = new Map(); // filePath -> { kind, size, mtimeMs, stableCount }
    this.timer = null;
  }

  configure({ songDir, roundTripDir }) {
    const nextRaw = resolveMediaFolder(songDir);
    const nextRt = roundTripDir && fs.existsSync(roundTripDir) ? roundTripDir : null;

    if (nextRaw !== this.rawDir) {
      this.rawDir = nextRaw;
      this.knownRaw = this._snapshotDir(nextRaw);
    }
    if (nextRt !== this.roundTripDir) {
      this.roundTripDir = nextRt;
      this.knownRoundTrip = this._snapshotDir(nextRt);
    }
    this._ensureTimer();
  }

  _snapshotDir(dirPath) {
    const map = new Map();
    if (!dirPath || !fs.existsSync(dirPath)) return map;
    for (const f of listRecentAudioFiles(dirPath, 500)) {
      map.set(f.path, { size: f.sizeBytes, mtimeMs: f.mtimeMs });
    }
    return map;
  }

  _ensureTimer() {
    if (this.timer) return;
    this.timer = setInterval(() => this._poll(), 700);
    if (this.timer.unref) this.timer.unref();
  }

  _poll() {
    if (this.rawDir && fs.existsSync(this.rawDir)) {
      this._scanFolder(this.rawDir, this.knownRaw, 'raw');
    }
    if (this.roundTripDir && fs.existsSync(this.roundTripDir)) {
      this._scanFolder(this.roundTripDir, this.knownRoundTrip, 'roundtrip');
    }
    this._checkPending();
  }

  _scanFolder(dirPath, knownMap, kind) {
    let entries;
    try {
      entries = fs.readdirSync(dirPath, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (!entry.isFile()) continue;
      const ext = path.extname(entry.name).toLowerCase();
      if (!AUDIO_EXTS.has(ext)) continue;
      const fullPath = path.join(dirPath, entry.name);
      let st;
      try {
        st = fs.statSync(fullPath);
      } catch {
        continue;
      }
      if (st.size < 1024) continue;

      const prev = knownMap.get(fullPath);
      if (!prev || prev.size !== st.size || prev.mtimeMs !== st.mtimeMs) {
        if (!this.pending.has(fullPath)) {
          this.pending.set(fullPath, {
            kind,
            size: st.size,
            mtimeMs: st.mtimeMs,
            stableCount: 0,
          });
        }
      }
    }
  }

  _checkPending() {
    for (const [fullPath, info] of Array.from(this.pending.entries())) {
      let st;
      try {
        st = fs.statSync(fullPath);
      } catch {
        this.pending.delete(fullPath);
        continue;
      }
      if (st.size === info.size && st.mtimeMs === info.mtimeMs && st.size >= 1024) {
        info.stableCount += 1;
        if (info.stableCount >= 2) {
          this.pending.delete(fullPath);
          const targetMap = info.kind === 'raw' ? this.knownRaw : this.knownRoundTrip;
          targetMap.set(fullPath, { size: st.size, mtimeMs: st.mtimeMs });
          this.emit(info.kind === 'raw' ? 'new-raw-audio' : 'new-processed-audio', {
            path: fullPath,
            fileName: path.basename(fullPath),
            sizeBytes: st.size,
            mtimeMs: st.mtimeMs,
          });
        }
      } else {
        info.size = st.size;
        info.mtimeMs = st.mtimeMs;
        info.stableCount = 0;
      }
    }
  }

  stop() {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }
}

module.exports = {
  HOTKEY_MAP,
  isValidHotkeyId,
  buildTriggerHotkeyScript,
  detectStudioOne,
  triggerStudioOneHotkey,
  resolveMediaFolder,
  listRecentAudioFiles,
  DirectoryAudioWatcher,
};
