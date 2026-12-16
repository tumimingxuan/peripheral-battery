#!/usr/bin/env node
// Peripheral Battery Control Panel Sidecar (zero external dependencies)
// Serves a visual control UI in Antigravity's Auxiliary Pane to manage devices.json & pb-state.json.

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const PLUGIN_DIR = resolve(__dirname, '..', '..');
const INDEX_HTML_PATH = join(__dirname, 'index.html');
const STATE_FILE = join(PLUGIN_DIR, 'pb-state.json');

const SETTINGS_DIR = join(process.env.LOCALAPPDATA || '', 'dsh-peripheral-battery');
const DEVICE_REGISTRY_FILE = join(SETTINGS_DIR, 'devices.json');
const DEVICE_BACKUP_FILE = join(SETTINGS_DIR, 'devices.json.bak');
const DEVICE_HISTORY_FILE = join(SETTINGS_DIR, 'deleted-devices.json');
const SHARED_SNAPSHOT_FILE = join(SETTINGS_DIR, '.pb-shared-snapshot.json');
const CDP_LEADER_LOCK_FILE = join(SETTINGS_DIR, '.pb-cdp-leader.lock');

const DEFAULT_STATE = {
  refreshSeconds: 120,
  bleTtlSeconds: 600,
  showHidden: true,
  maxRows: 6,
  httpPort: 39171,
};

function loadState() {
  try {
    if (existsSync(STATE_FILE)) {
      const parsed = JSON.parse(readFileSync(STATE_FILE, 'utf8'));
      if (parsed && typeof parsed === 'object') return { ...DEFAULT_STATE, ...parsed };
    }
  } catch {}
  return { ...DEFAULT_STATE };
}

function saveState(next) {
  const cur = loadState();
  const merged = {
    ...cur,
    refreshSeconds: Math.max(30, Math.min(3600, Number(next.refreshSeconds) || cur.refreshSeconds)),
    bleTtlSeconds: Math.max(30, Math.min(3600, Number(next.bleTtlSeconds) || cur.bleTtlSeconds)),
    maxRows: Math.max(1, Math.min(20, Number(next.maxRows) || cur.maxRows)),
    showHidden: Boolean(next.showHidden),
  };
  writeFileSync(STATE_FILE, JSON.stringify(merged, null, 2), 'utf8');
  return merged;
}

function readDevicesFromFile(filePath) {
  try {
    if (existsSync(filePath)) {
      const parsed = JSON.parse(readFileSync(filePath, 'utf8'));
      if (parsed && Array.isArray(parsed.devices)) return parsed.devices;
      if (Array.isArray(parsed)) return parsed;
    }
  } catch {}
  return [];
}

function loadDevices() {
  return readDevicesFromFile(DEVICE_REGISTRY_FILE);
}

function loadHistoryDevices() {
  const byKey = new Map();
  for (const d of [...readDevicesFromFile(DEVICE_HISTORY_FILE), ...readDevicesFromFile(DEVICE_BACKUP_FILE)]) {
    if (d && typeof d.key === 'string' && d.key.trim() && !byKey.has(d.key.trim())) {
      byKey.set(d.key.trim(), {
        key: d.key.trim(),
        name: String(d.name || d.key).trim(),
        kind: String(d.kind || 'device').trim(),
        transport: String(d.transport || '').trim(),
        customName: d.customName ? String(d.customName).trim() : null,
      });
    }
  }
  return [...byKey.values()];
}

function recordRemovedToHistory(prevDevices, nextDevices) {
  try {
    const nextKeys = new Set(nextDevices.map((d) => d.key));
    const removed = prevDevices.filter((d) => d && d.key && !nextKeys.has(d.key));
    if (removed.length === 0) return;
    const existing = loadHistoryDevices();
    const map = new Map(existing.map((d) => [d.key, d]));
    for (const r of removed) {
      map.set(r.key, {
        key: r.key,
        name: r.name || r.key,
        kind: r.kind || 'device',
        transport: r.transport || '',
        customName: r.customName || null,
      });
    }
    mkdirSync(SETTINGS_DIR, { recursive: true });
    writeFileSync(DEVICE_HISTORY_FILE, JSON.stringify({ version: 1, devices: [...map.values()] }, null, 2), 'utf8');
  } catch {}
}

function saveDevices(devices) {
  mkdirSync(SETTINGS_DIR, { recursive: true });
  const prev = loadDevices();
  const cleaned = (Array.isArray(devices) ? devices : [])
    .filter((d) => d && typeof d.key === 'string' && d.key.trim())
    .map((d, idx) => ({
      key: String(d.key).trim(),
      name: String(d.name || d.key).trim(),
      kind: String(d.kind || 'device').trim(),
      transport: String(d.transport || '').trim(),
      visible: d.visible !== false,
      order: idx + 1,
      customName: d.customName && String(d.customName).trim() ? String(d.customName).trim() : null,
    }));
  recordRemovedToHistory(prev, cleaned);
  writeFileSync(DEVICE_REGISTRY_FILE, JSON.stringify({ version: 1, devices: cleaned }, null, 2), 'utf8');
  return cleaned;
}

function readSharedSnapshot() {
  try {
    if (existsSync(SHARED_SNAPSHOT_FILE)) {
      const parsed = JSON.parse(readFileSync(SHARED_SNAPSHOT_FILE, 'utf8'));
      if (parsed && parsed.snapshot) return parsed.snapshot;
    }
  } catch {}
  return null;
}

async function findActiveServerPorts() {
  const preferred = new Set();
  try {
    if (existsSync(CDP_LEADER_LOCK_FILE)) {
      const cur = JSON.parse(readFileSync(CDP_LEADER_LOCK_FILE, 'utf8'));
      if (cur && Number(cur.port) > 0) preferred.add(Number(cur.port));
    }
  } catch {}
  const st = loadState();
  if (Number(st.httpPort) > 0) preferred.add(Number(st.httpPort));
  for (let p = 39171; p <= 39180; p++) preferred.add(p);

  const active = [];
  for (const port of preferred) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(500) });
      if (!res.ok) continue;
      const data = await res.json();
      if (data && data.plugin === 'peripheral-battery') {
        active.push({ port, health: data });
      }
    } catch {}
  }
  return active;
}

async function fetchLiveSnapshot() {
  const servers = await findActiveServerPorts();
  for (const srv of servers) {
    try {
      const res = await fetch(`http://127.0.0.1:${srv.port}/snapshot`, { signal: AbortSignal.timeout(1500) });
      if (res.ok) {
        const snap = await res.json();
        return { snapshot: snap, serverPort: srv.port, serverCount: servers.length };
      }
    } catch {}
  }
  return { snapshot: readSharedSnapshot(), serverPort: null, serverCount: servers.length };
}

async function notifyReload(forceRefresh = false) {
  const servers = await findActiveServerPorts();
  let latestSnap = null;
  for (const srv of servers) {
    const endpoint = forceRefresh ? '/refresh' : '/reload';
    try {
      const res = await fetch(`http://127.0.0.1:${srv.port}${endpoint}`, {
        method: 'POST',
        signal: AbortSignal.timeout(forceRefresh ? 30000 : 4000),
      });
      if (res.ok) {
        latestSnap = await res.json();
      } else if (!forceRefresh && res.status === 404) {
        const r2 = await fetch(`http://127.0.0.1:${srv.port}/refresh`, {
          method: 'POST',
          signal: AbortSignal.timeout(25000),
        });
        if (r2.ok) latestSnap = await r2.json();
      }
    } catch {}
  }
  return latestSnap || readSharedSnapshot();
}

function readJsonBody(req) {
  return new Promise((resolvePromise, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > 1024 * 1024) {
        reject(new Error('Body too large'));
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      try {
        const raw = Buffer.concat(chunks).toString('utf8');
        resolvePromise(raw ? JSON.parse(raw) : {});
      } catch (err) {
        reject(err);
      }
    });
    req.on('error', reject);
  });
}

function sendJson(res, status, data) {
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
  });
  res.end(JSON.stringify(data));
}

const server = createServer(async (req, res) => {
  const url = (req.url || '/').split('?')[0];
  try {
    if (req.method === 'GET' && (url === '/' || url === '/index.html')) {
      const html = readFileSync(INDEX_HTML_PATH, 'utf8');
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
      res.end(html);
      return;
    }

    if (req.method === 'GET' && url === '/api/state') {
      const live = await fetchLiveSnapshot();
      sendJson(res, 200, {
        ok: true,
        devices: loadDevices(),
        history: loadHistoryDevices(),
        settings: loadState(),
        snapshot: live.snapshot,
        serverPort: live.serverPort,
        serverCount: live.serverCount,
      });
      return;
    }

    if (req.method === 'POST' && url === '/api/devices') {
      const body = await readJsonBody(req);
      const saved = saveDevices(body.devices);
      const snapshot = await notifyReload(false);
      sendJson(res, 200, { ok: true, devices: saved, history: loadHistoryDevices(), snapshot });
      return;
    }

    if (req.method === 'POST' && url === '/api/settings') {
      const body = await readJsonBody(req);
      const saved = saveState(body.settings || body);
      const snapshot = await notifyReload(false);
      sendJson(res, 200, { ok: true, settings: saved, snapshot });
      return;
    }

    if (req.method === 'POST' && url === '/api/refresh') {
      const snapshot = await notifyReload(true);
      sendJson(res, 200, {
        ok: true,
        devices: loadDevices(),
        history: loadHistoryDevices(),
        settings: loadState(),
        snapshot,
      });
      return;
    }

    sendJson(res, 404, { ok: false, error: 'Not found' });
  } catch (err) {
    sendJson(res, 500, { ok: false, error: String((err && err.message) || err) });
  }
});

const listenPort = Number(
  process.env.ANTIGRAVITY_SIDECAR_WEB_PORT ||
  process.env.ANTIGRAVITY_SIDECAR_PORT ||
  process.env.PORT ||
  0,
);

server.listen(listenPort, '127.0.0.1', () => {
  const addr = server.address();
  const port = typeof addr === 'object' && addr ? addr.port : listenPort;
  console.log(`[peripheral-battery/battery_panel] listening on http://127.0.0.1:${port} (pid=${process.pid})`);
});

process.once('SIGINT', () => server.close(() => process.exit(0)));
process.once('SIGTERM', () => server.close(() => process.exit(0)));
