import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import { pathToFileURL } from 'node:url';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const WebSocket = require('ws');
const { ToneSyncCore } = require('../server/appCore');
const { ProjectStore } = require('../server/projectStore');
const { startStandaloneServer } = require('../server/standalone');
const {
  HOTKEY_MAP,
  isValidHotkeyId,
  buildTriggerHotkeyScript,
  detectStudioOne,
  triggerStudioOneHotkey,
} = require('../server/studioOne');
const {
  isUncPath,
  validateLocalPathString,
  sanitizeSettingsPatch,
  sanitizeExportStemsOptions,
  sanitizeExportVideoOptions,
  sanitizeAlignmentPatch,
  resolveAllowedRevealPath,
  isTrustedRendererUrl,
  createLocalMediaRequestHandler,
  streamSafeMediaFile,
} = require('../server/security');
const { getBinaryPaths, runProcess } = require('../server/ffmpeg');
const { encodeStereoWav32Float } = require('../server/reverbIr');

const REPO_ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')), '..');

function httpRequest({ port, method = 'GET', reqPath = '/', headers = {}, body = null, useHttps = false }) {
  return new Promise((resolve, reject) => {
    const mod = useHttps ? https : http;
    const req = mod.request(
      {
        hostname: '127.0.0.1',
        port,
        path: reqPath,
        method,
        headers,
        ...(useHttps ? { rejectUnauthorized: false } : {}),
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const buf = Buffer.concat(chunks);
          resolve({
            status: res.statusCode,
            headers: res.headers,
            text: buf.toString('utf8'),
            buffer: buf,
          });
        });
      }
    );
    req.on('error', reject);
    if (body !== null) req.write(body);
    req.end();
  });
}

function sendRawHttp(port, rawPayload) {
  return new Promise((resolve, reject) => {
    const sock = net.createConnection({ host: '127.0.0.1', port }, () => {
      sock.write(rawPayload);
    });
    let data = '';
    sock.setTimeout(3000, () => {
      sock.destroy();
      resolve(data);
    });
    sock.on('data', (chunk) => {
      data += chunk.toString('utf8');
    });
    sock.on('end', () => resolve(data));
    sock.on('close', () => resolve(data));
    sock.on('error', (err) => {
      if (data) resolve(data);
      else reject(err);
    });
  });
}

function buildMultipart(filename, contentBuffer, fieldName = 'video', extraFields = []) {
  const boundary = '----ToneSyncRegressionBoundary987654';
  const parts = [];
  for (const [k, v] of extraFields) {
    parts.push(
      Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${k}"\r\n\r\n${v}\r\n`)
    );
  }
  parts.push(
    Buffer.from(
      `--${boundary}\r\nContent-Disposition: form-data; name="${fieldName}"; filename="${filename}"\r\nContent-Type: video/mp4\r\n\r\n`
    )
  );
  parts.push(contentBuffer);
  parts.push(Buffer.from(`\r\n--${boundary}--\r\n`));
  return { boundary, body: Buffer.concat(parts) };
}

function expectWsFailure(url, options = {}) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url, options);
    let settled = false;
    ws.once('open', () => {
      if (settled) return;
      settled = true;
      ws.close();
      reject(new Error(`Expected WebSocket failure for ${url}, but connection opened`));
    });
    ws.once('unexpected-response', (_req, res) => {
      if (settled) return;
      settled = true;
      res.resume();
      resolve({ statusCode: res.statusCode });
    });
    ws.once('error', (err) => {
      if (settled) return;
      settled = true;
      resolve({ error: err.message });
    });
  });
}

async function createMinimalValidMedia(dir) {
  const { ffmpegPath } = getBinaryPaths();
  const samples = new Float32Array(48000);
  for (let i = 0; i < samples.length; i++) {
    samples[i] = Math.sin((2 * Math.PI * 440 * i) / 48000) * 0.25;
  }
  const wavPath = path.join(dir, 'sample.wav');
  const irWavPath = path.join(dir, 'custom_ir.wav');
  const mp4Path = path.join(dir, 'sample.mp4');
  fs.writeFileSync(wavPath, encodeStereoWav32Float(samples, samples, 48000));
  fs.writeFileSync(irWavPath, encodeStereoWav32Float(samples.subarray(0, 4800), samples.subarray(0, 4800), 48000));

  await runProcess(ffmpegPath, [
    '-y', '-v', 'error',
    '-f', 'lavfi', '-i', 'color=c=0x111215:s=160x120:r=15:d=1',
    '-i', wavPath,
    '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p',
    '-c:a', 'aac', '-b:a', '96k',
    '-shortest',
    mp4Path,
  ]);
  return { wavPath, irWavPath, mp4Path };
}

async function testIssue10(tmpRoot, media) {
  console.log('=== [Issue #10] PowerShell Injection, Electron Sandbox/Nav/Permission, IPC Boundaries ===');

  // 10.1 PowerShell hotkey whitelist & prototype pollution & no ExecutionPolicy Bypass
  for (const validKey of Object.keys(HOTKEY_MAP)) {
    assert.equal(isValidHotkeyId(validKey), true, `Expected valid hotkey ${validKey}`);
    const { safeHotkeyId, script } = buildTriggerHotkeyScript(validKey);
    assert.equal(safeHotkeyId, validKey);
    assert.ok(!script.includes(`hotkey = "${validKey}"`), 'PowerShell script must not interpolate hotkeyId');
  }

  const badHotkeys = [
    'toString',
    'constructor',
    '__proto__',
    'valueOf',
    'hasOwnProperty',
    'numpad_multiply"; calc.exe; "',
    '$(Start-Process calc)',
    '',
    null,
    123,
  ];
  for (const bad of badHotkeys) {
    assert.equal(isValidHotkeyId(bad), false, `Must reject invalid hotkey: ${String(bad)}`);
    assert.throws(() => buildTriggerHotkeyScript(bad), 'buildTriggerHotkeyScript must throw on invalid hotkey');
    const res = await triggerStudioOneHotkey(bad);
    assert.equal(res.ok, false);
    assert.equal(res.reason, 'invalid_hotkey');
  }

  const studioOneSrc = fs.readFileSync(path.join(REPO_ROOT, 'server', 'studioOne.js'), 'utf8');
  assert.ok(!studioOneSrc.includes('ExecutionPolicy'), 'studioOne.js must not pass -ExecutionPolicy Bypass');
  assert.ok(!studioOneSrc.includes('hotkey = "${hotkeyId}"'), 'studioOne.js must not interpolate hotkeyId into PS');

  // Verify detectStudioOne still works cleanly without -ExecutionPolicy Bypass
  const s1Status = await detectStudioOne();
  assert.equal(typeof s1Status.running, 'boolean', 'detectStudioOne must return boolean running flag');

  // 10.2 ProjectStore settings validation & tampered sessions.json recovery
  const storeDir = path.join(tmpRoot, 'store_test');
  fs.mkdirSync(storeDir, { recursive: true });
  fs.writeFileSync(
    path.join(storeDir, 'sessions.json'),
    JSON.stringify({
      settings: {
        recordHotkey: 'numpad_multiply"; Write-Output PWNED; "',
        stopHotkey: 'toString',
        exportDir: '\\\\evil-server\\share\\exports',
        countdownSec: 'not_a_number',
        injectedField: 'evil',
      },
      takes: [],
    }),
    'utf8'
  );
  const store = new ProjectStore(storeDir);
  const loadedSettings = store.getState().settings;
  assert.equal(loadedSettings.recordHotkey, 'numpad_multiply', 'Tampered recordHotkey must reset to default');
  assert.equal(loadedSettings.stopHotkey, 'space', 'Tampered stopHotkey must reset to default');
  assert.ok(!loadedSettings.exportDir.startsWith('\\\\'), 'Tampered UNC exportDir must reset to default');
  assert.equal(loadedSettings.injectedField, undefined, 'Unknown settings key must be stripped on load');

  assert.throws(() => store.updateSettings({ recordHotkey: 'constructor' }));
  assert.throws(() => store.updateSettings({ stopHotkey: 'space"; whoami; "' }));
  assert.throws(() => store.updateSettings({ unknownKey: 123 }));
  assert.throws(() => store.updateSettings({ exportDir: '\\\\unc-host\\share' }));
  assert.throws(() => store.updateSettings({ countdownSec: '3' }));
  assert.throws(() => sanitizeSettingsPatch(['not', 'plain']));

  // 10.3 Export option sanitization & reveal-path whitelist
  assert.throws(() => sanitizeExportStemsOptions({ bundleDir: path.join(tmpRoot, 'pwn') }));
  assert.throws(() => sanitizeExportVideoOptions({ outputDir: path.join(tmpRoot, 'pwn') }));
  assert.throws(() => sanitizeExportVideoOptions({ outputPath: path.join(tmpRoot, 'pwn.mp4') }));
  assert.deepEqual(sanitizeExportStemsOptions({ trimMode: 'copy', includeBuiltInFx: false }), {
    trimMode: 'copy',
    includeBuiltInFx: false,
  });
  assert.deepEqual(sanitizeExportVideoOptions({ videoMode: 'trim_encode', audioCodec: 'aac' }), {
    videoMode: 'trim_encode',
    audioCodec: 'aac',
  });

  // 10.4 Electron main.js hardening & trusted renderer URL checks
  const rendererIndex = path.resolve(REPO_ROOT, 'renderer', 'index.html');
  assert.equal(isTrustedRendererUrl(pathToFileURL(rendererIndex).href, rendererIndex), true);
  assert.equal(isTrustedRendererUrl(pathToFileURL(path.join(tmpRoot, 'evil.html')).href, rendererIndex), false);
  assert.equal(isTrustedRendererUrl('https://evil.example/index.html', rendererIndex), false);
  assert.equal(isTrustedRendererUrl('data:text/html,<script>alert(1)</script>', rendererIndex), false);

  const mainSrc = fs.readFileSync(path.join(REPO_ROOT, 'electron', 'main.js'), 'utf8');
  assert.ok(mainSrc.includes('sandbox: true'), 'electron/main.js must enable sandbox: true');
  assert.ok(!mainSrc.includes('sandbox: false'), 'electron/main.js must not disable sandbox');
  assert.ok(mainSrc.includes("on('will-navigate'"), 'electron/main.js must guard will-navigate');
  assert.ok(mainSrc.includes('setWindowOpenHandler'), 'electron/main.js must block window open');
  assert.ok(mainSrc.includes('setPermissionRequestHandler'), 'electron/main.js must deny permission requests');
  const rawIpcHandles = mainSrc.match(/ipcMain\.handle\(/g) || [];
  assert.equal(rawIpcHandles.length, 1, 'All IPC channels must route through handleTrustedIpc wrapper');
  const trustedIpcHandles = mainSrc.match(/handleTrustedIpc\(/g) || [];
  assert.ok(trustedIpcHandles.length >= 23, `Expected >= 23 handleTrustedIpc calls, got ${trustedIpcHandles.length}`);

  // Verify reveal-path allowlist with real ToneSyncCore
  const core = new ToneSyncCore({ baseDir: path.join(tmpRoot, 'core_reveal'), httpPort: 0, httpsPort: 0 });
  await core.attachVideo(media.mp4Path);
  assert.throws(() => resolveAllowedRevealPath(core, '\\\\remote-host\\c$\\Windows'), 'Must reject UNC path');
  assert.throws(() => resolveAllowedRevealPath(core, path.join(REPO_ROOT, 'package.json')), 'Must reject untrusted path');
  const allowedExportDir = resolveAllowedRevealPath(core, core.exportsDir);
  assert.ok(allowedExportDir, 'Must allow registered exports directory');
  const allowedTakeVideo = resolveAllowedRevealPath(core, media.mp4Path);
  assert.ok(allowedTakeVideo, 'Must allow registered take video');
  console.log('Issue #10 checks PASSED');
}

async function testIssue11(tmpRoot, media) {
  console.log('=== [Issue #11] Local Media Server & Standalone HTTP Auth, Whitelist, Stream & CSRF ===');

  // Prepare workspace with renderer/ AND sibling renderer_evil/ to test prefix bypass!
  const standaloneBase = path.join(tmpRoot, 'standalone_ws');
  fs.mkdirSync(standaloneBase, { recursive: true });
  fs.cpSync(path.join(REPO_ROOT, 'renderer'), path.join(standaloneBase, 'renderer'), { recursive: true });
  const siblingDir = path.join(standaloneBase, 'renderer_evil');
  fs.mkdirSync(siblingDir, { recursive: true });
  fs.writeFileSync(path.join(siblingDir, 'secret.txt'), 'TOP_SECRET_SIBLING', 'utf8');
  fs.writeFileSync(path.join(standaloneBase, 'top_secret.txt'), 'TOP_SECRET_PARENT', 'utf8');

  const fakeDirAsMp4 = path.join(tmpRoot, 'dir_pretending.mp4');
  fs.mkdirSync(fakeDirAsMp4, { recursive: true });
  const unregisteredWav = path.join(tmpRoot, 'unregistered.wav');
  fs.copyFileSync(media.wavPath, unregisteredWav);

  // Part 1: Electron local media server handler live tests
  const coreLocal = new ToneSyncCore({ baseDir: path.join(tmpRoot, 'local_media_core'), httpPort: 0, httpsPort: 0 });
  await coreLocal.init();
  await coreLocal.attachVideo(media.mp4Path);
  await coreLocal.attachRawAudio(media.wavPath);
  const activeTake = coreLocal.store.getActiveTake();
  coreLocal.updateFx(activeTake.id, { enabled: true, reverbPreset: 'custom', customIrPath: media.irWavPath });

  const mediaToken = 'a'.repeat(64);
  const localMediaServer = http.createServer(
    createLocalMediaRequestHandler({ core: coreLocal, mediaToken })
  );
  await new Promise((resolve) => localMediaServer.listen(0, '127.0.0.1', resolve));
  const localPort = localMediaServer.address().port;

  try {
    // Missing/wrong token rejected
    const badTok = await httpRequest({ port: localPort, reqPath: `/media?token=wrong&path=${encodeURIComponent(media.mp4Path)}` });
    assert.equal(badTok.status, 403);

    // Arbitrary file read blocked (lan-key.pem & top_secret.txt)
    const keyPath = path.join(coreLocal.certDir, 'lan-key.pem');
    assert.ok(fs.existsSync(keyPath), 'lan-key.pem should exist after init');
    const readKey = await httpRequest({ port: localPort, reqPath: `/media?token=${mediaToken}&path=${encodeURIComponent(keyPath)}` });
    assert.equal(readKey.status, 403, 'Must block reading lan-key.pem via /media');

    const readUnreg = await httpRequest({ port: localPort, reqPath: `/media?token=${mediaToken}&path=${encodeURIComponent(unregisteredWav)}` });
    assert.equal(readUnreg.status, 403, 'Must block reading unregistered .wav via /media');

    const readDir = await httpRequest({ port: localPort, reqPath: `/media?token=${mediaToken}&path=${encodeURIComponent(fakeDirAsMp4)}` });
    assert.equal(readDir.status, 403, 'Must block directory path without crashing');

    // Custom IR arbitrary file read blocked
    const irKey = await httpRequest({
      port: localPort,
      reqPath: `/reverb-ir?token=${mediaToken}&preset=custom&customPath=${encodeURIComponent(keyPath)}`,
    });
    assert.equal(irKey.status, 403, 'Must block reading lan-key.pem via /reverb-ir');

    const irUnreg = await httpRequest({
      port: localPort,
      reqPath: `/reverb-ir?token=${mediaToken}&preset=custom&customPath=${encodeURIComponent(unregisteredWav)}`,
    });
    assert.equal(irUnreg.status, 403, 'Must block unregistered custom IR .wav');

    // Cross-origin web request blocked & NO wildcard CORS
    const evilOrigin = await httpRequest({
      port: localPort,
      reqPath: `/media?token=${mediaToken}&path=${encodeURIComponent(media.mp4Path)}`,
      headers: { Origin: 'https://evil.example' },
    });
    assert.equal(evilOrigin.status, 403, 'Must block external web Origin');
    assert.equal(evilOrigin.headers['access-control-allow-origin'], undefined);

    // Legitimate registered media works (no wildcard CORS)
    const okMedia = await httpRequest({
      port: localPort,
      reqPath: `/media?token=${mediaToken}&path=${encodeURIComponent(media.mp4Path)}`,
    });
    assert.equal(okMedia.status, 200);
    assert.equal(okMedia.headers['access-control-allow-origin'], undefined, 'Must not send ACAO:*');
    assert.equal(okMedia.headers['x-content-type-options'], 'nosniff');

    // Electron file:// origin allowed with exact origin, not *
    const fileOrigin = await httpRequest({
      port: localPort,
      reqPath: `/media?token=${mediaToken}&path=${encodeURIComponent(media.wavPath)}`,
      headers: { Origin: 'file://' },
    });
    assert.equal(fileOrigin.status, 200);
    assert.equal(fileOrigin.headers['access-control-allow-origin'], 'file://');

    // Valid range 206 & out-of-bounds range 416
    const rangeOk = await httpRequest({
      port: localPort,
      reqPath: `/media?token=${mediaToken}&path=${encodeURIComponent(media.mp4Path)}`,
      headers: { Range: 'bytes=0-15' },
    });
    assert.equal(rangeOk.status, 206);
    assert.equal(rangeOk.buffer.length, 16);

    const rangeBad = await httpRequest({
      port: localPort,
      reqPath: `/media?token=${mediaToken}&path=${encodeURIComponent(media.mp4Path)}`,
      headers: { Range: 'bytes=99999999-999999999' },
    });
    assert.equal(rangeBad.status, 416);

    // Registered custom IR & built-in IR succeed
    const irCustomOk = await httpRequest({
      port: localPort,
      reqPath: `/reverb-ir?token=${mediaToken}&preset=custom&customPath=${encodeURIComponent(media.irWavPath)}`,
    });
    assert.equal(irCustomOk.status, 200);
    const irPlateOk = await httpRequest({
      port: localPort,
      reqPath: `/reverb-ir?token=${mediaToken}&preset=plate&decay=1.5&preDelay=12`,
    });
    assert.equal(irPlateOk.status, 200);

    // Direct streamSafeMediaFile directory check (no EISDIR crash)
    const dirTestServer = http.createServer((req, res) => streamSafeMediaFile(req, res, tmpRoot));
    await new Promise((r) => dirTestServer.listen(0, '127.0.0.1', r));
    const dirStreamRes = await httpRequest({ port: dirTestServer.address().port, reqPath: '/' });
    assert.equal(dirStreamRes.status, 403, 'streamSafeMediaFile must reject directories safely');
    await new Promise((r) => dirTestServer.close(r));
  } finally {
    await new Promise((r) => localMediaServer.close(r));
    await coreLocal.shutdown();
  }

  // Part 2: Standalone HTTP Server live tests
  const standalone = await startStandaloneServer({
    port: 0,
    baseDir: standaloneBase,
    httpPort: 0,
    httpsPort: 0,
    maxBodyBytes: 4096,
  });
  const sPort = standalone.server.address().port;
  const sToken = standalone.sessionToken;

  try {
    assert.ok(sToken && sToken.length >= 64 && sToken !== 'local', 'Standalone must generate high-entropy sessionToken');

    await standalone.core.attachVideo(media.mp4Path);
    const stTake = standalone.core.store.getActiveTake();

    // Unauthenticated & old hardcoded 'local' token rejected
    assert.equal((await httpRequest({ port: sPort, reqPath: '/api/bootstrap' })).status, 401);
    assert.equal((await httpRequest({ port: sPort, reqPath: `/media?token=local&path=${encodeURIComponent(media.mp4Path)}` })).status, 401);
    assert.equal((await httpRequest({ port: sPort, reqPath: `/reverb-ir?preset=plate` })).status, 401);

    // Non-loopback Host header (DNS rebinding) rejected
    const badHost = await httpRequest({
      port: sPort,
      reqPath: '/api/bootstrap',
      headers: { Host: `evil.example:${sPort}`, 'X-ToneSync-Token': sToken },
    });
    assert.equal(badHost.status, 403);

    // Sibling prefix bypass & parent traversal blocked
    const siblingRes = await httpRequest({ port: sPort, reqPath: '/%2e%2e/renderer_evil/secret.txt' });
    assert.equal(siblingRes.status, 404, 'Must block sibling prefix directory bypass');
    const parentRes = await httpRequest({ port: sPort, reqPath: '/%2e%2e/top_secret.txt' });
    assert.equal(parentRes.status, 404, 'Must block parent path traversal');
    const badEnc = await httpRequest({ port: sPort, reqPath: '/%c0%af' });
    assert.equal(badEnc.status, 400, 'Must handle invalid percent-encoding cleanly');

    // Authenticated GET / sets HttpOnly SameSite=Strict cookie & GET /api/bootstrap works with cookie
    const indexRes = await httpRequest({ port: sPort, reqPath: `/?token=${encodeURIComponent(sToken)}` });
    assert.equal(indexRes.status, 200);
    const setCookie = String(indexRes.headers['set-cookie'] || '');
    assert.ok(setCookie.includes('HttpOnly') && setCookie.includes('SameSite=Strict'), 'Session cookie must be HttpOnly + SameSite=Strict');
    const cookieHeader = setCookie.split(';')[0];

    const bootWithCookie = await httpRequest({
      port: sPort,
      reqPath: '/api/bootstrap',
      headers: { Cookie: cookieHeader },
    });
    assert.equal(bootWithCookie.status, 200);
    assert.equal(JSON.parse(bootWithCookie.text).mediaToken, sToken);

    // CSRF protections on POST /api/*
    // 1) text/plain simple POST -> 415
    const csrfTextPlain = await httpRequest({
      port: sPort,
      method: 'POST',
      reqPath: '/api/update-settings',
      headers: { 'Content-Type': 'text/plain', 'X-ToneSync-Token': sToken },
      body: JSON.stringify({ countdownSec: 5 }),
    });
    assert.equal(csrfTextPlain.status, 415, 'POST with text/plain must be rejected');

    // 2) Cross-site Origin -> 403
    const csrfOrigin = await httpRequest({
      port: sPort,
      method: 'POST',
      reqPath: '/api/update-settings',
      headers: {
        'Content-Type': 'application/json',
        Origin: 'https://attacker.example',
        'X-ToneSync-Token': sToken,
      },
      body: JSON.stringify({ countdownSec: 5 }),
    });
    assert.equal(csrfOrigin.status, 403, 'Cross-origin POST must be rejected');

    // 3) Sec-Fetch-Site: cross-site -> 403
    const csrfFetchSite = await httpRequest({
      port: sPort,
      method: 'POST',
      reqPath: '/api/update-settings',
      headers: {
        'Content-Type': 'application/json',
        'Sec-Fetch-Site': 'cross-site',
        'X-ToneSync-Token': sToken,
      },
      body: JSON.stringify({ countdownSec: 5 }),
    });
    assert.equal(csrfFetchSite.status, 403, 'Cross-site Sec-Fetch-Site must be rejected');

    // 4) Cookie alone without X-ToneSync-Token header -> 401
    const csrfCookieOnly = await httpRequest({
      port: sPort,
      method: 'POST',
      reqPath: '/api/update-settings',
      headers: { 'Content-Type': 'application/json', Cookie: cookieHeader },
      body: JSON.stringify({ countdownSec: 5 }),
    });
    assert.equal(csrfCookieOnly.status, 401, 'POST must require explicit token header, not cookie alone');

    // 5) Oversized body -> 413
    const tooLarge = await httpRequest({
      port: sPort,
      method: 'POST',
      reqPath: '/api/create-take',
      headers: {
        'Content-Type': 'application/json',
        'X-ToneSync-Token': sToken,
        Origin: `http://127.0.0.1:${sPort}`,
      },
      body: JSON.stringify({ name: 'A'.repeat(6000) }),
    });
    assert.equal(tooLarge.status, 413, 'Oversized JSON body must return 413');

    // 6) Dangerous parameter overrides blocked
    const badHotkeyPost = await httpRequest({
      port: sPort,
      method: 'POST',
      reqPath: '/api/update-settings',
      headers: { 'Content-Type': 'application/json', 'X-ToneSync-Token': sToken },
      body: JSON.stringify({ recordHotkey: 'numpad_multiply"; calc.exe; "' }),
    });
    assert.equal(badHotkeyPost.status, 400);

    const badExportDir = await httpRequest({
      port: sPort,
      method: 'POST',
      reqPath: '/api/update-settings',
      headers: { 'Content-Type': 'application/json', 'X-ToneSync-Token': sToken },
      body: JSON.stringify({ exportDir: path.join(tmpRoot, 'outside_workspace_dir') }),
    });
    assert.equal(badExportDir.status, 403);

    const badStems = await httpRequest({
      port: sPort,
      method: 'POST',
      reqPath: '/api/export-stems',
      headers: { 'Content-Type': 'application/json', 'X-ToneSync-Token': sToken },
      body: JSON.stringify({ takeId: stTake.id, options: { bundleDir: path.join(tmpRoot, 'pwn_stems') } }),
    });
    assert.equal(badStems.status, 403);

    const badExportVid = await httpRequest({
      port: sPort,
      method: 'POST',
      reqPath: '/api/export-video',
      headers: { 'Content-Type': 'application/json', 'X-ToneSync-Token': sToken },
      body: JSON.stringify({ takeId: stTake.id, options: { outputPath: path.join(tmpRoot, 'pwn.mp4') } }),
    });
    assert.equal(badExportVid.status, 403);

    // 6b) Mixed-slash UNC & Win32 device path bypass attempts must be blocked everywhere
    const mixedUncPayloads = [
      '\\/127.0.0.1\\c$\\Windows',
      '/\\127.0.0.1/c$/Windows',
      '\\/?/C:/Windows/win.ini',
      '/\\.\\PhysicalDrive0',
      '\\\\127.0.0.1\\c$',
      '//127.0.0.1/c$',
    ];
    for (const badUnc of mixedUncPayloads) {
      assert.equal(isUncPath(badUnc), true, `isUncPath must detect ${badUnc}`);
      assert.throws(() => validateLocalPathString(badUnc, 'testPath'), /UNC|设备路径/);
      assert.throws(() => resolveAllowedRevealPath(standalone.core, badUnc), /UNC|非法/);
      const uncRes = await httpRequest({
        port: sPort,
        method: 'POST',
        reqPath: '/api/update-settings',
        headers: { 'Content-Type': 'application/json', 'X-ToneSync-Token': sToken },
        body: JSON.stringify({ studioOneSongDir: badUnc }),
      });
      assert.equal(uncRes.status, 403, `POST /api/update-settings must block mixed-slash UNC: ${badUnc}`);
    }
    assert.equal(isUncPath(media.mp4Path), false, 'Valid local media path must not be treated as UNC');
    assert.equal(isUncPath(''), false, 'Empty path must not be treated as UNC');
    assert.equal(
      standalone.core.store.getState().settings.studioOneSongDir,
      '',
      'Blocked UNC paths must never be persisted to settings'
    );

    // 6c) Alignment patch whitelist & strict numeric/boolean validation (prevents offsetMs.toFixed crash)
    for (const badPatch of [
      null,
      [],
      { offsetMs: 'not-a-num' },
      { offsetMs: NaN },
      { manualNudgeMs: Infinity },
      { postAlignNudgeMs: 9999999 },
      { locked: 'true' },
      { evilKey: 1 },
    ]) {
      assert.throws(
        () => sanitizeAlignmentPatch(badPatch),
        (err) => err && err.statusCode === 400,
        `sanitizeAlignmentPatch must reject ${JSON.stringify(badPatch)} with statusCode=400`
      );
    }
    const badAlignRes = await httpRequest({
      port: sPort,
      method: 'POST',
      reqPath: '/api/update-alignment',
      headers: { 'Content-Type': 'application/json', 'X-ToneSync-Token': sToken },
      body: JSON.stringify({ takeId: stTake.id, patch: { offsetMs: 'not-a-num', evilKey: 1 } }),
    });
    assert.equal(badAlignRes.status, 400, 'Invalid alignment patch must return HTTP 400');
    const stTakeAfterBadAlign = standalone.core.store.getState().takes.find((t) => t.id === stTake.id);
    assert.equal(typeof stTakeAfterBadAlign.alignment.offsetMs, 'number');
    assert.equal(stTakeAfterBadAlign.alignment.evilKey, undefined);
    const effAfterBadAlign = standalone.core.getEffectiveAudioAndOffset(stTakeAfterBadAlign);
    assert.equal(Number.isFinite(effAfterBadAlign.offsetMs), true);

    // 6d) Take name & takeId / mode type validation across ProjectStore & standalone API
    assert.throws(
      () => standalone.core.createTake({ evil: 1 }),
      (err) => err && err.statusCode === 400,
      'ProjectStore.createTake must reject non-string name with statusCode=400'
    );
    const badTypeRequests = [
      ['/api/create-take', { name: { evil: 1 } }],
      ['/api/rename-take', { takeId: stTake.id, name: { evil: 1 } }],
      ['/api/select-take', { takeId: { bad: 1 } }],
      ['/api/delete-take', { takeId: 12345 }],
      ['/api/set-audio-source', { takeId: stTake.id, mode: { bad: 1 } }],
      ['/api/update-alignment', { takeId: 12345, patch: { locked: true } }],
      ['/api/export-stems', { takeId: { bad: 1 } }],
      ['/api/export-video', { takeId: [] }],
    ];
    for (const [endpoint, payload] of badTypeRequests) {
      const badTypeRes = await httpRequest({
        port: sPort,
        method: 'POST',
        reqPath: endpoint,
        headers: { 'Content-Type': 'application/json', 'X-ToneSync-Token': sToken },
        body: JSON.stringify(payload),
      });
      assert.equal(badTypeRes.status, 400, `${endpoint} with invalid argument type must return HTTP 400`);
    }

    // 6e) Legacy corrupted sessions.json with non-string take.name & non-numeric alignment fields loads safely
    const legacyDir = path.join(tmpRoot, 'legacy_corrupt_take_fields');
    fs.mkdirSync(legacyDir, { recursive: true });
    fs.writeFileSync(
      path.join(legacyDir, 'sessions.json'),
      JSON.stringify({
        settings: {},
        activeTakeId: 'take_legacy_1',
        takes: [
          {
            id: 'take_legacy_1',
            name: { evil: 1 },
            rawAudioPath: media.wavPath,
            activeAudioSource: 'raw',
            alignment: {
              offsetMs: 'not-a-num',
              manualNudgeMs: null,
              postAlignNudgeMs: 'bad',
              locked: 'truthy',
              evilKey: 1,
            },
          },
        ],
      })
    );
    const legacyStore = new ProjectStore(legacyDir);
    const normalizedTake = legacyStore.getActiveTake();
    assert.equal(typeof normalizedTake.name, 'string', 'Corrupt non-string take.name must normalize to string');
    assert.equal(normalizedTake.alignment.offsetMs, 0);
    assert.equal(normalizedTake.alignment.manualNudgeMs, 0);
    assert.equal(normalizedTake.alignment.postAlignNudgeMs, 0);
    assert.equal(normalizedTake.alignment.evilKey, undefined);
    const legacyEff = standalone.core.getEffectiveAudioAndOffset({
      ...normalizedTake,
      alignment: { offsetMs: 'broken', manualNudgeMs: {}, postAlignNudgeMs: 'nan' },
    });
    assert.equal(legacyEff.offsetMs, 0, 'getEffectiveAudioAndOffset must never crash on corrupt alignment fields');

    // 7) Legitimate authenticated POST succeeds
    const okSettings = await httpRequest({
      port: sPort,
      method: 'POST',
      reqPath: '/api/update-settings',
      headers: {
        'Content-Type': 'application/json',
        'X-ToneSync-Token': sToken,
        Origin: `http://127.0.0.1:${sPort}`,
      },
      body: JSON.stringify({ countdownSec: 5 }),
    });
    assert.equal(okSettings.status, 200);
    assert.equal(JSON.parse(okSettings.text).settings.countdownSec, 5);

    // 8) Standalone /media & /reverb-ir whitelist + Range 416
    const stKeyPath = path.join(standalone.core.certDir, 'lan-key.pem');
    assert.equal(
      (await httpRequest({ port: sPort, reqPath: `/media?token=${encodeURIComponent(sToken)}&path=${encodeURIComponent(stKeyPath)}` })).status,
      403
    );
    assert.equal(
      (await httpRequest({ port: sPort, reqPath: `/media?token=${encodeURIComponent(sToken)}&path=${encodeURIComponent(media.mp4Path)}` })).status,
      200
    );
    assert.equal(
      (await httpRequest({
        port: sPort,
        reqPath: `/media?token=${encodeURIComponent(sToken)}&path=${encodeURIComponent(media.mp4Path)}`,
        headers: { Range: 'bytes=9999999-' },
      })).status,
      416
    );
    assert.equal(
      (await httpRequest({
        port: sPort,
        reqPath: `/reverb-ir?token=${encodeURIComponent(sToken)}&preset=custom&customPath=${encodeURIComponent(stKeyPath)}`,
      })).status,
      403
    );
    assert.equal(
      (await httpRequest({
        port: sPort,
        reqPath: `/reverb-ir?token=${encodeURIComponent(sToken)}&preset=plate`,
      })).status,
      200
    );
  } finally {
    await new Promise((r) => standalone.server.close(r));
    await standalone.core.shutdown();
  }

  console.log('Issue #11 checks PASSED');
}

async function testIssue12(tmpRoot, media) {
  console.log('=== [Issue #12] LAN Companion Pairing Auth, CSWSH, Upload Hardening & Crash Protection ===');

  const lanBase = path.join(tmpRoot, 'lan_test');
  const maxUploadBytes = 200 * 1024; // 200 KiB limit for fast limit testing
  const core = new ToneSyncCore({
    baseDir: lanBase,
    httpPort: 0,
    httpsPort: 0,
    maxUploadBytes,
    maxWsClients: 2,
  });
  await core.init();

  try {
    const snap = await core.getFullSnapshot();
    const httpPort = snap.lan.httpPort;
    const httpsPort = snap.lan.httpsPort;
    const token = snap.lan.pairingToken;
    assert.ok(token && token.length >= 24, 'LAN server must generate high-entropy pairingToken');
    assert.ok(snap.lan.httpUrl.includes(`?token=${encodeURIComponent(token)}`), 'httpUrl must carry pairing token');
    assert.ok(snap.lan.httpsUrl.includes(`?token=${encodeURIComponent(token)}`), 'httpsUrl must carry pairing token');

    // Verify private key mode: 0o600 in source
    const lanSrc = fs.readFileSync(path.join(REPO_ROOT, 'server', 'lanServer.js'), 'utf8');
    assert.ok(lanSrc.includes('mode: 0o600'), 'lan-key.pem must be written with mode 0o600');

    // 12.1 Unauthenticated HTTP routes rejected with 401
    assert.equal((await httpRequest({ port: httpPort, reqPath: '/' })).status, 401);
    assert.equal((await httpRequest({ port: httpPort, reqPath: '/mobile' })).status, 401);
    assert.equal((await httpRequest({ port: httpPort, reqPath: '/api/health' })).status, 401);
    assert.equal((await httpRequest({ port: httpPort, reqPath: '/?token=invalid_token' })).status, 401);
    assert.equal((await httpRequest({ port: httpsPort, reqPath: '/api/health', useHttps: true })).status, 401);

    // Authenticated GET / sets security headers + HttpOnly SameSite=Strict cookie + CSP nonce
    const pageRes = await httpRequest({ port: httpPort, reqPath: `/?token=${encodeURIComponent(token)}` });
    assert.equal(pageRes.status, 200);
    assert.equal(pageRes.headers['x-content-type-options'], 'nosniff');
    assert.equal(pageRes.headers['x-frame-options'], 'DENY');
    const csp = String(pageRes.headers['content-security-policy'] || '');
    assert.ok(csp.includes("script-src 'nonce-") && csp.includes("frame-ancestors 'none'"), 'CSP with nonce required');
    const cookieStr = String(pageRes.headers['set-cookie'] || '');
    assert.ok(cookieStr.includes('HttpOnly') && cookieStr.includes('SameSite=Strict'), 'LAN cookie must be HttpOnly + SameSite=Strict');
    assert.ok(pageRes.text.includes('panelHttpsHandoff') && pageRes.text.includes('/api/ca.cer'), 'HTTP page must render HTTPS handoff with Root CA link');
    const lanCookie = cookieStr.split(';')[0];

    // HTTPS cookie includes Secure attribute and full WebCam companion page sends X-ToneSync-Token header
    const httpsPageRes = await httpRequest({
      port: httpsPort,
      reqPath: `/?token=${encodeURIComponent(token)}`,
      useHttps: true,
    });
    assert.equal(httpsPageRes.status, 200);
    assert.ok(String(httpsPageRes.headers['set-cookie'] || '').includes('Secure'), 'HTTPS LAN cookie must include Secure');
    assert.ok(httpsPageRes.text.includes('X-ToneSync-Token'), 'HTTPS mobile companion page must send token header on upload');
    assert.ok(httpsPageRes.text.includes('panelWebCam') && !httpsPageRes.text.includes('panelNative'), 'HTTPS page must serve WebCam-only companion');

    // Cookie-authenticated /api/health works
    const healthCookie = await httpRequest({
      port: httpPort,
      reqPath: '/api/health',
      headers: { Cookie: lanCookie },
    });
    assert.equal(healthCookie.status, 200);

    // 12.2 WebSocket auth, Origin (CSWSH) check, maxWsClients limit & token rotation
    const wsNoTok = await expectWsFailure(`ws://127.0.0.1:${httpPort}/ws`);
    assert.equal(wsNoTok.statusCode, 401, 'WS without token must fail with 401');

    const wsEvilOrigin = await expectWsFailure(
      `ws://127.0.0.1:${httpPort}/ws?token=${encodeURIComponent(token)}`,
      { headers: { Origin: 'https://evil.example' } }
    );
    assert.equal(wsEvilOrigin.statusCode, 403, 'WS with cross-site Origin must fail with 403');

    const wsNullOrigin = await expectWsFailure(
      `ws://127.0.0.1:${httpPort}/ws?token=${encodeURIComponent(token)}`,
      { headers: { Origin: 'null' } }
    );
    assert.equal(wsNullOrigin.statusCode, 403, 'WS with Origin: null must fail with 403');

    // Open up to maxWsClients = 2, 3rd must fail with 429
    const wsOrigin = `http://127.0.0.1:${httpPort}`;
    const ws1 = new WebSocket(`ws://127.0.0.1:${httpPort}/ws?token=${encodeURIComponent(token)}`, {
      headers: { Origin: wsOrigin },
    });
    await new Promise((resolve, reject) => {
      ws1.once('open', resolve);
      ws1.once('error', reject);
    });
    const ws2 = new WebSocket(`ws://127.0.0.1:${httpPort}/ws`, {
      headers: { Origin: wsOrigin, Cookie: lanCookie },
    });
    await new Promise((resolve, reject) => {
      ws2.once('open', resolve);
      ws2.once('error', reject);
    });
    const ws3Fail = await expectWsFailure(`ws://127.0.0.1:${httpPort}/ws?token=${encodeURIComponent(token)}`, {
      headers: { Origin: wsOrigin },
    });
    assert.equal(ws3Fail.statusCode, 429, 'Exceeding maxWsClients must fail with 429');

    // Rotate pairing token -> disconnects old clients & invalidates old token
    const ws1Closed = new Promise((resolve) => ws1.once('close', (code) => resolve(code)));
    const rotated = core.rotateLanPairingToken();
    const closeCode = await ws1Closed;
    assert.equal(closeCode, 1008, 'Rotating pairing token must close existing WS clients');
    assert.notEqual(rotated.pairingToken, token, 'Rotated token must differ from old token');
    assert.equal((await httpRequest({ port: httpPort, reqPath: `/api/health?token=${encodeURIComponent(token)}` })).status, 401);
    const activeToken = rotated.pairingToken;
    assert.equal((await httpRequest({ port: httpPort, reqPath: `/api/health?token=${encodeURIComponent(activeToken)}` })).status, 200);

    // 12.3 Crash resilience: malformed Host & non-multipart Content-Type must NOT crash server
    const rawBadHost = await sendRawHttp(httpPort, 'GET /api/health HTTP/1.1\r\nHost: bad host:invalid\r\nConnection: close\r\n\r\n');
    assert.ok(rawBadHost.includes('400'), `Expected 400 for malformed Host, got: ${rawBadHost.slice(0, 80)}`);

    const rawBadWsHost = await sendRawHttp(
      httpPort,
      'GET /ws HTTP/1.1\r\nHost: bad host:invalid\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n'
    );
    assert.ok(rawBadWsHost.includes('400'), `Expected 400 for malformed WS Host, got: ${rawBadWsHost.slice(0, 80)}`);

    const noCtUpload = await httpRequest({
      port: httpPort,
      method: 'POST',
      reqPath: '/api/upload-video',
      headers: { 'X-ToneSync-Token': activeToken },
      body: 'raw data without content type',
    });
    assert.equal(noCtUpload.status, 400, 'Upload without Content-Type must return 400, not crash');

    const jsonCtUpload = await httpRequest({
      port: httpPort,
      method: 'POST',
      reqPath: '/api/upload-video',
      headers: { 'X-ToneSync-Token': activeToken, 'Content-Type': 'application/json' },
      body: '{"bad":true}',
    });
    assert.equal(jsonCtUpload.status, 400, 'Upload with application/json must return 400, not crash');

    // Cross-site upload blocked
    const validFileBuf = fs.readFileSync(media.mp4Path);
    const mpCross = buildMultipart('clip.mp4', validFileBuf);
    const crossUpload = await httpRequest({
      port: httpPort,
      method: 'POST',
      reqPath: '/api/upload-video',
      headers: {
        'X-ToneSync-Token': activeToken,
        Origin: 'https://evil.example',
        'Content-Type': `multipart/form-data; boundary=${mpCross.boundary}`,
        'Content-Length': mpCross.body.length,
      },
      body: mpCross.body,
    });
    assert.equal(crossUpload.status, 403, 'Cross-origin upload must return 403');

    // 12.4 Dangerous file extensions & NTFS ADS rejected with ZERO files written
    const dangerousNames = [
      'trojan.exe',
      'run.bat',
      'script.ps1',
      'shell.cmd',
      'shortcut.lnk',
      'payload.hta',
      'no_extension',
      'video.mp4:hidden.exe',
      'evil.exe:.mp4',
    ];
    for (const badName of dangerousNames) {
      const mp = buildMultipart(badName, Buffer.from('not-allowed'));
      const res = await httpRequest({
        port: httpPort,
        method: 'POST',
        reqPath: '/api/upload-video',
        headers: {
          'X-ToneSync-Token': activeToken,
          Origin: wsOrigin,
          'Content-Type': `multipart/form-data; boundary=${mp.boundary}`,
          'Content-Length': mp.body.length,
        },
        body: mp.body,
      });
      assert.equal(res.status, 400, `Dangerous filename ${badName} must be rejected with 400`);
    }
    assert.equal(fs.readdirSync(core.uploadsDir).length, 0, 'No dangerous files may be written to uploadsDir');

    // 12.5 Oversized file rejected with 413 & partial file deleted
    const oversizedBuf = Buffer.alloc(maxUploadBytes + 4096, 0x41);
    const mpBig = buildMultipart('huge.mp4', oversizedBuf);
    const bigRes = await httpRequest({
      port: httpPort,
      method: 'POST',
      reqPath: '/api/upload-video',
      headers: {
        'X-ToneSync-Token': activeToken,
        Origin: wsOrigin,
        'Content-Type': `multipart/form-data; boundary=${mpBig.boundary}`,
        'Content-Length': mpBig.body.length,
      },
      body: mpBig.body,
    });
    assert.equal(bigRes.status, 413, 'Oversized upload must return 413');
    assert.equal(fs.readdirSync(core.uploadsDir).length, 0, 'Oversized partial file must be cleaned up');

    // 12.6 Invalid video disguised as .mp4 -> probeMedia fails BEFORE HTTP 200 -> 422 & cleaned up from uploadsDir
    const errorEvPromise = new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Expected error event for fake mp4')), 6000);
      core.once('event', (ev) => {
        if (ev.type === 'error') {
          clearTimeout(timer);
          resolve(ev);
        }
      });
    });
    const mpFake = buildMultipart('fake_corrupt.mp4', Buffer.from('this is definitely not an mp4 video'));
    const fakeRes = await httpRequest({
      port: httpPort,
      method: 'POST',
      reqPath: '/api/upload-video',
      headers: {
        'X-ToneSync-Token': activeToken,
        Origin: wsOrigin,
        'Content-Type': `multipart/form-data; boundary=${mpFake.boundary}`,
        'Content-Length': mpFake.body.length,
      },
      body: mpFake.body,
    });
    assert.equal(fakeRes.status, 422, 'Corrupt uploaded video failing probeMedia must return HTTP 422 before 200');
    const fakeBody = JSON.parse(fakeRes.text);
    assert.equal(fakeBody.ok, false);
    assert.equal(fakeBody.path, undefined, 'Response must not expose server disk path');
    await errorEvPromise;
    assert.equal(
      fs.readdirSync(core.uploadsDir).length,
      0,
      'Invalid uploaded video failing probeMedia must be unlinked from uploadsDir'
    );

    // 12.7 Valid .mp4 upload succeeds, does not leak server path, and attaches to active take
    const uploadedEvPromise = new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Expected iphone-video-uploaded event')), 6000);
      const onEv = (ev) => {
        if (ev.type === 'iphone-video-uploaded') {
          clearTimeout(timer);
          core.off('event', onEv);
          resolve(ev);
        }
      };
      core.on('event', onEv);
    });
    const mpValid = buildMultipart('valid_guitar.mp4', validFileBuf);
    const okUpload = await httpRequest({
      port: httpPort,
      method: 'POST',
      reqPath: '/api/upload-video',
      headers: {
        'X-ToneSync-Token': activeToken,
        Origin: wsOrigin,
        'Content-Type': `multipart/form-data; boundary=${mpValid.boundary}`,
        'Content-Length': mpValid.body.length,
      },
      body: mpValid.body,
    });
    assert.equal(okUpload.status, 200);
    const okBody = JSON.parse(okUpload.text);
    assert.equal(okBody.ok, true);
    assert.equal(okBody.path, undefined, 'Upload JSON must not leak local absolute path');
    assert.ok(okBody.fileName && !okBody.fileName.includes(path.sep), 'Upload JSON must return basename only');
    await uploadedEvPromise;
    assert.equal(fs.existsSync(path.join(core.uploadsDir, okBody.fileName)), true);
  } finally {
    await core.shutdown();
  }

  console.log('Issue #12 checks PASSED');
}

async function main() {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'tonesync-reg-s1-'));
  try {
    const media = await createMinimalValidMedia(tmpRoot);
    await testIssue10(tmpRoot, media);
    await testIssue11(tmpRoot, media);
    await testIssue12(tmpRoot, media);
    console.log('\nALL REGRESSION TESTS FOR ISSUES #10, #11, #12 PASSED!');
  } finally {
    try {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    } catch {}
  }
}

main().catch((err) => {
  console.error('REGRESSION FAILED:', err);
  process.exit(1);
});
