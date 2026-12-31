const { execFile, spawn } = require('child_process');
const EventEmitter = require('events');
const fs = require('fs');
const path = require('path');

const AUDIO_EXTS = new Set(['.wav', '.aif', '.aiff', '.flac', '.mp3', '.m4a']);
const VIDEO_EXTS = new Set(['.mov', '.mp4', '.m4v', '.mkv', '.webm']);
const EXCLUDED_SCAN_DIRS = new Set(['cache', 'history', 'autosave', '.git', 'node_modules']);
const EXCLUDED_FILE_SUFFIXES = ['.peak', '.tmp', '.part', '.crdownload'];
const PS_LINE_PREFIX = '__TONESYNC_PS__:';
const DAW_PROCESS_REGEX_PS = '(?:^Studio (?:Pro|One)|^(?:Fender\\s+)?Studio\\s+(?:Pro|One))(?:[\\s._-]|$)';
const DAW_PRO_NAME_REGEX_PS = '^(?:Fender\\s+)?Studio\\s+Pro(?:[\\s._-]|$)';
const DAW_PROCESS_PATTERN = /^(?:Fender\s+)?Studio\s+(?:Pro|One)(?:[\s._-]|$)/i;

function isSupportedDawProcessName(processName) {
  return DAW_PROCESS_PATTERN.test(String(processName || '').trim());
}

function getDawDisplayName(processName) {
  const name = String(processName || '').trim();
  if (/^(?:Fender\s+)?Studio\s+Pro(?:[\s._-]|$)/i.test(name)) return 'Studio Pro';
  if (/^(?:Fender\s+)?Studio\s+One(?:[\s._-]|$)/i.test(name)) return 'Studio One';
  return 'Studio Pro / Studio One';
}

// Virtual key codes for Windows SendInput
const HOTKEY_MAP = Object.freeze({
  numpad_multiply: Object.freeze({ label: '小键盘 * (默认录音)', vk: 0x6a, ctrl: false }),
  space: Object.freeze({ label: '空格 Space (停止/播放)', vk: 0x20, ctrl: false }),
  numpad_0: Object.freeze({ label: '小键盘 0 (推荐·确定性停止)', vk: 0x60, ctrl: false }),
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
  public bool ElevatedMismatch { get; set; }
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

  [StructLayout(LayoutKind.Sequential)]
  public struct TOKEN_ELEVATION {
    public uint TokenIsElevated;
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
  public const uint PROCESS_QUERY_LIMITED_INFORMATION = 0x1000;
  public const uint TOKEN_QUERY = 0x0008;
  public const int TokenElevation = 20;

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
  [DllImport("kernel32.dll")] public static extern IntPtr GetCurrentProcess();
  [DllImport("kernel32.dll", SetLastError = true)] public static extern IntPtr OpenProcess(uint dwDesiredAccess, bool bInheritHandle, uint dwProcessId);
  [DllImport("kernel32.dll", SetLastError = true)] public static extern bool CloseHandle(IntPtr hObject);
  [DllImport("advapi32.dll", SetLastError = true)] public static extern bool OpenProcessToken(IntPtr ProcessHandle, uint DesiredAccess, out IntPtr TokenHandle);
  [DllImport("advapi32.dll", SetLastError = true)] public static extern bool GetTokenInformation(IntPtr TokenHandle, int TokenInformationClass, out TOKEN_ELEVATION TokenInformation, int TokenInformationLength, out int ReturnLength);
  [DllImport("user32.dll")] public static extern uint MapVirtualKey(uint uCode, uint uMapType);
  [DllImport("user32.dll", SetLastError = true)] public static extern uint SendInput(uint nInputs, INPUT[] pInputs, int cbSize);

  public static int GetInputStructSize() {
    return Marshal.SizeOf(typeof(INPUT));
  }

  public static bool IsHandleElevated(IntPtr hProcess) {
    if (hProcess == IntPtr.Zero) return false;
    IntPtr hToken = IntPtr.Zero;
    try {
      if (!OpenProcessToken(hProcess, TOKEN_QUERY, out hToken)) return false;
      TOKEN_ELEVATION elev;
      int retLen;
      if (!GetTokenInformation(hToken, TokenElevation, out elev, Marshal.SizeOf(typeof(TOKEN_ELEVATION)), out retLen)) {
        return false;
      }
      return elev.TokenIsElevated != 0;
    } finally {
      if (hToken != IntPtr.Zero) CloseHandle(hToken);
    }
  }

  public static bool IsCurrentProcessElevated() {
    return IsHandleElevated(GetCurrentProcess());
  }

  public static bool IsProcessElevated(uint pid) {
    if (pid == 0) return false;
    IntPtr hProc = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid);
    if (hProc == IntPtr.Zero) return false;
    try {
      return IsHandleElevated(hProc);
    } finally {
      CloseHandle(hProc);
    }
  }

  public static bool IsForegroundSameProcess(IntPtr targetHwnd) {
    if (targetHwnd == IntPtr.Zero || !IsWindow(targetHwnd)) return false;
    IntPtr fg = GetForegroundWindow();
    if (fg == IntPtr.Zero) return false;
    if (fg == targetHwnd) return true;
    uint targetPid;
    GetWindowThreadProcessId(targetHwnd, out targetPid);
    if (targetPid == 0) return false;
    uint fgPid;
    GetWindowThreadProcessId(fg, out fgPid);
    return fgPid == targetPid;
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
      if (IsForegroundSameProcess(hwnd)) return true;
      if (waited >= maxMs) break;
      Thread.Sleep(20);
      waited += 20;
    }
    return IsForegroundSameProcess(hwnd);
  }

  public static bool TryFocusWindow(IntPtr hwnd) {
    if (hwnd == IntPtr.Zero || !IsWindow(hwnd)) return false;
    if (IsIconic(hwnd)) {
      ShowWindow(hwnd, SW_RESTORE);
      Thread.Sleep(50);
    }
    if (IsForegroundSameProcess(hwnd)) return true;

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

    if (hwnd == IntPtr.Zero || !IsWindow(hwnd)) {
      res.Focused = false;
      res.ForegroundHwnd = GetForegroundWindow().ToInt64();
      return res;
    }

    uint targetPid;
    GetWindowThreadProcessId(hwnd, out targetPid);
    if (targetPid != 0 && IsProcessElevated(targetPid) && !IsCurrentProcessElevated()) {
      res.Focused = false;
      res.ElevatedMismatch = true;
      res.ForegroundHwnd = GetForegroundWindow().ToInt64();
      return res;
    }

    if (!TryFocusWindow(hwnd)) {
      res.Focused = false;
      res.ForegroundHwnd = GetForegroundWindow().ToInt64();
      return res;
    }

    Thread.Sleep(50);
    IntPtr fgNow = GetForegroundWindow();
    if (!IsForegroundSameProcess(hwnd)) {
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
        $dawName = if ($proc.ProcessName -match '${DAW_PRO_NAME_REGEX_PS}') { 'Studio Pro' } else { 'Studio One' }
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
        $dawName = if ($proc.ProcessName -match '${DAW_PRO_NAME_REGEX_PS}') { 'Studio Pro' } else { 'Studio One' }
      }
      $res = [ToneSyncWin32]::FocusAndSendHotkey($hwnd, [UInt16]$req.vk, [bool]$req.ctrl)
      if ($res.ElevatedMismatch) {
        Emit-ToneSyncResponse ([PSCustomObject]@{
          id = $reqId
          ok = $true
          data = [PSCustomObject]@{
            ok = $false
            reason = 'uipi_elevation_mismatch'
            pid = $pidVal
            processName = $procName
            dawName = $dawName
            windowTitle = $winTitle
            sentInputs = 0
            message = ($dawName + ' 正以管理员权限运行，受 Windows UIPI 隔离限制无法发送快捷键。建议改用 MCU MIDI 控制，或以相同权限运行两端。')
          }
        })
      } elseif (-not $res.Focused) {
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

    if (child.stdin) child.stdin.on('error', () => {});
    if (child.stdout) child.stdout.on('error', () => {});
    if (child.stderr) child.stderr.on('error', () => {});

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
          if (entry.sentWin32) this._win32Sent = true;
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
      const needsWin32 = payload.op === 'warm' || payload.op === 'trigger' || payload.op === 'probe_win32';
      const sentWin32 = needsWin32 && !this._win32Sent;
      this.pending.set(id, { resolve, reject, timer, sentWin32 });
      this._updateRefState();
      try {
        const wire = sentWin32
          ? { ...payload, id, csharpB64: WIN32_CSHARP_B64 }
          : { ...payload, id };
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

// Split dedicated hotkey worker vs background polling worker to prevent head-of-line blocking
const hotkeyPsWorker = new StudioOnePsWorker();
const backgroundPsWorker = new StudioOnePsWorker();

async function warmStudioOneHelper() {
  if (process.platform !== 'win32') return { warmed: false };
  try {
    return await hotkeyPsWorker.request({ op: 'warm' }, 12000);
  } catch {
    return { warmed: false };
  }
}

function shutdownStudioOneWorker() {
  hotkeyPsWorker.dispose();
  backgroundPsWorker.dispose();
}

async function probeWin32KeyMapping(vk = 0x6a) {
  return hotkeyPsWorker.request({ op: 'probe_win32', vk }, 12000);
}

async function detectStudioOne() {
  if (process.platform !== 'win32') {
    return { running: false };
  }
  try {
    const data = await backgroundPsWorker.request({ op: 'detect' }, 6000);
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
    $dawName = if ($proc.ProcessName -match '${DAW_PRO_NAME_REGEX_PS}') { 'Studio Pro' } else { 'Studio One' }
    $res = [ToneSyncWin32]::FocusAndSendHotkey($proc.MainWindowHandle, [UInt16]${spec.vk}, $${spec.ctrl ? 'true' : 'false'})
    if ($res.ElevatedMismatch) {
      [PSCustomObject]@{ ok = $false; reason = 'uipi_elevation_mismatch'; pid = $proc.Id; processName = $proc.ProcessName; dawName = $dawName; windowTitle = $proc.MainWindowTitle; sentInputs = 0; message = ($dawName + ' 正以管理员权限运行，受 UIPI 隔离限制') } | ConvertTo-Json -Compress
      exit 0
    }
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
    const res = await hotkeyPsWorker.request(req, 12000);
    if (!res) {
      return { ok: false, reason: 'empty', message: '空响应' };
    }
    if (
      res.ok ||
      res.reason === 'focus_failed' ||
      res.reason === 'send_input_failed' ||
      res.reason === 'uipi_elevation_mismatch'
    ) {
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
    const res = await backgroundPsWorker.request({ op: 'check_file_unlocked', path: fullPath }, 4000);
    return Boolean(res && res.unlocked);
  } catch {
    return false;
  }
}

const MAX_CHUNK_SCAN_BYTES = 2 * 1024 * 1024; // 2 MiB ceiling for large Broadcast WAV bext/iXML/PAD headers

/**
 * Validates that an audio file can be opened cleanly and that its container header
 * (WAV RIFF/RF64/BW64, AIFF/AIFC, FLAC) is flushed and consistent with fileSize.
 * Uses 8-byte chunk-header seeking up to 2 MiB to avoid 4 KB truncation on BWF/iXML files.
 */
function checkAudioHeaderComplete(fullPath, fileSize) {
  let fd = null;
  try {
    const actualSize = Number(fileSize);
    if (!Number.isFinite(actualSize) || actualSize < 16) return false;

    fd = fs.openSync(fullPath, 'r');
    const head = Buffer.alloc(16);
    const headRead = fs.readSync(fd, head, 0, 16, 0);
    if (headRead < 16) return false;

    // Reject uninitialized all-zero placeholder files
    let allZero = true;
    for (let i = 0; i < 16; i++) {
      if (head[i] !== 0) {
        allZero = false;
        break;
      }
    }
    if (allZero) return false;

    const ext = path.extname(fullPath).toLowerCase();
    const magic = head.toString('ascii', 0, 4);

    if (ext === '.wav') {
      if (actualSize < 44) return false;
      if (head.toString('ascii', 8, 12) !== 'WAVE') return false;

      const chunkHdr = Buffer.alloc(8);
      const scanLimit = Math.min(actualSize, MAX_CHUNK_SCAN_BYTES);

      if (magic === 'RIFF') {
        const riffSize = head.readUInt32LE(4);
        if (riffSize < 36 || riffSize === 0xffffffff) return false;
        if (actualSize < riffSize + 8) return false;

        let offset = 12;
        let foundData = false;
        let chunksVisited = 0;
        while (offset + 8 <= scanLimit && chunksVisited < 512) {
          chunksVisited += 1;
          const n = fs.readSync(fd, chunkHdr, 0, 8, offset);
          if (n < 8) return false;
          const chunkId = chunkHdr.toString('ascii', 0, 4);
          const chunkSize = chunkHdr.readUInt32LE(4);
          if (chunkSize === 0xffffffff) return false;
          if (chunkId === 'data') {
            if (chunkSize === 0) return false;
            if (offset + 8 + chunkSize > actualSize) return false;
            foundData = true;
            break;
          }
          const padded = chunkSize + (chunkSize % 2);
          const next = offset + 8 + padded;
          if (next <= offset || next > actualSize) return false;
          offset = next;
        }
        return foundData;
      }

      if (magic === 'RF64' || magic === 'BW64') {
        let offset = 12;
        let riffSize64 = 0n;
        let dataSize64 = 0n;
        let foundDs64 = false;
        let foundData = false;
        let chunksVisited = 0;
        const sizeBig = BigInt(Math.floor(actualSize));

        while (offset + 8 <= scanLimit && chunksVisited < 512) {
          chunksVisited += 1;
          const n = fs.readSync(fd, chunkHdr, 0, 8, offset);
          if (n < 8) return false;
          const chunkId = chunkHdr.toString('ascii', 0, 4);
          const chunkSize32 = chunkHdr.readUInt32LE(4);

          if (chunkId === 'ds64') {
            if (chunkSize32 < 24 || offset + 8 + 24 > actualSize) return false;
            const dsBuf = Buffer.alloc(24);
            if (fs.readSync(fd, dsBuf, 0, 24, offset + 8) < 24) return false;
            riffSize64 = dsBuf.readBigUInt64LE(0);
            dataSize64 = dsBuf.readBigUInt64LE(8);
            if (riffSize64 <= 0n || dataSize64 <= 0n) return false;
            if (sizeBig < riffSize64 + 8n) return false;
            foundDs64 = true;
          } else if (chunkId === 'data') {
            const effectiveDataSize =
              chunkSize32 === 0xffffffff ? dataSize64 : BigInt(chunkSize32);
            if (effectiveDataSize <= 0n) return false;
            if (BigInt(offset + 8) + effectiveDataSize > sizeBig) return false;
            foundData = true;
            break;
          }

          if (chunkSize32 === 0xffffffff && chunkId !== 'data') return false;
          const padded = chunkSize32 + (chunkSize32 % 2);
          const next = offset + 8 + padded;
          if (next <= offset || next > actualSize) return false;
          offset = next;
        }
        return foundDs64 && foundData;
      }

      return false;
    }

    if (ext === '.aif' || ext === '.aiff') {
      if (magic !== 'FORM') return false;
      const formType = head.toString('ascii', 8, 12);
      if (formType !== 'AIFF' && formType !== 'AIFC') return false;
      const formSize = head.readUInt32BE(4);
      if (formSize < 12 || actualSize < formSize + 8) return false;
      return true;
    }

    if (ext === '.flac') {
      if (magic !== 'fLaC' || actualSize < 42) return false;
      const blockHeaderByte = head[4];
      const blockType = blockHeaderByte & 0x7f;
      if (blockType === 127) return false; // Forbidden invalid FLAC metadata block type
      const blockLen = (head[5] << 16) | (head[6] << 8) | head[7];
      if (blockType === 0 && blockLen < 34) return false; // STREAMINFO is strictly 34 bytes
      if (4 + 4 + blockLen > actualSize) return false;
      return true;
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

function isExcludedScanFileName(name) {
  const lower = String(name || '').toLowerCase();
  return EXCLUDED_FILE_SUFFIXES.some((sfx) => lower.endsWith(sfx));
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

/**
 * Scans a directory up to `maxDepth` (0 = direct children only, 1 = immediate subdirs)
 * while skipping DAW temporary/cache/autosave folders and `.peak`/`.tmp` artifacts.
 */
function walkMatchingFiles(rootDir, extSet, { maxDepth = 1, minBytes = 1024 } = {}) {
  const out = [];
  if (!rootDir || !fs.existsSync(rootDir)) return out;

  const visit = (dir, depth) => {
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const name = entry.name;
      if (!name) continue;
      if (entry.isDirectory()) {
        if (depth >= maxDepth) continue;
        if (EXCLUDED_SCAN_DIRS.has(name.toLowerCase()) || name.startsWith('.')) continue;
        visit(path.join(dir, name), depth + 1);
        continue;
      }
      if (!entry.isFile()) continue;
      if (isExcludedScanFileName(name)) continue;
      const ext = path.extname(name).toLowerCase();
      if (!extSet.has(ext)) continue;
      const fullPath = path.join(dir, name);
      try {
        const st = fs.statSync(fullPath);
        if (st.size < minBytes) continue;
        out.push({
          path: fullPath,
          fileName: name,
          sizeBytes: st.size,
          mtimeMs: st.mtimeMs,
        });
      } catch {
        // Ignore transient locked files
      }
    }
  };

  visit(rootDir, 0);
  return out;
}

function listRecentAudioFiles(dirPath, limit = 25) {
  const effective = resolveMediaFolder(dirPath);
  if (!effective || !fs.existsSync(effective)) return [];
  const files = walkMatchingFiles(effective, AUDIO_EXTS, { maxDepth: 1, minBytes: 1024 });
  files.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return files.slice(0, limit);
}

function normalizeTitleToken(str) {
  return String(str || '')
    .toLowerCase()
    .replace(/\.(song|project)$/i, '')
    .replace(/[^a-z0-9\u4e00-\u9fa5]+/g, '');
}

/**
 * Compares the active Song name parsed from the DAW window title against the watched song directory.
 * Non-intrusive weak consistency hint (Issue #26).
 */
function checkSongDirTitleConsistency(songDir, windowTitle) {
  const cleanDir = typeof songDir === 'string' ? songDir.trim() : '';
  const cleanTitle = typeof windowTitle === 'string' ? windowTitle.trim() : '';
  if (!cleanDir || !cleanTitle) {
    return { consistent: true, expectedSongName: null, watchedDirName: null, message: null };
  }

  let watchedDirName = path.basename(path.resolve(cleanDir));
  if (watchedDirName.toLowerCase() === 'media') {
    watchedDirName = path.basename(path.dirname(path.resolve(cleanDir)));
  }

  // Extract Song name from common DAW titles:
  // "Studio Pro - MySong.song", "Fender Studio Pro 8 - MySong", "MySong - Studio One"
  const parts = cleanTitle
    .split(/\s+[-–—]\s+/)
    .map((p) => p.trim())
    .filter(Boolean);
  const nonDawParts = parts.filter(
    (p) => !/^(?:(?:Fender|PreSonus)\s+)?Studio\s+(?:Pro|One)(?:\s+\d+(?:\.\d+)?)?$/i.test(p)
  );
  if (nonDawParts.length === 0) {
    return { consistent: true, expectedSongName: null, watchedDirName, message: null };
  }

  const expectedSongName = nonDawParts[nonDawParts.length - 1].replace(/\.(song|project)$/i, '').trim();
  const normExpected = normalizeTitleToken(expectedSongName);
  const normDir = normalizeTitleToken(watchedDirName);
  if (!normExpected || !normDir) {
    return { consistent: true, expectedSongName, watchedDirName, message: null };
  }

  const consistent = normDir === normExpected || normDir.includes(normExpected) || normExpected.includes(normDir);
  return {
    consistent,
    expectedSongName,
    watchedDirName,
    message: consistent
      ? null
      : `当前 DAW 打开工程「${expectedSongName}」与监听目录「${watchedDirName}」名称不一致，建议确认工程目录以免漏抓 WAV`,
  };
}

function isPathInsideScanRoot(filePath, rootDir) {
  if (!filePath || !rootDir) return false;
  const rel = path.relative(path.resolve(rootDir), path.resolve(filePath));
  return Boolean(rel) && !rel.startsWith('..') && !path.isAbsolute(rel);
}

/**
 * Watches a Studio One Song `Media/` folder AND a Round-Trip Processed Audio folder.
 * Uses multi-cycle file-size/mtime stability, Windows write-share checks with exponential backoff
 * during active recording, controlled depth-2 scanning, and full WAV/RF64/AIFF/FLAC header validation.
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
    this.pending = new Map();
    this.timer = null;
    this._configVersion = 0;
    this._isRecordingActive = false;
  }

  setRecordingActive(active) {
    const next = Boolean(active);
    const wasActive = this._isRecordingActive;
    this._isRecordingActive = next;
    // Immediately clear lock backoff when recording stops so newly flushed WAVs capture without delay
    if (wasActive && !next) {
      for (const info of this.pending.values()) {
        info.lockBackoffStep = 0;
        info.nextUnlockCheckAt = 0;
      }
    }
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
      this.knownRaw = this._snapshotDir(nextRaw, 1);
    }

    if (normalizedRtDir !== this.configuredRoundTripDir || nextRt !== this.roundTripDir) {
      this._configVersion += 1;
      this.configuredRoundTripDir = normalizedRtDir;
      this.roundTripDir = nextRt;
      this._clearPendingByKind('roundtrip');
      this.knownRoundTrip = this._snapshotDir(nextRt, 0);
    }

    this._ensureTimer();
  }

  /**
   * Captures a COMPLETE snapshot of every audio file in `dirPath` (no 500-file truncation).
   */
  _snapshotDir(dirPath, maxDepth = 1) {
    const map = new Map();
    if (!dirPath || !fs.existsSync(dirPath)) return map;
    const files = walkMatchingFiles(dirPath, AUDIO_EXTS, { maxDepth, minBytes: 1024 });
    for (const f of files) {
      map.set(f.path, { size: f.sizeBytes, mtimeMs: f.mtimeMs });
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
        this.knownRaw = upgradedToMedia ? new Map() : this._snapshotDir(resolved, 1);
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
      this._scanFolder(this.rawDir, this.knownRaw, 'raw', 1);
    }
    if (this.roundTripDir && fs.existsSync(this.roundTripDir)) {
      this._scanFolder(this.roundTripDir, this.knownRoundTrip, 'roundtrip', 0);
    }
  }

  _scanFolder(dirPath, knownMap, kind, maxDepth = 1) {
    const files = walkMatchingFiles(dirPath, AUDIO_EXTS, { maxDepth, minBytes: 1024 });
    for (const f of files) {
      const prev = knownMap.get(f.path);
      if (!prev || prev.size !== f.sizeBytes || prev.mtimeMs !== f.mtimeMs) {
        const key = this._pendingKey(kind, f.path);
        if (!this.pending.has(key)) {
          this.pending.set(key, {
            kind,
            fullPath: f.path,
            size: f.sizeBytes,
            mtimeMs: f.mtimeMs,
            stableCount: 0,
            checking: false,
            lockBackoffStep: 0,
            nextUnlockCheckAt: 0,
          });
        }
      }
    }
  }

  _checkPending() {
    const now = Date.now();
    for (const [key, info] of Array.from(this.pending.entries())) {
      if (info.checking) continue;
      const expectedDir = info.kind === 'raw' ? this.rawDir : this.roundTripDir;
      if (!expectedDir || !isPathInsideScanRoot(info.fullPath, expectedDir)) {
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
          if (info.nextUnlockCheckAt && now < info.nextUnlockCheckAt) {
            continue;
          }
          this._verifyAndEmit(key, info, st);
        }
      } else {
        info.size = st.size;
        info.mtimeMs = st.mtimeMs;
        info.stableCount = 0;
        info.lockBackoffStep = 0;
        info.nextUnlockCheckAt = 0;
      }
    }
  }

  _verifyAndEmit(key, info, st) {
    if (!checkAudioHeaderComplete(info.fullPath, st.size)) {
      // Keep waiting while WAV/RF64/AIFF/FLAC header is still unflushed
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
          // Writer still holds open write handle; apply exponential backoff during active recording
          info.stableCount = 1;
          if (this._isRecordingActive) {
            const backoffSchedule = [700, 1500, 3000];
            const delayMs = backoffSchedule[Math.min(info.lockBackoffStep || 0, backoffSchedule.length - 1)];
            info.lockBackoffStep = (info.lockBackoffStep || 0) + 1;
            info.nextUnlockCheckAt = Date.now() + delayMs;
          }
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

/**
 * Watches an optional local video import hot-folder (e.g. USB/iCloud/SSD copy destination)
 * for newly arrived `.mov/.mp4/.m4v/.mkv/.webm` files (Issue #19).
 */
class DirectoryVideoWatcher extends EventEmitter {
  constructor({ pollIntervalMs = 800, checkFileUnlocked = null } = {}) {
    super();
    this.pollIntervalMs = Math.max(50, Number(pollIntervalMs) || 800);
    this._checkFileUnlocked = typeof checkFileUnlocked === 'function' ? checkFileUnlocked : isFileFreeForRead;
    this.watchDir = null;
    this.knownFiles = new Map();
    this.pending = new Map();
    this.timer = null;
    this._configVersion = 0;
  }

  configure(watchDir) {
    const normalized = watchDir ? String(watchDir).trim() : null;
    const nextDir = normalized && fs.existsSync(normalized) ? path.resolve(normalized) : null;
    if (nextDir === this.watchDir) {
      if (nextDir) this._ensureTimer();
      return;
    }
    this._configVersion += 1;
    this.watchDir = nextDir;
    this.pending.clear();
    this.knownFiles = this._snapshotDir(nextDir);
    if (nextDir) {
      this._ensureTimer();
    } else if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  _snapshotDir(dirPath) {
    const map = new Map();
    if (!dirPath || !fs.existsSync(dirPath)) return map;
    const files = walkMatchingFiles(dirPath, VIDEO_EXTS, { maxDepth: 0, minBytes: 1024 });
    for (const f of files) {
      map.set(f.path, { size: f.sizeBytes, mtimeMs: f.mtimeMs });
    }
    return map;
  }

  _ensureTimer() {
    if (this.timer) return;
    this.timer = setInterval(() => this._poll(), this.pollIntervalMs);
    if (this.timer.unref) this.timer.unref();
  }

  _poll() {
    if (!this.watchDir || !fs.existsSync(this.watchDir)) return;
    this._checkPending();
    const files = walkMatchingFiles(this.watchDir, VIDEO_EXTS, { maxDepth: 0, minBytes: 1024 });
    for (const f of files) {
      const prev = this.knownFiles.get(f.path);
      if (!prev || prev.size !== f.sizeBytes || prev.mtimeMs !== f.mtimeMs) {
        if (!this.pending.has(f.path)) {
          this.pending.set(f.path, {
            fullPath: f.path,
            size: f.sizeBytes,
            mtimeMs: f.mtimeMs,
            stableCount: 0,
            checking: false,
          });
        }
      }
    }
  }

  _checkPending() {
    for (const [fullPath, info] of Array.from(this.pending.entries())) {
      if (info.checking) continue;
      if (!this.watchDir || !isPathInsideScanRoot(fullPath, this.watchDir)) {
        this.pending.delete(fullPath);
        continue;
      }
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
          this._verifyAndEmit(fullPath, info);
        }
      } else {
        info.size = st.size;
        info.mtimeMs = st.mtimeMs;
        info.stableCount = 0;
      }
    }
  }

  _verifyAndEmit(fullPath, info) {
    const versionAtStart = this._configVersion;
    info.checking = true;
    Promise.resolve(this._checkFileUnlocked(fullPath))
      .then((unlocked) => {
        info.checking = false;
        if (this._configVersion !== versionAtStart || this.pending.get(fullPath) !== info) return;
        if (!unlocked) {
          info.stableCount = 1;
          return;
        }
        let st2;
        try {
          st2 = fs.statSync(fullPath);
        } catch {
          this.pending.delete(fullPath);
          return;
        }
        if (st2.size !== info.size || st2.mtimeMs !== info.mtimeMs || st2.size < 1024) {
          info.size = st2.size;
          info.mtimeMs = st2.mtimeMs;
          info.stableCount = 0;
          return;
        }
        this.pending.delete(fullPath);
        this.knownFiles.set(fullPath, { size: st2.size, mtimeMs: st2.mtimeMs });
        this.emit('new-video', {
          path: fullPath,
          fileName: path.basename(fullPath),
          sizeBytes: st2.size,
          mtimeMs: st2.mtimeMs,
        });
      })
      .catch(() => {
        info.checking = false;
        if (this.pending.get(fullPath) === info) info.stableCount = 1;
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
  DAW_PROCESS_REGEX_PS,
  DAW_PRO_NAME_REGEX_PS,
  WIN32_CSHARP_SOURCE,
  buildWorkerScript,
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
  checkSongDirTitleConsistency,
  DirectoryAudioWatcher,
  DirectoryVideoWatcher,
};
