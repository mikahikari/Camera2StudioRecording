const { execFile, spawn } = require('child_process');
const EventEmitter = require('events');
const fs = require('fs');
const path = require('path');

const AUDIO_EXTS = new Set(['.wav', '.aif', '.aiff', '.flac', '.mp3', '.m4a']);
const PS_LINE_PREFIX = '__TONESYNC_PS__:';
const DAW_PROCESS_REGEX_PS = '^Studio (?:Pro|One)(?:[\\s._-]|$)';
const DAW_PROCESS_PATTERN = /^Studio (?:Pro|One)(?:[\s._-]|$)/i;

function isSupportedDawProcessName(processName) {
  return DAW_PROCESS_PATTERN.test(String(processName || '').trim());
}

function getDawDisplayName(processName) {
  const name = String(processName || '').trim();
  if (/^Studio Pro(?:[\s._-]|$)/i.test(name)) return 'Studio Pro';
  if (/^Studio One(?:[\s._-]|$)/i.test(name)) return 'Studio One';
  return 'Studio Pro / Studio One';
}

// Virtual key codes for Windows SendInput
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

const UTF8_PREAMBLE = [
  "$ErrorActionPreference = 'Stop'",
  "$ProgressPreference = 'SilentlyContinue'",
  '$utf8NoBom = New-Object System.Text.UTF8Encoding($false)',
  '[Console]::InputEncoding = $utf8NoBom',
  '[Console]::OutputEncoding = $utf8NoBom',
  '$OutputEncoding = $utf8NoBom',
].join('\n');

const WIN32_CSHARP_SOURCE = `
using System;
using System.Runtime.InteropServices;
using System.Threading;

public class ToneSyncHotkeyResult {
  public bool Focused { get; set; }
  public uint SentInputs { get; set; }
  public ushort ScanCode { get; set; }
  public bool Extended { get; set; }
  public int LastError { get; set; }
  public long ForegroundHwnd { get; set; }
}

public class ToneSyncWin32 {
  [StructLayout(LayoutKind.Sequential)]
  public struct INPUT {
    public uint type;
    public INPUTUNION u;
  }

  [StructLayout(LayoutKind.Explicit)]
  public struct INPUTUNION {
    [FieldOffset(0)] public MOUSEINPUT mi;
    [FieldOffset(0)] public KEYBDINPUT ki;
    [FieldOffset(0)] public HARDWAREINPUT hi;
  }

  [StructLayout(LayoutKind.Sequential)]
  public struct MOUSEINPUT {
    public int dx;
    public int dy;
    public uint mouseData;
    public uint dwFlags;
    public uint time;
    public UIntPtr dwExtraInfo;
  }

  [StructLayout(LayoutKind.Sequential)]
  public struct KEYBDINPUT {
    public ushort wVk;
    public ushort wScan;
    public uint dwFlags;
    public uint time;
    public UIntPtr dwExtraInfo;
  }

  [StructLayout(LayoutKind.Sequential)]
  public struct HARDWAREINPUT {
    public uint uMsg;
    public ushort wParamL;
    public ushort wParamH;
  }

  public const uint INPUT_KEYBOARD = 1;
  public const uint KEYEVENTF_EXTENDEDKEY = 0x0001;
  public const uint KEYEVENTF_KEYUP = 0x0002;
  public const uint MAPVK_VK_TO_VSC = 0;
  public const uint MAPVK_VK_TO_VSC_EX = 4;
  public const int SW_SHOW = 5;
  public const int SW_RESTORE = 9;
  public const int ASFW_ANY = -1;
  public const ushort VK_CONTROL = 0x11;

  [DllImport("user32.dll")] public static extern bool IsWindow(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);
  [DllImport("user32.dll")] public static extern bool BringWindowToTop(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern IntPtr SetActiveWindow(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern bool AllowSetForegroundWindow(int dwProcessId);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint lpdwProcessId);
  [DllImport("user32.dll")] public static extern bool AttachThreadInput(uint idAttach, uint idAttachTo, bool fAttach);
  [DllImport("kernel32.dll")] public static extern uint GetCurrentThreadId();
  [DllImport("user32.dll")] public static extern uint MapVirtualKey(uint uCode, uint uMapType);
  [DllImport("user32.dll", SetLastError = true)] public static extern uint SendInput(uint nInputs, INPUT[] pInputs, int cbSize);

  public static int GetInputStructSize() {
    return Marshal.SizeOf(typeof(INPUT));
  }

  public static ushort GetScanCode(ushort vk, out bool extended) {
    uint ex = MapVirtualKey(vk, MAPVK_VK_TO_VSC_EX);
    uint prefix = ex & 0xFF00u;
    extended = (prefix == 0xE000u || prefix == 0xE100u);
    ushort scan = (ushort)(ex & 0xFFu);
    if (scan == 0) {
      scan = (ushort)(MapVirtualKey(vk, MAPVK_VK_TO_VSC) & 0xFFu);
    }
    return scan;
  }

  private static bool WaitForForeground(IntPtr hwnd, int maxMs) {
    int waited = 0;
    while (waited <= maxMs) {
      if (GetForegroundWindow() == hwnd) return true;
      if (waited >= maxMs) break;
      Thread.Sleep(20);
      waited += 20;
    }
    return GetForegroundWindow() == hwnd;
  }

  public static bool TryFocusWindow(IntPtr hwnd) {
    if (hwnd == IntPtr.Zero || !IsWindow(hwnd)) return false;
    if (IsIconic(hwnd)) {
      ShowWindow(hwnd, SW_RESTORE);
      Thread.Sleep(50);
    }
    if (GetForegroundWindow() == hwnd) return true;

    AllowSetForegroundWindow(ASFW_ANY);
    BringWindowToTop(hwnd);
    SetForegroundWindow(hwnd);
    if (WaitForForeground(hwnd, 80)) return true;

    IntPtr fg = GetForegroundWindow();
    uint curTid = GetCurrentThreadId();
    uint fgPid;
    uint fgTid = fg != IntPtr.Zero ? GetWindowThreadProcessId(fg, out fgPid) : 0;
    uint targetPid;
    uint targetTid = GetWindowThreadProcessId(hwnd, out targetPid);
    bool attachedFg = false;
    bool attachedTarget = false;
    try {
      if (fgTid != 0 && fgTid != curTid) {
        attachedFg = AttachThreadInput(curTid, fgTid, true);
      }
      if (targetTid != 0 && targetTid != curTid && targetTid != fgTid) {
        attachedTarget = AttachThreadInput(curTid, targetTid, true);
      }
      AllowSetForegroundWindow(ASFW_ANY);
      BringWindowToTop(hwnd);
      ShowWindow(hwnd, IsIconic(hwnd) ? SW_RESTORE : SW_SHOW);
      SetForegroundWindow(hwnd);
      SetActiveWindow(hwnd);
    } finally {
      if (attachedTarget) AttachThreadInput(curTid, targetTid, false);
      if (attachedFg) AttachThreadInput(curTid, fgTid, false);
    }
    return WaitForForeground(hwnd, 120);
  }

  private static INPUT BuildKeyInput(ushort vk, ushort scan, bool extended, bool keyUp) {
    INPUT input = new INPUT();
    input.type = INPUT_KEYBOARD;
    input.u.ki.wVk = vk;
    input.u.ki.wScan = scan;
    input.u.ki.dwFlags = (extended ? KEYEVENTF_EXTENDEDKEY : 0u) | (keyUp ? KEYEVENTF_KEYUP : 0u);
    input.u.ki.time = 0;
    input.u.ki.dwExtraInfo = UIntPtr.Zero;
    return input;
  }

  public static ToneSyncHotkeyResult FocusAndSendHotkey(IntPtr hwnd, ushort vk, bool withCtrl) {
    ToneSyncHotkeyResult res = new ToneSyncHotkeyResult();
    bool keyExt;
    ushort keyScan = GetScanCode(vk, out keyExt);
    res.ScanCode = keyScan;
    res.Extended = keyExt;

    if (!TryFocusWindow(hwnd)) {
      res.Focused = false;
      res.ForegroundHwnd = GetForegroundWindow().ToInt64();
      return res;
    }

    Thread.Sleep(50);
    IntPtr fgNow = GetForegroundWindow();
    if (fgNow != hwnd) {
      res.Focused = false;
      res.ForegroundHwnd = fgNow.ToInt64();
      return res;
    }

    res.Focused = true;
    res.ForegroundHwnd = fgNow.ToInt64();

    bool ctrlExt = false;
    ushort ctrlScan = withCtrl ? GetScanCode(VK_CONTROL, out ctrlExt) : (ushort)0;
    int cbSize = Marshal.SizeOf(typeof(INPUT));

    INPUT[] downs = withCtrl
      ? new INPUT[] {
          BuildKeyInput(VK_CONTROL, ctrlScan, ctrlExt, false),
          BuildKeyInput(vk, keyScan, keyExt, false),
        }
      : new INPUT[] {
          BuildKeyInput(vk, keyScan, keyExt, false),
        };

    uint sentDown = SendInput((uint)downs.Length, downs, cbSize);
    int downErr = sentDown != (uint)downs.Length ? Marshal.GetLastWin32Error() : 0;

    if (sentDown > 0) {
      Thread.Sleep(40);
      INPUT[] ups = withCtrl
        ? new INPUT[] {
            BuildKeyInput(vk, keyScan, keyExt, true),
            BuildKeyInput(VK_CONTROL, ctrlScan, ctrlExt, true),
          }
        : new INPUT[] {
            BuildKeyInput(vk, keyScan, keyExt, true),
          };
      uint sentUp = SendInput((uint)ups.Length, ups, cbSize);
      res.SentInputs = sentDown + sentUp;
      if (sentUp != (uint)ups.Length && downErr == 0) {
        downErr = Marshal.GetLastWin32Error();
      }
    } else {
      res.SentInputs = 0;
    }

    res.LastError = downErr;
    return res;
  }
}
`;

const WIN32_CSHARP_B64 = Buffer.from(WIN32_CSHARP_SOURCE, 'utf8').toString('base64');

function encodePowerShellCommand(script) {
  return Buffer.from(script, 'utf16le').toString('base64');
}

function runPowerShell(script, timeoutMs = 6000) {
  const fullScript = `${UTF8_PREAMBLE}\n${script}`;
  const encoded = encodePowerShellCommand(fullScript);
  return new Promise((resolve, reject) => {
    execFile(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-OutputFormat', 'Text', '-EncodedCommand', encoded],
      { timeout: timeoutMs, windowsHide: true, encoding: 'utf8', maxBuffer: 4 * 1024 * 1024 },
      (err, stdout, stderr) => {
        const cleanOut = String(stdout || '').replace(/^\uFEFF/, '').trim();
        const cleanErr = String(stderr || '').replace(/^\uFEFF/, '').trim();
        if (err) {
          reject(new Error(cleanErr || err.message));
          return;
        }
        resolve({ stdout: cleanOut, stderr: cleanErr });
      }
    );
  });
}

function buildWorkerScript() {
  return `${UTF8_PREAMBLE}
function Ensure-ToneSyncWin32($b64) {
  if (-not ('ToneSyncWin32' -as [type])) {
    if (-not $b64) { throw 'Missing Win32 C# source' }
    $src = [System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String([string]$b64))
    Add-Type -TypeDefinition $src -Language CSharp
  }
}
function Emit-ToneSyncResponse($obj) {
  $json = $obj | ConvertTo-Json -Compress -Depth 6
  [Console]::Out.WriteLine('${PS_LINE_PREFIX}' + $json)
  [Console]::Out.Flush()
}
while ($true) {
  $line = [Console]::In.ReadLine()
  if ($null -eq $line) { break }
  if ([string]::IsNullOrWhiteSpace($line)) { continue }
  $reqId = 0
  try {
    $req = $line | ConvertFrom-Json
    $reqId = $req.id
    $op = [string]$req.op
    if ($op -eq 'detect') {
      $proc = Get-Process -ErrorAction SilentlyContinue | Where-Object { $_.ProcessName -match '${DAW_PROCESS_REGEX_PS}' -and $_.MainWindowHandle -ne [IntPtr]::Zero } | Sort-Object { [string]::IsNullOrEmpty($_.MainWindowTitle) } | Select-Object -First 1
      if ($proc) {
        $dawName = if ($proc.ProcessName -match '^Studio Pro(?:[\\s._-]|$)') { 'Studio Pro' } else { 'Studio One' }
        Emit-ToneSyncResponse ([PSCustomObject]@{
          id = $reqId
          ok = $true
          data = [PSCustomObject]@{
            running = $true
            pid = $proc.Id
            processName = $proc.ProcessName
            dawName = $dawName
            windowTitle = $proc.MainWindowTitle
          }
        })
      } else {
        Emit-ToneSyncResponse ([PSCustomObject]@{
          id = $reqId
          ok = $true
          data = [PSCustomObject]@{ running = $false }
        })
      }
    } elseif ($op -eq 'warm') {
      Ensure-ToneSyncWin32 $req.csharpB64
      Emit-ToneSyncResponse ([PSCustomObject]@{
        id = $reqId
        ok = $true
        data = [PSCustomObject]@{
          warmed = $true
          inputStructSize = [ToneSyncWin32]::GetInputStructSize()
        }
      })
    } elseif ($op -eq 'probe_win32') {
      Ensure-ToneSyncWin32 $req.csharpB64
      $extOut = $false
      $scan = [ToneSyncWin32]::GetScanCode([UInt16]$req.vk, [ref]$extOut)
      Emit-ToneSyncResponse ([PSCustomObject]@{
        id = $reqId
        ok = $true
        data = [PSCustomObject]@{
          inputStructSize = [ToneSyncWin32]::GetInputStructSize()
          scanCode = [int]$scan
          extended = [bool]$extOut
        }
      })
    } elseif ($op -eq 'check_file_unlocked') {
      $targetPath = [string]$req.path
      try {
        $stream = [System.IO.File]::Open($targetPath, [System.IO.FileMode]::Open, [System.IO.FileAccess]::Read, [System.IO.FileShare]::Read)
        $stream.Close()
        $stream.Dispose()
        Emit-ToneSyncResponse ([PSCustomObject]@{
          id = $reqId
          ok = $true
          data = [PSCustomObject]@{ unlocked = $true }
        })
      } catch {
        Emit-ToneSyncResponse ([PSCustomObject]@{
          id = $reqId
          ok = $true
          data = [PSCustomObject]@{ unlocked = $false; reason = $_.Exception.Message }
        })
      }
    } elseif ($op -eq 'trigger') {
      Ensure-ToneSyncWin32 $req.csharpB64
      $hwnd = [IntPtr]::Zero
      $pidVal = 0
      $winTitle = ''
      $procName = ''
      $dawName = 'Studio Pro / Studio One'
      if ($null -ne $req.targetHwnd -and [Int64]$req.targetHwnd -ne 0) {
        $hwnd = [IntPtr][Int64]$req.targetHwnd
      } else {
        $proc = Get-Process -ErrorAction SilentlyContinue | Where-Object { $_.ProcessName -match '${DAW_PROCESS_REGEX_PS}' -and $_.MainWindowHandle -ne [IntPtr]::Zero } | Sort-Object { [string]::IsNullOrEmpty($_.MainWindowTitle) } | Select-Object -First 1
        if (-not $proc) {
          Emit-ToneSyncResponse ([PSCustomObject]@{
            id = $reqId
            ok = $true
            data = [PSCustomObject]@{
              ok = $false
              reason = 'not_running'
              message = '未检测到正在运行的 Studio Pro / Studio One 窗口'
            }
          })
          continue
        }
        $hwnd = $proc.MainWindowHandle
        $pidVal = $proc.Id
        $winTitle = $proc.MainWindowTitle
        $procName = $proc.ProcessName
        $dawName = if ($proc.ProcessName -match '^Studio Pro(?:[\\s._-]|$)') { 'Studio Pro' } else { 'Studio One' }
      }
      $res = [ToneSyncWin32]::FocusAndSendHotkey($hwnd, [UInt16]$req.vk, [bool]$req.ctrl)
      if (-not $res.Focused) {
        Emit-ToneSyncResponse ([PSCustomObject]@{
          id = $reqId
          ok = $true
          data = [PSCustomObject]@{
            ok = $false
            reason = 'focus_failed'
            pid = $pidVal
            processName = $procName
            dawName = $dawName
            windowTitle = $winTitle
            sentInputs = [int]$res.SentInputs
            message = ('无法将 ' + $dawName + ' 窗口切至前台（可能受 Windows 前台锁定或管理员权限隔离限制），已取消发送快捷键以避免误触其他窗口')
          }
        })
      } elseif ($res.SentInputs -eq 0) {
        Emit-ToneSyncResponse ([PSCustomObject]@{
          id = $reqId
          ok = $true
          data = [PSCustomObject]@{
            ok = $false
            reason = 'send_input_failed'
            pid = $pidVal
            processName = $procName
            dawName = $dawName
            windowTitle = $winTitle
            lastError = [int]$res.LastError
            message = ('向 ' + $dawName + ' 发送按键失败（可能受管理员权限 UIPI 隔离限制）')
          }
        })
      } else {
        Emit-ToneSyncResponse ([PSCustomObject]@{
          id = $reqId
          ok = $true
          data = [PSCustomObject]@{
            ok = $true
            pid = $pidVal
            processName = $procName
            dawName = $dawName
            windowTitle = $winTitle
            scanCode = [int]$res.ScanCode
            extended = [bool]$res.Extended
            sentInputs = [int]$res.SentInputs
          }
        })
      }
    } else {
      Emit-ToneSyncResponse ([PSCustomObject]@{ id = $reqId; ok = $false; error = ('Unknown op: ' + $op) })
    }
  } catch {
    Emit-ToneSyncResponse ([PSCustomObject]@{ id = $reqId; ok = $false; error = $_.Exception.Message })
  }
}
`;
}

class StudioOnePsWorker {
  constructor() {
    this.child = null;
    this.buffer = '';
    this.nextId = 1;
    this.pending = new Map();
    this._win32Sent = false;
    this._onProcessExit = () => this.dispose();
    this._exitHooked = false;
  }

  _ensureStarted() {
    if (this.child && !this.child.killed && this.child.exitCode === null) {
      return;
    }
    const encoded = encodePowerShellCommand(buildWorkerScript());
    const child = spawn(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-OutputFormat', 'Text', '-EncodedCommand', encoded],
      {
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'pipe'],
      }
    );
    this.child = child;
    this.buffer = '';
    this._win32Sent = false;

    if (!this._exitHooked) {
      this._exitHooked = true;
      process.once('exit', this._onProcessExit);
    }

    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      this.buffer += chunk;
      let idx;
      while ((idx = this.buffer.indexOf('\n')) !== -1) {
        const rawLine = this.buffer.slice(0, idx).replace(/\r$/, '').replace(/^\uFEFF/, '');
        this.buffer = this.buffer.slice(idx + 1);
        if (!rawLine.startsWith(PS_LINE_PREFIX)) continue;
        const jsonPart = rawLine.slice(PS_LINE_PREFIX.length);
        let msg;
        try {
          msg = JSON.parse(jsonPart);
        } catch {
          continue;
        }
        const entry = this.pending.get(msg.id);
        if (!entry) continue;
        clearTimeout(entry.timer);
        this.pending.delete(msg.id);
        this._updateRefState();
        if (msg.ok) {
          entry.resolve(msg.data);
        } else {
          entry.reject(new Error(msg.error || 'PowerShell worker error'));
        }
      }
    });

    child.stderr.on('data', () => {
      // Drain stderr to avoid pipe backpressure
    });

    const handleTermination = (reason) => {
      if (this.child === child) {
        this.child = null;
      }
      for (const [id, entry] of Array.from(this.pending.entries())) {
        clearTimeout(entry.timer);
        this.pending.delete(id);
        entry.reject(new Error(reason));
      }
    };

    child.on('error', (err) => handleTermination(`PowerShell worker error: ${err.message}`));
    child.on('exit', (code) => handleTermination(`PowerShell worker exited (${code})`));
    this._updateRefState();
  }

  _updateRefState() {
    const child = this.child;
    if (!child) return;
    const active = this.pending.size > 0;
    const method = active ? 'ref' : 'unref';
    if (typeof child[method] === 'function') child[method]();
    if (child.stdin && typeof child.stdin[method] === 'function') child.stdin[method]();
    if (child.stdout && typeof child.stdout[method] === 'function') child.stdout[method]();
    if (child.stderr && typeof child.stderr[method] === 'function') child.stderr[method]();
  }

  request(payload, timeoutMs = 8000) {
    if (process.platform !== 'win32') {
      return Promise.reject(new Error('Studio One Win32 仅支持 Windows'));
    }
    this._ensureStarted();
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (!this.pending.has(id)) return;
        this.pending.delete(id);
        this.dispose();
        reject(new Error('Studio One PowerShell 调用超时'));
      }, timeoutMs);
      if (timer.unref) timer.unref();
      this.pending.set(id, { resolve, reject, timer });
      this._updateRefState();
      try {
        const needsWin32 = payload.op === 'warm' || payload.op === 'trigger' || payload.op === 'probe_win32';
        const wire = needsWin32 && !this._win32Sent
          ? { ...payload, id, csharpB64: WIN32_CSHARP_B64 }
          : { ...payload, id };
        if (needsWin32) this._win32Sent = true;
        const line = JSON.stringify(wire) + '\n';
        this.child.stdin.write(line, 'utf8');
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(id);
        this._updateRefState();
        reject(err);
      }
    });
  }

  dispose() {
    const child = this.child;
    this.child = null;
    for (const [id, entry] of Array.from(this.pending.entries())) {
      clearTimeout(entry.timer);
      this.pending.delete(id);
      entry.reject(new Error('PowerShell worker disposed'));
    }
    if (child) {
      try {
        if (child.stdin && !child.stdin.destroyed) child.stdin.end();
      } catch {}
      try {
        if (!child.killed && child.exitCode === null) child.kill();
      } catch {}
    }
  }
}

const sharedPsWorker = new StudioOnePsWorker();

async function warmStudioOneHelper() {
  if (process.platform !== 'win32') return { warmed: false };
  try {
    return await sharedPsWorker.request({ op: 'warm' }, 12000);
  } catch {
    return { warmed: false };
  }
}

function shutdownStudioOneWorker() {
  sharedPsWorker.dispose();
}

async function probeWin32KeyMapping(vk = 0x6a) {
  return sharedPsWorker.request({ op: 'probe_win32', vk }, 12000);
}

async function detectStudioOne() {
  if (process.platform !== 'win32') {
    return { running: false };
  }
  try {
    const data = await sharedPsWorker.request({ op: 'detect' }, 6000);
    return data || { running: false };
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
    $src = [System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String('${WIN32_CSHARP_B64}'))
    if (-not ('ToneSyncWin32' -as [type])) {
      Add-Type -TypeDefinition $src -Language CSharp
    }
    $proc = Get-Process -ErrorAction SilentlyContinue | Where-Object { $_.ProcessName -match '${DAW_PROCESS_REGEX_PS}' -and $_.MainWindowHandle -ne [IntPtr]::Zero } | Sort-Object { [string]::IsNullOrEmpty($_.MainWindowTitle) } | Select-Object -First 1
    if (-not $proc) {
      [PSCustomObject]@{ ok = $false; reason = 'not_running'; message = '未检测到正在运行的 Studio Pro / Studio One 窗口' } | ConvertTo-Json -Compress
      exit 0
    }
    $dawName = if ($proc.ProcessName -match '^Studio Pro(?:[\\s._-]|$)') { 'Studio Pro' } else { 'Studio One' }
    $res = [ToneSyncWin32]::FocusAndSendHotkey($proc.MainWindowHandle, [UInt16]${spec.vk}, $${spec.ctrl ? 'true' : 'false'})
    if (-not $res.Focused) {
      [PSCustomObject]@{ ok = $false; reason = 'focus_failed'; pid = $proc.Id; processName = $proc.ProcessName; dawName = $dawName; windowTitle = $proc.MainWindowTitle; sentInputs = [int]$res.SentInputs; message = ('无法将 ' + $dawName + ' 窗口切至前台') } | ConvertTo-Json -Compress
      exit 0
    }
    [PSCustomObject]@{
      ok = ($res.SentInputs -gt 0)
      pid = $proc.Id
      processName = $proc.ProcessName
      dawName = $dawName
      windowTitle = $proc.MainWindowTitle
      scanCode = [int]$res.ScanCode
      extended = [bool]$res.Extended
      sentInputs = [int]$res.SentInputs
    } | ConvertTo-Json -Compress
  `;
  return { safeHotkeyId, script };
}

async function triggerStudioOneHotkey(hotkeyId = 'numpad_multiply', options = {}) {
  if (!isValidHotkeyId(hotkeyId)) {
    return {
      ok: false,
      reason: 'invalid_hotkey',
      message: '无效的 Studio One 快捷键配置',
    };
  }
  const safeHotkeyId = Object.keys(HOTKEY_MAP).find((k) => k === hotkeyId);
  const spec = HOTKEY_MAP[safeHotkeyId];
  if (process.platform !== 'win32') {
    return { ok: false, reason: 'unsupported_platform', message: 'Studio One 快捷键联动仅支持 Windows' };
  }
  const req = {
    op: 'trigger',
    vk: spec.vk,
    ctrl: Boolean(spec.ctrl),
  };
  if (Number.isInteger(options?.targetHwnd) && options.targetHwnd > 0) {
    req.targetHwnd = options.targetHwnd;
  }
  try {
    const res = await sharedPsWorker.request(req, 12000);
    if (!res) {
      return { ok: false, reason: 'empty', message: '空响应' };
    }
    if (res.ok || res.reason === 'focus_failed' || res.reason === 'send_input_failed') {
      return { ...res, hotkey: safeHotkeyId };
    }
    return res;
  } catch (err) {
    return { ok: false, reason: 'error', message: `触发 Studio One 失败: ${err.message}` };
  }
}

async function isFileFreeForRead(fullPath) {
  if (process.platform !== 'win32') {
    let fd = null;
    try {
      fd = fs.openSync(fullPath, 'r');
      return true;
    } catch {
      return false;
    } finally {
      if (fd !== null) {
        try { fs.closeSync(fd); } catch {}
      }
    }
  }
  try {
    const res = await sharedPsWorker.request({ op: 'check_file_unlocked', path: fullPath }, 4000);
    return Boolean(res && res.unlocked);
  } catch {
    return false;
  }
}

/**
 * Validates that an audio file can be opened cleanly and, for WAV containers,
 * that its RIFF/RF64 header is flushed and consistent with the actual file size.
 */
function checkAudioHeaderComplete(fullPath, fileSize) {
  let fd = null;
  try {
    fd = fs.openSync(fullPath, 'r');
    const probeLen = Math.min(fileSize, 4096);
    if (probeLen < 16) return false;
    const buf = Buffer.alloc(probeLen);
    const bytesRead = fs.readSync(fd, buf, 0, probeLen, 0);
    if (bytesRead < 16) return false;

    // Reject uninitialized all-zero placeholder files
    let allZero = true;
    for (let i = 0; i < 16; i++) {
      if (buf[i] !== 0) {
        allZero = false;
        break;
      }
    }
    if (allZero) return false;

    const ext = path.extname(fullPath).toLowerCase();
    if (ext === '.wav') {
      const magic = buf.toString('ascii', 0, 4);
      if (magic === 'RIFF') {
        if (bytesRead < 44) return false;
        if (buf.toString('ascii', 8, 12) !== 'WAVE') return false;
        const riffSize = buf.readUInt32LE(4);
        if (riffSize < 36 || riffSize === 0xffffffff) return false;
        if (fileSize < riffSize + 8) return false;

        // Walk RIFF subchunks within header buffer to verify `data` chunk if reachable
        let offset = 12;
        while (offset + 8 <= bytesRead) {
          const chunkId = buf.toString('ascii', offset, offset + 4);
          const chunkSize = buf.readUInt32LE(offset + 4);
          if (chunkId === 'data') {
            if (chunkSize === 0 || chunkSize === 0xffffffff) return false;
            if (offset + 8 + chunkSize > fileSize) return false;
            break;
          }
          if (chunkSize === 0xffffffff) return false;
          const next = offset + 8 + chunkSize + (chunkSize % 2);
          if (next <= offset) break;
          offset = next;
        }
      } else if (magic === 'RF64' || magic === 'BW64') {
        if (bytesRead < 44) return false;
        if (buf.toString('ascii', 8, 12) !== 'WAVE') return false;
        if (buf.toString('ascii', 12, 16) === 'ds64' && bytesRead >= 36) {
          const riffSize64 = Number(buf.readBigUInt64LE(20));
          if (riffSize64 > 0 && fileSize < riffSize64 + 8) return false;
        }
      } else {
        return false;
      }
    }
    return true;
  } catch {
    return false;
  } finally {
    if (fd !== null) {
      try { fs.closeSync(fd); } catch {}
    }
  }
}

/**
 * Resolves the effective Studio One audio watch folder (prefers `<songDir>/Media` when present).
 */
function resolveMediaFolder(songDir) {
  if (!songDir || !fs.existsSync(songDir)) return null;
  const mediaSub = path.join(songDir, 'Media');
  try {
    if (fs.existsSync(mediaSub) && fs.statSync(mediaSub).isDirectory()) {
      return mediaSub;
    }
  } catch {
    // Ignore transient stat error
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
 * Uses multi-cycle file-size/mtime stability, Windows write-share checks, and WAV RIFF
 * header validation so Studio One finishes flushing its WAV file before capture.
 */
class DirectoryAudioWatcher extends EventEmitter {
  constructor({ pollIntervalMs = 700, checkFileUnlocked = null } = {}) {
    super();
    this.pollIntervalMs = Math.max(50, Number(pollIntervalMs) || 700);
    this._checkFileUnlocked = typeof checkFileUnlocked === 'function' ? checkFileUnlocked : isFileFreeForRead;
    this.songDir = null;
    this.configuredRoundTripDir = null;
    this.rawDir = null;
    this.roundTripDir = null;
    this.knownRaw = new Map();
    this.knownRoundTrip = new Map();
    this.pending = new Map(); // `${kind}::${fullPath}` -> { kind, fullPath, size, mtimeMs, stableCount, checking }
    this.timer = null;
    this._configVersion = 0;
  }

  _pendingKey(kind, fullPath) {
    return `${kind}::${fullPath}`;
  }

  _clearPendingByKind(kind) {
    for (const [key, info] of Array.from(this.pending.entries())) {
      if (info.kind === kind) {
        this.pending.delete(key);
      }
    }
  }

  configure({ songDir, roundTripDir }) {
    const normalizedSongDir = songDir ? String(songDir).trim() : null;
    const normalizedRtDir = roundTripDir ? String(roundTripDir).trim() : null;

    const nextRaw = resolveMediaFolder(normalizedSongDir);
    const nextRt = normalizedRtDir && fs.existsSync(normalizedRtDir) ? normalizedRtDir : null;

    if (normalizedSongDir !== this.songDir || nextRaw !== this.rawDir) {
      this._configVersion += 1;
      this.songDir = normalizedSongDir;
      this.rawDir = nextRaw;
      this._clearPendingByKind('raw');
      this.knownRaw = this._snapshotDir(nextRaw);
    }

    if (normalizedRtDir !== this.configuredRoundTripDir || nextRt !== this.roundTripDir) {
      this._configVersion += 1;
      this.configuredRoundTripDir = normalizedRtDir;
      this.roundTripDir = nextRt;
      this._clearPendingByKind('roundtrip');
      this.knownRoundTrip = this._snapshotDir(nextRt);
    }

    this._ensureTimer();
  }

  /**
   * Captures a COMPLETE snapshot of every audio file in `dirPath` (no 500-file truncation).
   */
  _snapshotDir(dirPath) {
    const map = new Map();
    if (!dirPath || !fs.existsSync(dirPath)) return map;
    let entries;
    try {
      entries = fs.readdirSync(dirPath, { withFileTypes: true });
    } catch {
      return map;
    }
    for (const entry of entries) {
      if (!entry.isFile()) continue;
      const ext = path.extname(entry.name).toLowerCase();
      if (!AUDIO_EXTS.has(ext)) continue;
      const fullPath = path.join(dirPath, entry.name);
      try {
        const st = fs.statSync(fullPath);
        if (st.size < 1024) continue;
        map.set(fullPath, { size: st.size, mtimeMs: st.mtimeMs });
      } catch {
        // Ignore transient locked files
      }
    }
    return map;
  }

  _ensureTimer() {
    if (this.timer) return;
    this.timer = setInterval(() => this._poll(), this.pollIntervalMs);
    if (this.timer.unref) this.timer.unref();
  }

  _refreshDynamicFolders() {
    if (this.songDir) {
      const resolved = resolveMediaFolder(this.songDir);
      if (resolved !== this.rawDir) {
        const upgradedToMedia =
          Boolean(resolved) &&
          path.resolve(resolved) === path.resolve(path.join(this.songDir, 'Media'));
        this._configVersion += 1;
        this._clearPendingByKind('raw');
        this.rawDir = resolved;
        // When `<songDir>/Media/` is newly created while watching, treat files inside it as fresh captures
        this.knownRaw = upgradedToMedia ? new Map() : this._snapshotDir(resolved);
      }
    }
    if (this.configuredRoundTripDir && !this.roundTripDir && fs.existsSync(this.configuredRoundTripDir)) {
      this._configVersion += 1;
      this._clearPendingByKind('roundtrip');
      this.roundTripDir = this.configuredRoundTripDir;
      this.knownRoundTrip = new Map();
    }
  }

  _poll() {
    this._refreshDynamicFolders();
    // Run pending stability verification BEFORE scanning for newly arrived files
    // so every new file always waits at least 2 full poll cycles.
    this._checkPending();

    if (this.rawDir && fs.existsSync(this.rawDir)) {
      this._scanFolder(this.rawDir, this.knownRaw, 'raw');
    }
    if (this.roundTripDir && fs.existsSync(this.roundTripDir)) {
      this._scanFolder(this.roundTripDir, this.knownRoundTrip, 'roundtrip');
    }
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
        const key = this._pendingKey(kind, fullPath);
        if (!this.pending.has(key)) {
          this.pending.set(key, {
            kind,
            fullPath,
            size: st.size,
            mtimeMs: st.mtimeMs,
            stableCount: 0,
            checking: false,
          });
        }
      }
    }
  }

  _checkPending() {
    for (const [key, info] of Array.from(this.pending.entries())) {
      if (info.checking) continue;
      const expectedDir = info.kind === 'raw' ? this.rawDir : this.roundTripDir;
      if (!expectedDir || path.resolve(path.dirname(info.fullPath)) !== path.resolve(expectedDir)) {
        this.pending.delete(key);
        continue;
      }

      let st;
      try {
        st = fs.statSync(info.fullPath);
      } catch {
        this.pending.delete(key);
        continue;
      }

      if (st.size === info.size && st.mtimeMs === info.mtimeMs && st.size >= 1024) {
        info.stableCount += 1;
        if (info.stableCount >= 2) {
          this._verifyAndEmit(key, info, st);
        }
      } else {
        info.size = st.size;
        info.mtimeMs = st.mtimeMs;
        info.stableCount = 0;
      }
    }
  }

  _verifyAndEmit(key, info, st) {
    if (!checkAudioHeaderComplete(info.fullPath, st.size)) {
      // Keep waiting while WAV RIFF header is still unflushed
      info.stableCount = 1;
      return;
    }

    const versionAtStart = this._configVersion;
    info.checking = true;

    Promise.resolve(this._checkFileUnlocked(info.fullPath))
      .then((unlocked) => {
        info.checking = false;
        // Abort if reconfigured, stopped, or entry was removed while async check ran
        if (this._configVersion !== versionAtStart || this.pending.get(key) !== info) {
          return;
        }
        if (!unlocked) {
          // Writer still holds open write handle; stay pending and re-check on subsequent ticks
          info.stableCount = 1;
          return;
        }
        let st2;
        try {
          st2 = fs.statSync(info.fullPath);
        } catch {
          this.pending.delete(key);
          return;
        }
        if (st2.size !== info.size || st2.mtimeMs !== info.mtimeMs || st2.size < 1024) {
          info.size = st2.size;
          info.mtimeMs = st2.mtimeMs;
          info.stableCount = 0;
          return;
        }
        if (!checkAudioHeaderComplete(info.fullPath, st2.size)) {
          info.stableCount = 1;
          return;
        }

        this.pending.delete(key);
        const targetMap = info.kind === 'raw' ? this.knownRaw : this.knownRoundTrip;
        targetMap.set(info.fullPath, { size: st2.size, mtimeMs: st2.mtimeMs });
        this.emit(info.kind === 'raw' ? 'new-raw-audio' : 'new-processed-audio', {
          path: info.fullPath,
          fileName: path.basename(info.fullPath),
          sizeBytes: st2.size,
          mtimeMs: st2.mtimeMs,
        });
      })
      .catch(() => {
        info.checking = false;
        if (this.pending.get(key) === info) {
          info.stableCount = 1;
        }
      });
  }

  stop() {
    this._configVersion += 1;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    this.pending.clear();
  }
}

module.exports = {
  HOTKEY_MAP,
  DAW_PROCESS_PATTERN,
  isSupportedDawProcessName,
  getDawDisplayName,
  isValidHotkeyId,
  buildTriggerHotkeyScript,
  runPowerShell,
  warmStudioOneHelper,
  shutdownStudioOneWorker,
  probeWin32KeyMapping,
  detectStudioOne,
  triggerStudioOneHotkey,
  checkAudioHeaderComplete,
  isFileFreeForRead,
  resolveMediaFolder,
  listRecentAudioFiles,
  DirectoryAudioWatcher,
};
