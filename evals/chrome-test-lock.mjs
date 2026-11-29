import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';

const LOCK_PATH = path.join(os.tmpdir(), 'veycraft-chrome-e2e.lock');
const DEFAULT_STALE_MS = 120_000;
const DEFAULT_WAIT_MS = 120_000;
const POLL_MS = 75;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

function tryReadLock(lockPath) {
  try {
    const raw = fs.readFileSync(lockPath, 'utf8');
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

function releaseLockIfOwned(lockPath, nonce) {
  try {
    const current = tryReadLock(lockPath);
    if (current && current.nonce === nonce) {
      fs.unlinkSync(lockPath);
    }
  } catch {
    // Already removed or released.
  }
}

/**
 * Cross-process file lock that serializes real Chrome E2E tests across parallel
 * `node --test` worker processes without touching production CDP behavior.
 * Automatically recovers stale locks left by crashed or interrupted processes.
 */
export async function withChromeTestLock(label, fn, {
  lockPath = LOCK_PATH,
  timeoutMs = DEFAULT_WAIT_MS,
  staleMs = DEFAULT_STALE_MS,
  cooldownMs = 150,
} = {}) {
  const nonce = crypto.randomBytes(12).toString('hex');
  const deadline = Date.now() + timeoutMs;
  let acquired = false;

  while (!acquired) {
    const payload = JSON.stringify({
      pid: process.pid,
      nonce,
      label: String(label || 'chrome-e2e'),
      acquired_at: new Date().toISOString(),
      acquired_ms: Date.now(),
    });
    try {
      const fd = fs.openSync(lockPath, 'wx', 0o600);
      try {
        fs.writeSync(fd, payload, 0, 'utf8');
      } finally {
        fs.closeSync(fd);
      }
      acquired = true;
      break;
    } catch (err) {
      if (err?.code !== 'EEXIST') throw err;
    }

    const existing = tryReadLock(lockPath);
    let shouldBreakStale = false;
    if (existing) {
      const ageMs = Date.now() - Number(existing.acquired_ms || 0);
      const alive = isPidAlive(Number(existing.pid));
      if (!alive || ageMs > staleMs) {
        shouldBreakStale = true;
      }
    } else {
      try {
        const st = fs.statSync(lockPath);
        if (Date.now() - st.mtimeMs > 5000) shouldBreakStale = true;
      } catch {
        // Lock disappeared between openSync and statSync; retry immediately.
      }
    }

    if (shouldBreakStale) {
      try { fs.unlinkSync(lockPath); } catch { /* raced another waiter */ }
      continue;
    }

    if (Date.now() >= deadline) {
      throw new Error(`Timed out after ${timeoutMs}ms waiting for Chrome E2E lock (${lockPath}) held by ${JSON.stringify(existing)}.`);
    }
    await sleep(POLL_MS);
  }

  const exitCleanup = () => releaseLockIfOwned(lockPath, nonce);
  process.once('exit', exitCleanup);

  try {
    return await fn();
  } finally {
    if (cooldownMs > 0) await sleep(cooldownMs);
    releaseLockIfOwned(lockPath, nonce);
    process.removeListener('exit', exitCleanup);
  }
}

export function getFreeLocalPort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

function probeLocalCdp(port, endpointPath) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: endpointPath, method: 'GET' }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { body += c; });
      res.on('end', () => resolve({ status: res.statusCode, body }));
    });
    req.setTimeout(1500, () => req.destroy(new Error('timeout')));
    req.on('error', reject);
    req.end();
  });
}

/**
 * Launches an isolated headless Chrome instance bound strictly to 127.0.0.1 on
 * a unique free port and unique temporary user-data-dir, waiting until both
 * `/json/version` and a page target in `/json/list` are ready.
 */
export async function launchIsolatedHeadlessChrome({
  browserBin,
  profileDir,
  port = null,
  timeoutMs = 15_000,
  closeCdpBrowserImpl = null,
  root = null,
  home = null,
} = {}) {
  if (!browserBin) throw new Error('browserBin is required to launch isolated headless Chrome.');
  if (!profileDir) throw new Error('profileDir is required to launch isolated headless Chrome.');
  const cdpPort = port || await getFreeLocalPort();
  fs.mkdirSync(profileDir, { recursive: true });

  // When CI smoke tests redirect HOME/USERPROFILE to an empty temp directory,
  // Chrome's OS Keychain (macOS) and DPAPI/COM sandbox (Windows) can stall even
  // though all browser state is already isolated inside `--user-data-dir`.
  // Restore the real OS home in Chrome's subprocess env ONLY; Veycraft workspace
  // and profile data remain 100% isolated inside `profileDir`.
  const spawnEnv = { ...process.env };
  try {
    const realOsHome = process.platform === 'win32'
      ? ((process.env.HOMEDRIVE && process.env.HOMEPATH) ? path.join(process.env.HOMEDRIVE, process.env.HOMEPATH) : os.userInfo().homedir)
      : os.userInfo().homedir;
    if (realOsHome && fs.existsSync(realOsHome)) {
      spawnEnv.HOME = realOsHome;
      if (process.platform === 'win32') spawnEnv.USERPROFILE = realOsHome;
    }
  } catch { /* fallback to inherited env */ }

  const proc = spawn(
    browserBin,
    [
      '--headless=new',
      '--disable-gpu',
      ...(process.platform === 'linux' && process.env.CI === 'true' ? ['--no-sandbox', '--disable-dev-shm-usage'] : []),
      '--use-mock-keychain',
      '--password-store=basic',
      '--no-proxy-server',
      '--disable-extensions',
      '--disable-component-update',
      '--disable-crash-reporter',
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-background-networking',
      '--disable-sync',
      '--metrics-recording-only',
      '--remote-debugging-address=127.0.0.1',
      `--remote-debugging-port=${cdpPort}`,
      `--user-data-dir=${profileDir}`,
      'about:blank',
    ],
    { stdio: 'ignore', windowsHide: true, env: spawnEnv },
  );

  const deadline = Date.now() + timeoutMs;
  let ready = false;
  while (Date.now() < deadline) {
    if (proc.exitCode !== null) break;
    try {
      const ver = await probeLocalCdp(cdpPort, '/json/version');
      if (ver.status === 200) {
        const list = await probeLocalCdp(cdpPort, '/json/list');
        if (list.status === 200) {
          const targets = JSON.parse(list.body);
          if (Array.isArray(targets) && targets.some((t) => t?.type === 'page' && t?.webSocketDebuggerUrl)) {
            ready = true;
            break;
          }
        }
      }
    } catch {
      // Retry until ready.
    }
    await sleep(100);
  }

  if (!ready) {
    if (proc.exitCode === null) {
      if (process.platform === 'win32' && proc.pid) {
        try { spawnSync('taskkill', ['/F', '/T', '/PID', String(proc.pid)], { stdio: 'ignore', windowsHide: true, timeout: 3000 }); } catch { /* ignore */ }
      }
      try { proc.kill(); } catch { /* ignore */ }
    }
    throw new Error(`Isolated headless Chrome CDP on 127.0.0.1:${cdpPort} failed to become ready within ${timeoutMs}ms.`);
  }

  let closed = false;
  const close = async () => {
    if (closed) return;
    closed = true;
    if (typeof closeCdpBrowserImpl === 'function') {
      await closeCdpBrowserImpl({ root, port: cdpPort, portExplicit: true, home, timeoutMs: 3000 }).catch(() => {});
    }
    if (proc.exitCode === null) {
      if (process.platform === 'win32' && proc.pid) {
        try { spawnSync('taskkill', ['/F', '/T', '/PID', String(proc.pid)], { stdio: 'ignore', windowsHide: true, timeout: 3000 }); } catch { /* ignore */ }
      }
      try { proc.kill(); } catch { /* ignore */ }
    }
    const waitEnd = Date.now() + 2000;
    while (proc.exitCode === null && Date.now() < waitEnd) {
      await sleep(50);
    }
  };

  return { proc, port: cdpPort, profileDir, close };
}
