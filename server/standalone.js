/**
 * Optional standalone local HTTP server serving both the Desktop Studio UI and its API.
 * Enables browser preview/testing and fallback browser usage without Electron.
 */
const http = require('http');
const fs = require('fs');
const path = require('path');
const { ToneSyncCore } = require('./appCore');
const { detectStudioOne } = require('./studioOne');

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.mp4': 'video/mp4',
  '.mov': 'video/quicktime',
  '.wav': 'audio/wav',
};

function readBodyJson(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      if (!raw) return resolve({});
      try { resolve(JSON.parse(raw)); } catch (err) { reject(err); }
    });
    req.on('error', reject);
  });
}

function streamFile(req, res, targetPath) {
  if (!targetPath || !fs.existsSync(targetPath)) {
    res.writeHead(404);
    res.end('Not found');
    return;
  }
  const stat = fs.statSync(targetPath);
  const ext = path.extname(targetPath).toLowerCase();
  const ct = MIME[ext] || 'application/octet-stream';
  const range = req.headers.range;
  if (range) {
    const m = /bytes=(\d*)-(\d*)/.exec(range);
    const start = m && m[1] ? parseInt(m[1], 10) : 0;
    const end = m && m[2] ? Math.min(parseInt(m[2], 10), stat.size - 1) : stat.size - 1;
    res.writeHead(206, {
      'Content-Range': `bytes ${start}-${end}/${stat.size}`,
      'Accept-Ranges': 'bytes',
      'Content-Length': end - start + 1,
      'Content-Type': ct,
    });
    fs.createReadStream(targetPath, { start, end }).pipe(res);
  } else {
    res.writeHead(200, { 'Content-Length': stat.size, 'Accept-Ranges': 'bytes', 'Content-Type': ct });
    fs.createReadStream(targetPath).pipe(res);
  }
}

function parseQueryNumber(raw) {
  if (raw === null || raw === '') return undefined;
  const n = Number(raw);
  return Number.isFinite(n) ? n : undefined;
}

async function startStandaloneServer({ port = 38480, baseDir = path.join(__dirname, '..') } = {}) {
  const core = new ToneSyncCore({ baseDir });
  await core.init();
  const rendererDir = path.join(baseDir, 'renderer');

  const server = http.createServer(async (req, res) => {
    const urlObj = new URL(req.url, `http://127.0.0.1:${port}`);
    const p = urlObj.pathname;

    try {
      if (req.method === 'GET' && p === '/media') {
        streamFile(req, res, urlObj.searchParams.get('path'));
        return;
      }
      if (req.method === 'GET' && p === '/reverb-ir') {
        const filePath = await core.getReverbIrFileAsync({
          presetId: urlObj.searchParams.get('preset') || 'plate',
          decaySec: parseQueryNumber(urlObj.searchParams.get('decay')),
          preDelayMs: parseQueryNumber(urlObj.searchParams.get('preDelay')),
          customIrPath: urlObj.searchParams.get('customPath') || null,
        });
        streamFile(req, res, filePath);
        return;
      }
      if (req.method === 'GET' && p === '/api/bootstrap') {
        const snap = await core.getFullSnapshot();
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ...snap, mediaBaseUrl: `http://127.0.0.1:${server.address().port}`, mediaToken: 'local' }));
        return;
      }
      if (req.method === 'POST' && p.startsWith('/api/')) {
        const body = await readBodyJson(req);
        let result = null;
        if (p === '/api/update-settings') result = await core.updateSettings(body);
        else if (p === '/api/create-take') { core.createTake(body.name); result = await core.getFullSnapshot(); }
        else if (p === '/api/select-take') { core.selectTake(body.takeId); result = await core.getFullSnapshot(); }
        else if (p === '/api/rename-take') { core.renameTake(body.takeId, body.name); result = await core.getFullSnapshot(); }
        else if (p === '/api/delete-take') { core.deleteTake(body.takeId); result = await core.getFullSnapshot(); }
        else if (p === '/api/attach-video') { await core.attachVideo(body.filePath, body.takeId); result = await core.getFullSnapshot(); }
        else if (p === '/api/attach-raw-audio') { await core.attachRawAudio(body.filePath, body.takeId); result = await core.getFullSnapshot(); }
        else if (p === '/api/attach-processed-audio') { await core.attachProcessedAudio(body.filePath, body.takeId, body.mode); result = await core.getFullSnapshot(); }
        else if (p === '/api/set-audio-source') { core.setActiveAudioSource(body.takeId, body.mode); result = await core.getFullSnapshot(); }
        else if (p === '/api/auto-align') {
          await core.runAutoAlign(body.takeId);
          const snap = await core.getFullSnapshot();
          const waveforms = await core.getTakeWaveforms(snap.activeTakeId);
          result = { ...snap, waveforms };
        }
        else if (p === '/api/update-alignment') { core.updateAlignment(body.takeId, body.patch); result = await core.getFullSnapshot(); }
        else if (p === '/api/get-waveforms') { result = await core.getTakeWaveforms(body.takeId); }
        else if (p === '/api/update-fx') { core.updateFx(body.takeId, body.fxPatch); result = await core.getFullSnapshot(); }
        else if (p === '/api/update-trim') { core.updateTrim(body.takeId, body.trimPatch); result = await core.getFullSnapshot(); }
        else if (p === '/api/start-recording') { result = await core.startSyncedRecording('desktop'); }
        else if (p === '/api/stop-recording') { result = await core.stopSyncedRecording('desktop'); }
        else if (p === '/api/refresh-studio-one') { core.studioOneStatus = await detectStudioOne(); result = await core.getFullSnapshot(); }
        else if (p === '/api/export-stems') {
          const r = await core.exportAlignedStems(body.takeId, body.options);
          result = { bundle: r.bundle, snapshot: await core.getFullSnapshot() };
        }
        else if (p === '/api/export-video') {
          const r = await core.exportFinalVideo(body.takeId, body.options);
          result = { exportRecord: r.exportRecord, snapshot: await core.getFullSnapshot() };
        }
        else {
          res.writeHead(404);
          res.end(JSON.stringify({ error: 'Unknown endpoint' }));
          return;
        }
        const mediaBaseUrl = `http://127.0.0.1:${server.address().port}`;
        if (result && typeof result === 'object' && 'activeTake' in result) {
          result = { ...result, mediaBaseUrl, mediaToken: 'local' };
        } else if (result && result.snapshot) {
          result.snapshot = { ...result.snapshot, mediaBaseUrl, mediaToken: 'local' };
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(result));
        return;
      }

      // Static renderer assets
      const rel = p === '/' ? 'index.html' : p.replace(/^\/+/, '');
      const full = path.join(rendererDir, rel);
      if (full.startsWith(rendererDir) && fs.existsSync(full) && fs.statSync(full).isFile()) {
        streamFile(req, res, full);
        return;
      }
      res.writeHead(404);
      res.end('Not found');
    } catch (err) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: err.message }));
    }
  });

  await new Promise((resolve) => server.listen(port, '127.0.0.1', resolve));
  const actualPort = server.address().port;
  return { server, core, url: `http://127.0.0.1:${actualPort}` };
}

if (require.main === module) {
  startStandaloneServer().then(({ url }) => {
    console.log(`ToneSync Studio standalone preview listening at ${url}`);
  });
}

module.exports = { startStandaloneServer };
