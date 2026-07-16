#!/usr/bin/env node
const http = require('http');
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const os = require('os');

let CFG = {};
try { CFG = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'config.json'), 'utf8')); } catch {}

const PORT = Number(process.env.PORT) || CFG.port || 3131;
const HISTORY_FILE = path.join(__dirname, 'history.json');
const REPO_ROOT = path.join(__dirname, '..');
// Command playbooks: one <id>.md per command, inlined as the claude -p prompt.
const COMMANDS_DIR = CFG.commandsDir || path.join(__dirname, '..', 'commands');

// --lan exposes the UI to the local network (team dashboard); default stays
// loopback-only. Runs executed here use THIS machine's auth/identity.
const LAN_MODE = process.argv.includes('--lan');
const BIND_ADDR = LAN_MODE ? '0.0.0.0' : '127.0.0.1';

// Metrics collector — refreshes ui/metrics.json in the background so the
// dashboard reads are instant. Failures never affect command runs.
const collector = require('./collector');
const DEMO_MODE = process.argv.includes('--demo'); // synthetic data — never run the collector
const METRICS_REFRESH_MS = 30 * 60 * 1000;
let collectorRunning = false;
async function refreshMetrics(reason) {
  if (DEMO_MODE) return collector.loadMetrics();
  if (collectorRunning) return null;
  collectorRunning = true;
  try { return await collector.collect(); }
  catch (e) { console.error(`metrics refresh failed (${reason}):`, e.message); return null; }
  finally { collectorRunning = false; }
}

// Resolve claude.exe directly so we can use shell:false (avoids shell escaping
// issues with URLs containing & and bypasses the 8191-char cmd.exe arg limit).
function findClaudeExe() {
  if (process.platform !== 'win32') return 'claude';
  try {
    const { execSync } = require('child_process');
    const cmdPath = execSync('where claude.cmd', { encoding: 'utf8', stdio: ['ignore','pipe','ignore'] })
      .split('\n')[0].trim();
    const exe = path.join(path.dirname(cmdPath),
      'node_modules', '@anthropic-ai', 'claude-code', 'bin', 'claude.exe');
    if (fs.existsSync(exe)) return exe;
  } catch {}
  return 'claude.cmd'; // fallback
}
const CLAUDE_EXE = findClaudeExe();

function buildPrompt(command, url, url2) {
  const mdPath = path.join(COMMANDS_DIR, `${command}.md`);
  const content = fs.readFileSync(mdPath, 'utf8');
  const args = [url, url2].filter(Boolean).join(' ');
  return content.replace(/[$]ARGUMENTS/g, args);
}

const activeProcs = new Map(); // id -> { proc, res }

// Kill any run started by the same client tab so a new run supersedes the old.
// Client tags itself with X-Client-Id (persists in localStorage).
const runsByClient = new Map(); // clientId -> Set<id>

function killRun(id, reason = 'superseded') {
  const rec = activeProcs.get(id);
  if (!rec) return false;
  try { rec.proc.kill(); } catch {}
  try { rec.res.write(`event: cancelled\ndata: ${JSON.stringify({ id, reason })}\n\n`); } catch {}
  try { rec.res.end(); } catch {}
  activeProcs.delete(id);
  return true;
}

function loadHistory() {
  try { return JSON.parse(fs.readFileSync(HISTORY_FILE, 'utf8')); }
  catch { return []; }
}

function saveHistory(h) {
  fs.writeFileSync(HISTORY_FILE, JSON.stringify(h, null, 2));
}

function send(res, code, obj) {
  res.writeHead(code, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(obj));
}

function readBody(req) {
  return new Promise(resolve => {
    let b = '';
    req.on('data', c => b += c);
    req.on('end', () => resolve(b));
  });
}

const CT = {
  '.html':  'text/html; charset=utf-8',
  '.js':    'application/javascript; charset=utf-8',
  '.css':   'text/css; charset=utf-8',
  '.svg':   'image/svg+xml',
  '.json':  'application/json; charset=utf-8',
  '.woff2': 'font/woff2',
};

function serveStatic(res, filePath) {
  try {
    const ext = path.extname(filePath).toLowerCase();
    const body = fs.readFileSync(filePath);
    res.writeHead(200, {
      'Content-Type': CT[ext] || 'application/octet-stream',
      // Vendored assets are versioned by their filename — cache aggressively.
      // HTML is 1min so edits show up.
      'Cache-Control': ext === '.html' ? 'no-cache' : 'public, max-age=86400',
    });
    res.end(body);
  } catch {
    send(res, 404, { error: 'not found' });
  }
}

const server = http.createServer(async (req, res) => {
  // Localhost-only tool; no CORS needed.
  const url = req.url.split('?')[0];

  // Static
  if (req.method === 'GET' && url === '/') {
    return serveStatic(res, path.join(__dirname, 'index.html'));
  }
  if (req.method === 'GET' && url === '/marked.min.js') {
    return serveStatic(res, path.join(__dirname, 'marked.min.js'));
  }
  // Bundled fonts — path-traversal-guarded
  if (req.method === 'GET' && url.startsWith('/assets/')) {
    const assetsRoot = path.join(__dirname, 'assets');
    const fp = path.normalize(path.join(__dirname, decodeURIComponent(url)));
    if (!fp.startsWith(assetsRoot + path.sep)) return send(res, 404, { error: 'not found' });
    return serveStatic(res, fp);
  }

  // Metrics — served from disk (collector keeps it fresh); never blocks.
  if (req.method === 'GET' && url === '/metrics') {
    const m = collector.loadMetrics();
    if (!m) return send(res, 200, { pending: true, refreshing: collectorRunning });
    m.refreshing = collectorRunning;
    m.snapshots = collector.loadSnapshots().slice(-90);
    return send(res, 200, m);
  }

  if (req.method === 'POST' && url === '/metrics/refresh') {
    if (collectorRunning) return send(res, 202, { refreshing: true });
    const m = await refreshMetrics('manual');
    return send(res, m ? 200 : 500, m || { error: 'refresh failed — see server log' });
  }

  // History
  if (req.method === 'GET' && url === '/history') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify(loadHistory()));
  }

  if (req.method === 'DELETE' && url.startsWith('/history/')) {
    const id = url.split('/')[2];
    saveHistory(loadHistory().filter(h => h.id !== id));
    return send(res, 200, { ok: true });
  }

  if (req.method === 'DELETE' && url === '/history') {
    saveHistory([]);
    return send(res, 200, { ok: true });
  }

  // Cancel a running command
  if (req.method === 'DELETE' && url.startsWith('/run/')) {
    const id = url.split('/')[2];
    const killed = killRun(id, 'cancelled');
    return send(res, killed ? 200 : 404, { ok: killed });
  }

  // /stdin endpoint removed — claude runs in -p mode with stdio:ignore, so
  // interactive input was never delivered. Returning 410 makes the removal explicit.
  if (url.startsWith('/stdin/')) {
    return send(res, 410, { error: 'stdin not supported; -p mode is one-shot' });
  }

  // Run — SSE stream
  if (req.method === 'POST' && url === '/run') {
    const body = await readBody(req);
    let payload;
    try { payload = JSON.parse(body); }
    catch { return send(res, 400, { error: 'invalid JSON' }); }
    const { command, url: convUrl, url2, specs, runBy } = payload;
    if (!command) return send(res, 400, { error: 'command is required' });

    // Supersede: if this client had a run in flight, kill it.
    const clientId = req.headers['x-client-id'] || 'anon';
    const prev = runsByClient.get(clientId);
    if (prev) {
      for (const oldId of prev) killRun(oldId, 'superseded');
      runsByClient.delete(clientId);
    }

    const id = Date.now().toString(36) + Math.random().toString(36).slice(2, 6);

    let prompt;
    try { prompt = buildPrompt(command, convUrl, url2); }
    catch (e) { return send(res, 400, { error: `command not found: ${command}` }); }
    if (specs && specs.trim()) {
      prompt += `\n\n---\n**Additional context from operator:**\n${specs.trim()}`;
    }

    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      'Connection': 'keep-alive',
      'X-Accel-Buffering': 'no',
    });

    const sse = (event, data) => {
      try { res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`); } catch {}
    };

    const displayPrompt = `/ops:${command}${convUrl ? ' ' + convUrl : ''}${url2 ? ' ' + url2 : ''}`;
    sse('start', { id, command, url: convUrl, url2, prompt: displayPrompt });

    const startedAt = Date.now();
    const entry = {
      id, command,
      url: convUrl || '',
      url2: url2 || '',
      specs: specs || '',
      runBy: (runBy || '').slice(0, 40),
      prompt: displayPrompt,
      timestamp: new Date().toISOString(),
      output: '',
      stderr: '',
      status: 'running'
    };

    const proc = spawn(CLAUDE_EXE, ['-p', prompt, '--dangerously-skip-permissions'], {
      cwd: REPO_ROOT,
      env: { ...process.env, FORCE_COLOR: '0' },
      windowsHide: true,
      shell: false,
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    activeProcs.set(id, { proc, res });
    if (!runsByClient.has(clientId)) runsByClient.set(clientId, new Set());
    runsByClient.get(clientId).add(id);

    const stripAnsi = s => s.replace(/\x1B\[[0-9;]*[a-zA-Z]/g, '');

    proc.stdout.on('data', chunk => {
      const text = stripAnsi(chunk.toString());
      entry.output += text;
      sse('output', { text });
    });

    proc.stderr.on('data', chunk => {
      const text = stripAnsi(chunk.toString());
      entry.stderr += text;
      sse('stderr', { text });
    });

    proc.on('close', code => {
      const rec = activeProcs.get(id);
      activeProcs.delete(id);
      runsByClient.get(clientId)?.delete(id);
      entry.status = code === 0 ? 'done' : (rec ? 'error' : 'cancelled');
      entry.exitCode = code;
      entry.duration = Date.now() - startedAt; // ms — the ledger shows mm:ss
      sse('done', { code, id, status: entry.status });
      try { res.end(); } catch {}

      // Only persist runs the user didn't cancel — cancelled = noise
      if (entry.status !== 'cancelled') {
        const history = loadHistory();
        history.unshift(entry);
        saveHistory(history.slice(0, 200));
      }
    });

    proc.on('error', err => {
      entry.stderr += `\nError starting claude: ${err.message}\n`;
      sse('stderr', { text: `\nError starting claude: ${err.message}\n` });
      sse('done', { code: -1, id, status: 'error' });
      activeProcs.delete(id);
      runsByClient.get(clientId)?.delete(id);
      try { res.end(); } catch {}
    });

    req.on('close', () => {
      // Client disconnected — kill the process
      if (activeProcs.has(id)) killRun(id, 'client-disconnect');
    });

    return;
  }

  send(res, 404, { error: 'not found' });
});

server.on('error', err => {
  if (err.code === 'EADDRINUSE') {
    const addr = `http://localhost:${PORT}`;
    console.log(`\n  Already running — opening ${addr}\n`);
    openBrowser(addr);
    process.exit(0);
  }
  console.error(err);
  process.exit(1);
});

function openBrowser(addr) {
  if (process.argv.includes('--no-open')) return;
  const p = process.platform === 'win32'
    ? spawn('cmd', ['/c', 'start', addr], { detached: true, shell: false })
    : process.platform === 'darwin'
      ? spawn('open', [addr], { detached: true })
      : spawn('xdg-open', [addr], { detached: true });
  p.unref();
}

server.listen(PORT, BIND_ADDR, () => {
  const addr = `http://localhost:${PORT}`;
  console.log(`\n  OpsDeck  →  ${addr}${LAN_MODE ? '  (LAN mode — reachable by the team)' : ''}\n`);
  openBrowser(addr);
  // Warm the dashboard, then keep it fresh.
  refreshMetrics('startup');
  setInterval(() => refreshMetrics('interval'), METRICS_REFRESH_MS).unref();
});
// metrics: see ui/METRICS.md
