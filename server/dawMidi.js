/**
 * Zero-native-dependency Mackie Control Universal (MCU) bidirectional MIDI bridge for
 * Studio Pro 8 / Studio One Pro using Windows `winmm.dll` via persistent PowerShell C# P/Invoke.
 *
 * MCU Transport Note mappings (Channel 1 / 0x90):
 *  - Stop:   0x5D (93)
 *  - Play:   0x5E (94)
 *  - Record: 0x5F (95)
 */
const { spawn } = require('child_process');
const EventEmitter = require('events');
const { triggerStudioOneHotkey } = require('./studioOne');

const MCU_NOTE_STOP = 0x5d;
const MCU_NOTE_PLAY = 0x5e;
const MCU_NOTE_RECORD = 0x5f;

const MIDI_RESP_PREFIX = '__TONESYNC_MIDI_RESP__:';
const MIDI_EVENT_PREFIX = '__TONESYNC_MIDI__:';

function packNoteOn(note, velocity = 0x7f, channel = 0) {
  const status = 0x90 | (channel & 0x0f);
  const d1 = note & 0x7f;
  const d2 = velocity & 0x7f;
  return (status | (d1 << 8) | (d2 << 16)) >>> 0;
}

function parseMcuMidiMessage(dwMsg) {
  const val = Number(dwMsg) >>> 0;
  const status = val & 0xff;
  const msgType = status & 0xf0;
  const channel = status & 0x0f;
  const note = (val >> 8) & 0x7f;
  const velocity = (val >> 16) & 0x7f;

  if (channel !== 0 || (msgType !== 0x90 && msgType !== 0x80)) {
    return null;
  }

  let led = null;
  if (note === MCU_NOTE_RECORD) led = 'record';
  else if (note === MCU_NOTE_PLAY) led = 'play';
  else if (note === MCU_NOTE_STOP) led = 'stop';
  else return null;

  const active = msgType === 0x90 && velocity > 0;
  return { status, channel, note, velocity, led, active };
}

const WINMM_MIDI_CSHARP_SOURCE = `
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;

public class ToneSyncWinMmMidi {
  public const uint CALLBACK_FUNCTION = 0x00030000;
  public const uint MIM_DATA = 0x3C3;

  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  public struct MIDIOUTCAPS {
    public ushort wMid;
    public ushort wPid;
    public uint vDriverVersion;
    [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 32)]
    public string szPname;
    public ushort wTechnology;
    public ushort wVoices;
    public ushort wNotes;
    public ushort wChannelMask;
    public uint dwSupport;
  }

  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  public struct MIDIINCAPS {
    public ushort wMid;
    public ushort wPid;
    public uint vDriverVersion;
    [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 32)]
    public string szPname;
    public uint dwSupport;
  }

  public delegate void MidiInProc(IntPtr hMidiIn, uint wMsg, IntPtr dwInstance, IntPtr dwParam1, IntPtr dwParam2);

  [DllImport("winmm.dll")] public static extern uint midiOutGetNumDevs();
  [DllImport("winmm.dll", CharSet = CharSet.Unicode)] public static extern uint midiOutGetDevCaps(UIntPtr uDeviceID, out MIDIOUTCAPS lpMidiOutCaps, uint cbMidiOutCaps);
  [DllImport("winmm.dll")] public static extern uint midiOutOpen(out IntPtr lphmo, uint uDeviceID, IntPtr dwCallback, IntPtr dwCallbackInstance, uint dwFlags);
  [DllImport("winmm.dll")] public static extern uint midiOutShortMsg(IntPtr hmo, uint dwMsg);
  [DllImport("winmm.dll")] public static extern uint midiOutClose(IntPtr hmo);

  [DllImport("winmm.dll")] public static extern uint midiInGetNumDevs();
  [DllImport("winmm.dll", CharSet = CharSet.Unicode)] public static extern uint midiInGetDevCaps(UIntPtr uDeviceID, out MIDIINCAPS lpMidiInCaps, uint cbMidiInCaps);
  [DllImport("winmm.dll")] public static extern uint midiInOpen(out IntPtr lphmi, uint uDeviceID, MidiInProc dwCallback, IntPtr dwCallbackInstance, uint dwFlags);
  [DllImport("winmm.dll")] public static extern uint midiInStart(IntPtr hmi);
  [DllImport("winmm.dll")] public static extern uint midiInStop(IntPtr hmi);
  [DllImport("winmm.dll")] public static extern uint midiInReset(IntPtr hmi);
  [DllImport("winmm.dll")] public static extern uint midiInClose(IntPtr hmi);

  private static IntPtr _hOut = IntPtr.Zero;
  private static IntPtr _hIn = IntPtr.Zero;
  private static MidiInProc _inCallback = null;
  private static GCHandle _callbackHandle;
  private static readonly object _outLock = new object();

  public static string[] ListOutputPorts() {
    uint n = midiOutGetNumDevs();
    var list = new List<string>();
    for (uint i = 0; i < n; i++) {
      MIDIOUTCAPS caps;
      if (midiOutGetDevCaps((UIntPtr)i, out caps, (uint)Marshal.SizeOf(typeof(MIDIOUTCAPS))) == 0) {
        list.Add(caps.szPname ?? ("MIDI Out " + i));
      }
    }
    return list.ToArray();
  }

  public static string[] ListInputPorts() {
    uint n = midiInGetNumDevs();
    var list = new List<string>();
    for (uint i = 0; i < n; i++) {
      MIDIINCAPS caps;
      if (midiInGetDevCaps((UIntPtr)i, out caps, (uint)Marshal.SizeOf(typeof(MIDIINCAPS))) == 0) {
        list.Add(caps.szPname ?? ("MIDI In " + i));
      }
    }
    return list.ToArray();
  }

  public static bool OpenOutputByName(string portName) {
    CloseOutput();
    if (string.IsNullOrWhiteSpace(portName)) return false;
    string[] ports = ListOutputPorts();
    for (uint i = 0; i < ports.Length; i++) {
      if (string.Equals(ports[i], portName, StringComparison.OrdinalIgnoreCase)) {
        IntPtr h;
        uint rc = midiOutOpen(out h, i, IntPtr.Zero, IntPtr.Zero, 0);
        if (rc == 0) {
          _hOut = h;
          return true;
        }
        return false;
      }
    }
    return false;
  }

  public static void CloseOutput() {
    if (_hOut != IntPtr.Zero) {
      try { midiOutClose(_hOut); } catch {}
      _hOut = IntPtr.Zero;
    }
  }

  public static uint SendShortMessage(uint dwMsg) {
    if (_hOut == IntPtr.Zero) return 1;
    return midiOutShortMsg(_hOut, dwMsg);
  }

  private static void OnMidiIn(IntPtr hMidiIn, uint wMsg, IntPtr dwInstance, IntPtr dwParam1, IntPtr dwParam2) {
    if (wMsg == MIM_DATA) {
      uint raw = (uint)dwParam1.ToInt64();
      lock (_outLock) {
        Console.Out.WriteLine("${MIDI_EVENT_PREFIX}{\\"dwMsg\\":" + raw + "}");
        Console.Out.Flush();
      }
    }
  }

  public static bool OpenInputByName(string portName) {
    CloseInput();
    if (string.IsNullOrWhiteSpace(portName)) return false;
    string[] ports = ListInputPorts();
    for (uint i = 0; i < ports.Length; i++) {
      if (string.Equals(ports[i], portName, StringComparison.OrdinalIgnoreCase)) {
        _inCallback = new MidiInProc(OnMidiIn);
        _callbackHandle = GCHandle.Alloc(_inCallback);
        IntPtr h;
        uint rc = midiInOpen(out h, i, _inCallback, IntPtr.Zero, CALLBACK_FUNCTION);
        if (rc == 0) {
          _hIn = h;
          midiInStart(_hIn);
          return true;
        }
        if (_callbackHandle.IsAllocated) _callbackHandle.Free();
        _inCallback = null;
        return false;
      }
    }
    return false;
  }

  public static void CloseInput() {
    if (_hIn != IntPtr.Zero) {
      try { midiInStop(_hIn); } catch {}
      try { midiInReset(_hIn); } catch {}
      try { midiInClose(_hIn); } catch {}
      _hIn = IntPtr.Zero;
    }
    if (_callbackHandle.IsAllocated) {
      try { _callbackHandle.Free(); } catch {}
    }
    _inCallback = null;
  }

  public static void CloseAll() {
    CloseOutput();
    CloseInput();
  }
}
`;

const WINMM_CSHARP_B64 = Buffer.from(WINMM_MIDI_CSHARP_SOURCE, 'utf8').toString('base64');

function buildMidiWorkerScript() {
  return [
    "$ErrorActionPreference = 'Stop'",
    "$ProgressPreference = 'SilentlyContinue'",
    '$utf8NoBom = New-Object System.Text.UTF8Encoding($false)',
    '[Console]::InputEncoding = $utf8NoBom',
    '[Console]::OutputEncoding = $utf8NoBom',
    '$OutputEncoding = $utf8NoBom',
    'function Ensure-ToneSyncMidi($b64) {',
    "  if (-not ('ToneSyncWinMmMidi' -as [type])) {",
    '    $src = [System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String([string]$b64))',
    '    Add-Type -TypeDefinition $src -Language CSharp',
    '  }',
    '}',
    'function Emit-Resp($obj) {',
    '  $json = $obj | ConvertTo-Json -Compress -Depth 6',
    `  [Console]::Out.WriteLine('${MIDI_RESP_PREFIX}' + $json)`,
    '  [Console]::Out.Flush()',
    '}',
    'while ($true) {',
    '  $line = [Console]::In.ReadLine()',
    '  if ($null -eq $line) { break }',
    '  if ([string]::IsNullOrWhiteSpace($line)) { continue }',
    '  $reqId = 0',
    '  try {',
    '    $req = $line | ConvertFrom-Json',
    '    $reqId = $req.id',
    '    Ensure-ToneSyncMidi $req.csharpB64',
    '    $op = [string]$req.op',
    "    if ($op -eq 'list') {",
    '      $outs = @([ToneSyncWinMmMidi]::ListOutputPorts())',
    '      $ins = @([ToneSyncWinMmMidi]::ListInputPorts())',
    '      Emit-Resp ([PSCustomObject]@{ id = $reqId; ok = $true; data = [PSCustomObject]@{ outputs = $outs; inputs = $ins } })',
    "    } elseif ($op -eq 'open') {",
    '      $outOk = if ($req.outPort) { [ToneSyncWinMmMidi]::OpenOutputByName([string]$req.outPort) } else { [ToneSyncWinMmMidi]::CloseOutput(); $false }',
    '      $inOk = if ($req.inPort) { [ToneSyncWinMmMidi]::OpenInputByName([string]$req.inPort) } else { [ToneSyncWinMmMidi]::CloseInput(); $false }',
    '      Emit-Resp ([PSCustomObject]@{ id = $reqId; ok = $true; data = [PSCustomObject]@{ outConnected = [bool]$outOk; inConnected = [bool]$inOk } })',
    "    } elseif ($op -eq 'send') {",
    '      $rc = [ToneSyncWinMmMidi]::SendShortMessage([UInt32]$req.dwMsg)',
    '      Emit-Resp ([PSCustomObject]@{ id = $reqId; ok = ($rc -eq 0); data = [PSCustomObject]@{ rc = [int]$rc }; error = if ($rc -ne 0) { "midiOutShortMsg failed: " + $rc } else { $null } })',
    "    } elseif ($op -eq 'close') {",
    '      [ToneSyncWinMmMidi]::CloseAll()',
    '      Emit-Resp ([PSCustomObject]@{ id = $reqId; ok = $true; data = [PSCustomObject]@{ closed = $true } })',
    '    } else {',
    '      Emit-Resp ([PSCustomObject]@{ id = $reqId; ok = $false; error = ("Unknown op: " + $op) })',
    '    }',
    '  } catch {',
    '    Emit-Resp ([PSCustomObject]@{ id = $reqId; ok = $false; error = $_.Exception.Message })',
    '  }',
    '}',
    "if ('ToneSyncWinMmMidi' -as [type]) { [ToneSyncWinMmMidi]::CloseAll() }",
  ].join('\n');
}

class WinMmMidiDriver extends EventEmitter {
  constructor() {
    super();
    this.child = null;
    this.buffer = '';
    this.nextId = 1;
    this.pending = new Map();
    this._csharpSent = false;
    this._exitHooked = false;
    this._onExit = () => this.dispose();
  }

  get platformSupported() {
    return process.platform === 'win32';
  }

  _ensureStarted() {
    if (this.child && !this.child.killed && this.child.exitCode === null) return;
    const encoded = Buffer.from(buildMidiWorkerScript(), 'utf16le').toString('base64');
    const child = spawn(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-OutputFormat', 'Text', '-EncodedCommand', encoded],
      { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] }
    );
    this.child = child;
    this.buffer = '';
    this._csharpSent = false;
    if (!this._exitHooked) {
      this._exitHooked = true;
      process.once('exit', this._onExit);
    }

    if (child.stdin) child.stdin.on('error', () => {});
    if (child.stdout) child.stdout.on('error', () => {});
    if (child.stderr) child.stderr.on('error', () => {});

    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      this.buffer += chunk;
      let idx;
      while ((idx = this.buffer.indexOf('\n')) !== -1) {
        const line = this.buffer.slice(0, idx).replace(/\r$/, '').replace(/^\uFEFF/, '');
        this.buffer = this.buffer.slice(idx + 1);
        if (line.startsWith(MIDI_EVENT_PREFIX)) {
          try {
            const ev = JSON.parse(line.slice(MIDI_EVENT_PREFIX.length));
            if (ev && typeof ev.dwMsg === 'number') {
              this.emit('midi-message', ev.dwMsg >>> 0);
            }
          } catch {}
          continue;
        }
        if (line.startsWith(MIDI_RESP_PREFIX)) {
          let msg;
          try {
            msg = JSON.parse(line.slice(MIDI_RESP_PREFIX.length));
          } catch {
            continue;
          }
          const entry = this.pending.get(msg.id);
          if (!entry) continue;
          clearTimeout(entry.timer);
          this.pending.delete(msg.id);
          this._updateRefState();
          if (msg.ok) {
            if (entry.sentCsharp) this._csharpSent = true;
            entry.resolve(msg.data);
          } else {
            entry.reject(new Error(msg.error || 'WinMM MIDI worker error'));
          }
        }
      }
    });

    child.stderr.on('data', () => {});

    const onTerm = (reason) => {
      if (this.child === child) this.child = null;
      for (const [id, entry] of Array.from(this.pending.entries())) {
        clearTimeout(entry.timer);
        this.pending.delete(id);
        entry.reject(new Error(reason));
      }
    };
    child.on('error', (err) => onTerm(`MIDI worker error: ${err.message}`));
    child.on('exit', (code) => onTerm(`MIDI worker exited (${code})`));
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

  _request(payload, timeoutMs = 8000) {
    if (!this.platformSupported) {
      return Promise.reject(new Error('WinMM MIDI 仅支持 Windows'));
    }
    this._ensureStarted();
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (!this.pending.has(id)) return;
        this.pending.delete(id);
        this.dispose();
        reject(new Error('WinMM MIDI 调用超时'));
      }, timeoutMs);
      if (timer.unref) timer.unref();
      const sentCsharp = !this._csharpSent;
      this.pending.set(id, { resolve, reject, timer, sentCsharp });
      this._updateRefState();
      try {
        const wire = sentCsharp ? { ...payload, id, csharpB64: WINMM_CSHARP_B64 } : { ...payload, id };
        this.child.stdin.write(JSON.stringify(wire) + '\n', 'utf8');
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(id);
        this._updateRefState();
        reject(err);
      }
    });
  }

  async listPorts() {
    if (!this.platformSupported) {
      return { inputs: [], outputs: [], platformSupported: false };
    }
    try {
      const data = await this._request({ op: 'list' }, 10000);
      return {
        inputs: Array.isArray(data?.inputs) ? data.inputs : [],
        outputs: Array.isArray(data?.outputs) ? data.outputs : [],
        platformSupported: true,
      };
    } catch (err) {
      return { inputs: [], outputs: [], platformSupported: true, error: err.message };
    }
  }

  async openPorts({ outPort = '', inPort = '' } = {}) {
    if (!this.platformSupported) {
      return { outConnected: false, inConnected: false };
    }
    if (!outPort && !inPort) {
      if (this.child) {
        await this._request({ op: 'close' }, 4000).catch(() => {});
      }
      return { outConnected: false, inConnected: false };
    }
    return this._request({ op: 'open', outPort, inPort }, 10000);
  }

  async sendShortMessage(dwMsg) {
    return this._request({ op: 'send', dwMsg: dwMsg >>> 0 }, 4000);
  }

  dispose() {
    const child = this.child;
    this.child = null;
    for (const [id, entry] of Array.from(this.pending.entries())) {
      clearTimeout(entry.timer);
      this.pending.delete(id);
      entry.reject(new Error('MIDI worker disposed'));
    }
    if (child) {
      try { if (child.stdin && !child.stdin.destroyed) child.stdin.end(); } catch {}
      try { if (!child.killed && child.exitCode === null) child.kill(); } catch {}
    }
  }
}

class DawTransportController extends EventEmitter {
  constructor({ midiDriver = null, hotkeyTrigger = null, ledTimeoutMs = 800 } = {}) {
    super();
    this.midi = midiDriver || new WinMmMidiDriver();
    this._triggerHotkey = typeof hotkeyTrigger === 'function' ? hotkeyTrigger : triggerStudioOneHotkey;
    this.ledTimeoutMs = Math.max(50, Number(ledTimeoutMs) || 800);

    this.mode = 'auto'; // 'auto' | 'mcu_midi' | 'win32_hotkey'
    this.midiOutPort = '';
    this.midiInPort = '';
    this.recordHotkey = 'numpad_multiply';
    this.stopHotkey = 'space';
    this.midiOutConnected = false;
    this.midiInConnected = false;

    this.ledState = {
      recordLed: false,
      playLed: false,
      stopLed: false,
      updatedAtMs: 0,
    };

    this._onMidiMessage = (dwMsg) => this._handleIncomingMidi(dwMsg);
    if (typeof this.midi.on === 'function') {
      this.midi.on('midi-message', this._onMidiMessage);
    }
  }

  _handleIncomingMidi(dwMsg) {
    const parsed = parseMcuMidiMessage(dwMsg);
    if (!parsed) return;
    const prev = { ...this.ledState };
    if (parsed.led === 'record') this.ledState.recordLed = parsed.active;
    else if (parsed.led === 'play') this.ledState.playLed = parsed.active;
    else if (parsed.led === 'stop') this.ledState.stopLed = parsed.active;
    this.ledState.updatedAtMs = Date.now();

    if (
      prev.recordLed !== this.ledState.recordLed ||
      prev.playLed !== this.ledState.playLed ||
      prev.stopLed !== this.ledState.stopLed
    ) {
      this.emit('led-changed', { ...this.ledState });
    }
  }

  async configure({ mode, midiOutPort, midiInPort, recordHotkey, stopHotkey } = {}) {
    if (mode && ['auto', 'mcu_midi', 'win32_hotkey'].includes(mode)) {
      this.mode = mode;
    }
    if (typeof recordHotkey === 'string' && recordHotkey) this.recordHotkey = recordHotkey;
    if (typeof stopHotkey === 'string' && stopHotkey) this.stopHotkey = stopHotkey;

    const nextOut = typeof midiOutPort === 'string' ? midiOutPort.trim() : this.midiOutPort;
    const nextIn = typeof midiInPort === 'string' ? midiInPort.trim() : this.midiInPort;
    const portsChanged = nextOut !== this.midiOutPort || nextIn !== this.midiInPort;
    this.midiOutPort = nextOut;
    this.midiInPort = nextIn;

    if (this.mode === 'win32_hotkey' || (!this.midiOutPort && !this.midiInPort)) {
      if (this.midiOutConnected || this.midiInConnected) {
        await this.midi.openPorts({ outPort: '', inPort: '' }).catch(() => {});
      }
      this.midiOutConnected = false;
      this.midiInConnected = false;
      return this.getStatus();
    }

    if (portsChanged || !this.midiOutConnected) {
      try {
        const res = await this.midi.openPorts({ outPort: this.midiOutPort, inPort: this.midiInPort });
        this.midiOutConnected = Boolean(res?.outConnected);
        this.midiInConnected = Boolean(res?.inConnected);
      } catch {
        this.midiOutConnected = false;
        this.midiInConnected = false;
      }
    }
    return this.getStatus();
  }

  async listPorts() {
    return this.midi.listPorts();
  }

  getActiveTransport() {
    if (this.mode === 'mcu_midi') return 'mcu_midi';
    if (this.mode === 'auto' && this.midiOutConnected) return 'mcu_midi';
    return 'win32_hotkey';
  }

  getStatus() {
    return {
      mode: this.mode,
      activeTransport: this.getActiveTransport(),
      midiOutPort: this.midiOutPort,
      midiInPort: this.midiInPort,
      midiOutConnected: this.midiOutConnected,
      midiInConnected: this.midiInConnected,
      platformSupported: Boolean(this.midi.platformSupported),
      ledState: { ...this.ledState },
    };
  }

  async _sendMcuMomentaryButton(note) {
    await this.midi.sendShortMessage(packNoteOn(note, 0x7f));
    await new Promise((r) => setTimeout(r, 15));
    await this.midi.sendShortMessage(packNoteOn(note, 0x00));
  }

  _waitForLed(predicate, timeoutMs = this.ledTimeoutMs) {
    if (predicate(this.ledState)) return Promise.resolve(true);
    return new Promise((resolve) => {
      const onChange = (state) => {
        if (predicate(state)) {
          clearTimeout(timer);
          this.off('led-changed', onChange);
          resolve(true);
        }
      };
      const timer = setTimeout(() => {
        this.off('led-changed', onChange);
        resolve(false);
      }, timeoutMs);
      this.on('led-changed', onChange);
    });
  }

  async startRecording() {
    const shouldTryMcu = this.mode === 'mcu_midi' || (this.mode === 'auto' && this.midiOutPort);
    if (shouldTryMcu) {
      if (!this.midiOutConnected && this.midiOutPort) {
        await this.configure({ midiOutPort: this.midiOutPort, midiInPort: this.midiInPort });
      }
      if (this.midiOutConnected) {
        try {
          await this._sendMcuMomentaryButton(MCU_NOTE_RECORD);
          if (this.midiInConnected) {
            const confirmed = await this._waitForLed((s) => s.recordLed === true, this.ledTimeoutMs);
            if (!confirmed) {
              return {
                ok: true,
                transport: 'mcu_midi',
                warning: 'mcu_record_led_timeout',
                message: '已发送 MCU 录音指令，但 800ms 内未收到 Record LED 反馈，请检查 Studio Pro 音轨是否开启 Record Arm',
              };
            }
          }
          return {
            ok: true,
            transport: 'mcu_midi',
            ledConfirmed: this.midiInConnected ? Boolean(this.ledState.recordLed) : null,
            dawName: 'Studio Pro (MCU)',
          };
        } catch (err) {
          if (this.mode === 'mcu_midi') {
            return {
              ok: false,
              transport: 'mcu_midi',
              reason: 'mcu_send_failed',
              message: `MCU MIDI 发送录音指令失败: ${err.message}`,
            };
          }
          // mode === 'auto': fall back cleanly to Win32 hotkey
        }
      } else if (this.mode === 'mcu_midi') {
        return {
          ok: false,
          transport: 'mcu_midi',
          reason: 'midi_port_not_connected',
          message: '未连接到 MCU MIDI 输出端口，请在设置中选择虚拟 MIDI 端口（如 loopMIDI）或切换为自动模式',
        };
      }
    }

    const res = await this._triggerHotkey(this.recordHotkey || 'numpad_multiply');
    return {
      ...res,
      transport: 'win32_hotkey',
      ...(shouldTryMcu ? { fallbackFrom: 'mcu_midi' } : {}),
    };
  }

  async stopRecording() {
    const shouldTryMcu = this.mode === 'mcu_midi' || (this.mode === 'auto' && this.midiOutPort);
    if (shouldTryMcu) {
      if (!this.midiOutConnected && this.midiOutPort) {
        await this.configure({ midiOutPort: this.midiOutPort, midiInPort: this.midiInPort });
      }
      if (this.midiOutConnected) {
        try {
          await this._sendMcuMomentaryButton(MCU_NOTE_STOP);
          return {
            ok: true,
            transport: 'mcu_midi',
            dawName: 'Studio Pro (MCU)',
          };
        } catch (err) {
          if (this.mode === 'mcu_midi') {
            return {
              ok: false,
              transport: 'mcu_midi',
              reason: 'mcu_send_failed',
              message: `MCU MIDI 发送停止指令失败: ${err.message}`,
            };
          }
        }
      } else if (this.mode === 'mcu_midi') {
        return {
          ok: false,
          transport: 'mcu_midi',
          reason: 'midi_port_not_connected',
          message: '未连接到 MCU MIDI 输出端口',
        };
      }
    }

    const res = await this._triggerHotkey(this.stopHotkey || 'space');
    return {
      ...res,
      transport: 'win32_hotkey',
      ...(shouldTryMcu ? { fallbackFrom: 'mcu_midi' } : {}),
    };
  }

  dispose() {
    if (typeof this.midi.off === 'function') {
      this.midi.off('midi-message', this._onMidiMessage);
    }
    if (typeof this.midi.dispose === 'function') {
      this.midi.dispose();
    }
    this.midiOutConnected = false;
    this.midiInConnected = false;
  }
}

async function listMidiPorts() {
  const driver = new WinMmMidiDriver();
  try {
    return await driver.listPorts();
  } finally {
    driver.dispose();
  }
}

module.exports = {
  MCU_NOTE_STOP,
  MCU_NOTE_PLAY,
  MCU_NOTE_RECORD,
  WINMM_MIDI_CSHARP_SOURCE,
  packNoteOn,
  parseMcuMidiMessage,
  WinMmMidiDriver,
  DawTransportController,
  listMidiPorts,
};
