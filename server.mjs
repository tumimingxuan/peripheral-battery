// ============================================================================
// 外设电量 · Antigravity 独立插件（方案 1A）—— server.mjs（修复版）
//
// 职责：
//   1. 复用本机 dsh-peripheral-battery 的 Rust daemon（bin/peripheral-battery-daemon.exe）
//      与出厂/用户 JS 适配器，读取当前在线的蓝牙（BLE）与 2.4G 外设的名称和电量百分比；
//   2. 合并 %LOCALAPPDATA%\dsh-peripheral-battery\devices.json 设备注册表
//      （自定义名称 / 显隐 / 排序），定时刷新并缓存快照；
//   3. 通过原生 CDP（Runtime.evaluate，零外部依赖）把「外设电量」磨砂液态玻璃小卡片
//      注入 Antigravity 左侧栏「上下文/配额」卡片（agy-beautify 侧栏 Dock）正上方
//      —— 位置 ①，宿主容器内边距与下方监控卡片完全一致，宽度对齐、风格统一；
//   4. 卡片内置手动刷新按钮：优先走 CDP Runtime.addBinding 回调（页面侧零 fetch，
//      免疫 CSP / 混合内容 / 回环端口漂移），本机 HTTP 127.0.0.1 通道降级，
//      data-pb-refresh-pending 兜底标志最后拾取（≤5 秒）。
//
// 边界承诺：
//   - 零外部 npm 依赖：只用 node:child_process / node:vm / node:http / 原生 fetch / WebSocket；
//   - 只读取（绝不修改）agy-beautify 与 dsh-peripheral-battery 的任何文件；
//   - 注入元素使用独立 Shadow DOM 与独立 id，不与 agy-beautify 的元素相互覆盖。
// ============================================================================

import { execFile, spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { createInterface } from 'node:readline';
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

// ----------------------------------------------------------------------------
// 一、路径探测：dsh-peripheral-battery 包目录与数据目录
// ----------------------------------------------------------------------------

const PLUGIN_DIR = (() => {
  // 本文件所在目录即插件根目录（plugin.json / mcp_config.json 同级）。
  try {
    return dirname(fileURLToPath(import.meta.url));
  } catch {
    return process.cwd();
  }
})();

// 优先环境变量 PB_PACKAGE_DIR，其次扫描 ~/.dsh/profiles/*/node_modules/dsh-peripheral-battery。
function detectPackageDir() {
  const candidates = [];
  if (process.env.PB_PACKAGE_DIR) candidates.push(process.env.PB_PACKAGE_DIR);
  const home = process.env.USERPROFILE || process.env.HOME || '';
  if (home) {
    candidates.push(join(home, '.dsh', 'profiles', 'desktop', 'node_modules', 'dsh-peripheral-battery'));
    const profilesDir = join(home, '.dsh', 'profiles');
    try {
      for (const name of readdirSync(profilesDir)) {
        candidates.push(join(profilesDir, name, 'node_modules', 'dsh-peripheral-battery'));
      }
    } catch {
      // 没有 profiles 目录时忽略。
    }
  }
  for (const dir of candidates) {
    if (existsSync(join(dir, 'bin', 'peripheral-battery-daemon.exe'))) return dir;
  }
  return null;
}

const PACKAGE_DIR = detectPackageDir();
const DAEMON_EXE = PACKAGE_DIR ? join(PACKAGE_DIR, 'bin', 'peripheral-battery-daemon.exe') : null;
const FACTORY_ADAPTER_DIR = PACKAGE_DIR ? join(PACKAGE_DIR, 'adapters') : null;

// 数据目录：设备注册表（devices.json）与设置（settings.json）。
const SETTINGS_DIR = join(process.env.LOCALAPPDATA || '', 'dsh-peripheral-battery');
const DEVICE_REGISTRY_FILE = join(SETTINGS_DIR, 'devices.json');
const USER_SETTINGS_FILE = join(SETTINGS_DIR, 'settings.json');
const USER_ADAPTER_DIR = join(SETTINGS_DIR, 'adapters');

const STATE_FILE = join(PLUGIN_DIR, 'pb-state.json');

/** 插件版本：/health 与 MCP serverInfo 使用，--once 用它识别新旧常驻进程。 */
const PLUGIN_VERSION = '1.1.0';

// ----------------------------------------------------------------------------
// 二、小工具
// ----------------------------------------------------------------------------

/** 统一日志走 stderr：stdout 只保留 MCP JSON-RPC 与 --once 报告，避免污染协议通道。 */
function log(...args) {
  try {
    process.stderr.write('[peripheral-battery] ' + args.map((a) => (typeof a === 'string' ? a : JSON.stringify(a))).join(' ') + '\n');
  } catch {
    // stderr 不可用时静默。
  }
}

function msg(error) {
  return String((error && error.message) || error);
}

/** 给 Promise 加超时，超时后以 label 报错。 */
function withTimeout(promise, ms, label) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(label + ' 超时（' + ms + 'ms）')), ms);
    promise.then(
      (value) => { clearTimeout(timer); resolve(value); },
      (error) => { clearTimeout(timer); reject(error); },
    );
  });
}

/** 当前时刻 HH:MM，用于设备行「最近更新」展示。 */
function nowHHMM() {
  const d = new Date();
  return String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0');
}

/** 当前时刻 HH:MM:SS：卡片「更新时间」带秒级精度，手动刷新效果可直接目视/自动验证。 */
function nowHMS() {
  const d = new Date();
  return String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0') + ':' + String(d.getSeconds()).padStart(2, '0');
}

/** 按设备名猜测种类（用于挑选图标）。 */
function guessKind(name) {
  const n = String(name || '');
  if (/鼠标|mouse/i.test(n)) return 'mouse';
  if (/键盘|keyboard/i.test(n)) return 'keyboard';
  if (/耳机|head|ear|buds|audio/i.test(n)) return 'headset';
  if (/手柄|gamepad|controller|joy/i.test(n)) return 'gamepad';
  if (/手机|phone/i.test(n)) return 'phone';
  if (/触控笔|pen|stylus/i.test(n)) return 'pen';
  return 'device';
}

/** 归一化 daemon/适配器产出的原始读数，卡片只消费这个形状。 */
function normalizeReading(raw, source) {
  // 注意：Number(null) === 0，必须先排除 null/undefined，避免休眠设备被误标成 0%。
  const percentNum = raw && raw.percent != null ? Number(raw.percent) : NaN;
  const percent = Number.isFinite(percentNum) ? Math.round(percentNum) : null;
  const status = ['online', 'asleep', 'unplugged', 'error', 'missing'].includes(raw && raw.status)
    ? raw.status
    : (percent != null ? 'online' : 'error');
  return {
    key: String((raw && (raw.key ?? raw.id)) || source + ':' + ((raw && raw.name) || 'unknown')),
    name: String((raw && (raw.displayName || raw.name)) || '未知设备'),
    kind: String((raw && raw.kind) || guessKind(raw && raw.name)),
    transport: String((raw && raw.transport) || ''),
    status,
    percent,
    charging: typeof (raw && raw.charging) === 'boolean' ? raw.charging : null,
    detail: (raw && raw.detail) || null,
    components: Array.isArray(raw && raw.components) ? raw.components : [],
    updatedAt: nowHHMM(),
    source,
  };
}

// ----------------------------------------------------------------------------
// 三、插件本地状态（pb-state.json）：刷新间隔 / 显隐偏好 / HTTP 端口记忆
// ----------------------------------------------------------------------------

const DEFAULT_STATE = {
  refreshSeconds: 120,   // 后台定时刷新间隔（秒）
  bleTtlSeconds: 600,    // 蓝牙扫描缓存时长（秒），与 DSH 插件一致（10 分钟）
  showHidden: true,      // 是否显示在 DSH 注册表里被隐藏但有实时读数的设备（如罗技 G502）
  maxRows: 6,            // 卡片最多展示的设备行数
  httpPort: 39171,       // 本机 HTTP 刷新通道起始端口（被占用时自动向后探测）
};

function loadState() {
  try {
    if (existsSync(STATE_FILE)) {
      const parsed = JSON.parse(readFileSync(STATE_FILE, 'utf8'));
      if (parsed && typeof parsed === 'object') return { ...DEFAULT_STATE, ...parsed };
    }
  } catch {
    // 状态文件损坏时回退默认值。
  }
  return { ...DEFAULT_STATE };
}

function saveState(state) {
  try {
    writeFileSync(STATE_FILE, JSON.stringify(state, null, 2), 'utf8');
  } catch {
    // 保存失败不影响主流程。
  }
}

const state = loadState();

// ----------------------------------------------------------------------------
// 四、设备注册表与用户设置（只读复用 dsh-peripheral-battery 的数据文件）
// ----------------------------------------------------------------------------

/** devices.json：{ key, name, kind, transport, visible, order, customName } 列表。 */
function readRegistry() {
  try {
    const parsed = JSON.parse(readFileSync(DEVICE_REGISTRY_FILE, 'utf8'));
    const devices = Array.isArray(parsed && parsed.devices) ? parsed.devices : [];
    return devices
      .filter((entry) => entry && typeof entry.key === 'string')
      .map((entry) => ({
        key: entry.key,
        name: String(entry.name || entry.key),
        kind: String(entry.kind || guessKind(entry.customName || entry.name)),
        transport: String(entry.transport || ''),
        visible: entry.visible !== false,
        order: Number.isFinite(Number(entry.order)) ? Number(entry.order) : 999,
        customName: entry.customName ? String(entry.customName) : null,
      }));
  } catch {
    return [];
  }
}

/** settings.json：读取 betaEnabled 决定是否加载 beta 出厂适配器（与 DSH 行为一致）。 */
function readUserSettings() {
  try {
    const parsed = JSON.parse(readFileSync(USER_SETTINGS_FILE, 'utf8'));
    if (parsed && typeof parsed === 'object') return parsed;
  } catch {
    // 没有设置文件时按默认（含 beta）处理。
  }
  return {};
}

// ----------------------------------------------------------------------------
// 五、daemon 客户端：按需 spawn Rust 侧车，JSON-lines RPC（精简自 daemon-client.js）
// ----------------------------------------------------------------------------

class DaemonClient {
  constructor({ exePath, idleSeconds = 900, requestTimeoutMs = 15000 }) {
    this.exePath = exePath;
    this.idleSeconds = idleSeconds;
    this.requestTimeoutMs = requestTimeoutMs;
    this.child = null;
    this.pending = new Map();
    this.nextId = 1;
    this.lastStderr = '';
    this.disposed = false;
    this.onEvent = null; // daemon 主动事件（设备到达/移除）回调。
  }

  ensureChild() {
    if (this.disposed) throw new Error('daemon 客户端已释放');
    if (this.child) return this.child;

    const child = spawn(this.exePath, ['--idle-seconds', String(this.idleSeconds)], {
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    this.child = child;

    const lines = createInterface({ input: child.stdout });
    lines.on('line', (line) => this.onLine(line));
    child.stderr.on('data', (chunk) => {
      this.lastStderr = (this.lastStderr + chunk).slice(-2000);
    });
    // daemon 退出后 stdin 可能 EPIPE；必须监听，否则会变成未捕获异常。
    child.stdin.on('error', () => {});
    child.on('error', (error) => {
      if (this.child !== child) return;
      this.child = null;
      this.failAll('daemon 启动失败：' + error.message);
    });
    child.on('exit', () => {
      if (this.child !== child) return;
      this.child = null;
      this.failAll(this.lastStderr ? 'daemon 退出：' + this.lastStderr : 'daemon 已退出');
    });
    return child;
  }

  onLine(line) {
    if (!line.trim()) return;
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      return;
    }
    // 没有 id 的行是 daemon 主动事件（设备插拔）。
    if (message.id === undefined && typeof message.event === 'string') {
      try {
        this.onEvent && this.onEvent(message);
      } catch {
        // 事件回调失败不影响 RPC。
      }
      return;
    }
    const entry = this.pending.get(message.id);
    if (!entry) return;
    this.pending.delete(message.id);
    clearTimeout(entry.timer);
    if (message.ok) entry.resolve(message.result);
    else {
      const error = new Error((message.error && message.error.message) || 'daemon 返回失败');
      error.code = (message.error && message.error.code) || 'daemon_error';
      entry.reject(error);
    }
  }

  failAll(reason) {
    for (const [, entry] of this.pending) {
      clearTimeout(entry.timer);
      entry.reject(new Error(reason));
    }
    this.pending.clear();
  }

  /** 发送一条 RPC：{ id, cmd, ...payload }，返回 result 或抛错。 */
  request(cmd, payload = {}, timeoutMs = this.requestTimeoutMs) {
    const child = this.ensureChild();
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        const error = new Error('daemon 命令 ' + cmd + ' 超时');
        error.code = 'timeout';
        reject(error);
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      child.stdin.write(JSON.stringify({ id, cmd, ...payload }) + '\n', (error) => {
        if (!error) return;
        const entry = this.pending.get(id);
        if (!entry) return;
        this.pending.delete(id);
        clearTimeout(timer);
        reject(error);
      });
    });
  }

  reset() {
    this.failAll('daemon 已重置');
    const child = this.child;
    this.child = null;
    if (!child) return;
    try { child.stdin.end(); } catch { /* 忽略 */ }
    try { child.kill(); } catch { /* 忽略 */ }
  }

  dispose() {
    this.disposed = true;
    this.reset();
  }
}

const daemon = DAEMON_EXE
  ? new DaemonClient({ exePath: DAEMON_EXE })
  : null;
// 独立蓝牙 RPC 子进程：防止 Windows GATT 扫描卡顿连带阻塞主 daemon 的 ping 与 2.4G 适配器查询。
const bleDaemon = DAEMON_EXE
  ? new DaemonClient({ exePath: DAEMON_EXE, idleSeconds: 120, requestTimeoutMs: 5000 })
  : null;

// ----------------------------------------------------------------------------
// 六、适配器运行时：node:vm 沙箱 + JSON 桥（结构对齐 dsh-peripheral-battery/index.js）
// ----------------------------------------------------------------------------

// 沙箱内 io 工厂：把宿主桥（host.call / host.deviceJson）包装成适配器可用的 io 对象。
const ADAPTER_IO_FACTORY_SOURCE = `
  globalThis.__makeIo = function (host) {
    const call = async (method, args) => {
      try {
        const text = await host.call(method, args || []);
        return text == null ? null : JSON.parse(text);
      } catch (error) {
        throw new Error(String(error && error.message ? error.message : error));
      }
    };
    const makeSession = (info) => {
      if (!info || info.id === undefined || info.id === null) {
        throw new Error('io session 初始化失败：' + JSON.stringify(info));
      }
      return Object.freeze({
        id: info.id,
        read: (opts = {}) => call('read', [info.id, opts]),
        write: (hex, opts = {}) => call('write', [info.id, hex, opts]),
        setFeature: (hex) => call('setFeature', [info.id, hex]),
        getFeature: (hex) => call('getFeature', [info.id, hex]),
        flush: (idleMs) => call('flush', [info.id, idleMs]),
        close: () => call('close', [info.id]),
      });
    };
    const device = JSON.parse(host.deviceJson || '{}');
    const open = async (options = {}) => makeSession(await call('open', [options]));
    return Object.freeze({
      device,
      open,
      withSession: async (options, fn) => {
        const session = await open(options);
        try {
          return await fn(session);
        } finally {
          await session.close();
        }
      },
      listDevices: () => call('listDevices', []),
      sleep: (ms) => call('sleep', [ms]),
      listen: (options = {}) => call('listen', [options]),
      exchange: (options = {}) => call('exchange', [options]),
    });
  };
`;

const adapterRuntime = {
  adapters: [],
  errors: [],
  loadedAt: 0,
};

/** match.vid/pid 允许单值或数组；统一成 4 位大写十六进制列表。 */
function hexId(value, label) {
  const text = (typeof value === 'number' ? value.toString(16) : String(value ?? ''))
    .trim()
    .replace(/^0x/i, '')
    .replace(/\s+/g, '');
  if (!/^[0-9A-Fa-f]{1,4}$/.test(text)) throw new Error(label + ' 必须是 1–4 位十六进制');
  return text.toUpperCase().padStart(4, '0');
}

function hexList(value, label) {
  const list = (Array.isArray(value) ? value : [value])
    .filter((item) => item !== undefined && item !== null && item !== '')
    .map((item) => hexId(item, label));
  if (list.length === 0) throw new Error('match.' + label + ' 不能为空');
  return list;
}

function normalizeMatch(raw) {
  if (!raw || typeof raw !== 'object') throw new Error('适配器缺少 match: { vid, pid }');
  const match = {
    vids: hexList(raw.vid, 'vid'),
    pids: raw.pid === undefined || raw.pid === null ? [] : hexList(raw.pid, 'pid'),
  };
  if (raw.usagePage) match.usagePage = hexId(raw.usagePage, 'usagePage');
  if (raw.usage) match.usage = hexId(raw.usage, 'usage');
  for (const key of ['inLen', 'outLen', 'featureLen']) {
    if (raw[key] !== undefined) match[key] = Number(raw[key]);
  }
  return match;
}

/** 适配器 match 与 daemon 枚举到的 HID 集合是否匹配。 */
function adapterMatches(adapter, device) {
  const m = adapter.match;
  return (
    m.vids.includes(device.vid) &&
    (m.pids.length === 0 || m.pids.includes(device.pid)) &&
    (!m.usagePage || m.usagePage === device.usagePage) &&
    (!m.usage || m.usage === device.usage) &&
    (m.inLen === undefined || m.inLen === device.inputLen) &&
    (m.outLen === undefined || m.outLen === device.outputLen) &&
    (m.featureLen === undefined || m.featureLen === device.featureLen)
  );
}

/** 加载出厂 + 用户适配器脚本到独立 vm 沙箱（软隔离，同 DSH 主插件策略）。 */
function loadAdapters() {
  adapterRuntime.adapters = [];
  adapterRuntime.errors = [];
  const usedIds = new Map();
  const includeBeta = readUserSettings().betaEnabled !== false;

  const loadDirectory = (directory, origin) => {
    if (!directory) return;
    let entries = [];
    try {
      entries = readdirSync(directory, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (!entry.isFile()) continue;
      const file = entry.name;
      if (!file.endsWith('.js') && !file.endsWith('.mjs')) continue;
      try {
        const source = readFileSync(join(directory, file), 'utf8');
        const context = vm.createContext(Object.create(null), {
          name: 'peripheral-battery-adapter:' + file,
          codeGeneration: { strings: false, wasm: false },
        });
        // 沙箱内只暴露 defineAdapter 与空 console，不把宿主对象交给适配器。
        vm.runInContext(
          `
            globalThis.__adapter = null;
            globalThis.console = Object.freeze({ log() {}, warn() {}, error() {} });
            globalThis.defineAdapter = function (adapter) { globalThis.__adapter = adapter; };
          `,
          context,
          { filename: 'adapter-bootstrap.js', timeout: 1000 },
        );
        vm.runInContext(ADAPTER_IO_FACTORY_SOURCE, context, { filename: 'adapter-io-factory.js', timeout: 1000 });
        const ioFactory = context.__makeIo;
        vm.runInContext(source, context, { filename: file, timeout: 2000 });
        const defined = context.__adapter;
        if (!defined || typeof defined !== 'object') throw new Error('脚本没有调用 defineAdapter({...})');
        if (typeof defined.read !== 'function') throw new Error('适配器缺少 read(io) 函数');
        const tier = origin === 'factory' ? (defined.tier === 'stable' ? 'stable' : 'beta') : 'user';
        if (origin === 'factory' && tier === 'beta' && !includeBeta) continue;
        const adapter = {
          file,
          origin,
          tier,
          id: String(defined.id || file.replace(/\.m?js$/i, '')),
          name: String(defined.name || defined.id || file),
          kind: String(defined.kind || 'keyboard'),
          transport: String(defined.transport || '2.4G · adapter'),
          match: normalizeMatch(defined.match),
          showWhenMissing: Boolean(defined.showWhenMissing),
          read: defined.read,
          ioFactory,
        };
        if (usedIds.has(adapter.id)) {
          adapterRuntime.errors.push({ file, message: '适配器 id ' + adapter.id + ' 重复，已跳过' });
          continue;
        }
        usedIds.set(adapter.id, origin);
        adapterRuntime.adapters.push(adapter);
      } catch (error) {
        adapterRuntime.errors.push({ file, message: msg(error) });
      }
    }
  };

  loadDirectory(FACTORY_ADAPTER_DIR, 'factory');
  loadDirectory(USER_ADAPTER_DIR, 'user');
  adapterRuntime.loadedAt = Date.now();
  log('适配器已加载：' + adapterRuntime.adapters.length + ' 个（beta ' + (includeBeta ? '开' : '关') + '）');
}

/** hex 字符串规整："0x11 02.." / "1102.." → 大写空格分隔。 */
function normalizeHex(value) {
  const text = String(value ?? '').trim().replace(/0x/gi, '');
  if (!text) throw new Error('hex 不能为空');
  const tokens = /\s/.test(text) ? text.split(/\s+/) : text.match(/../g) || [];
  for (const token of tokens) {
    if (!/^[0-9a-f]{1,2}$/i.test(token)) throw new Error('非法字节 `' + token + '`');
  }
  return tokens.join(' ').toUpperCase();
}

/** 适配器 exchange 模式名 → daemon RPC 的 mode 字段。 */
function mapExchangeMode(mode) {
  const text = String(mode || 'setout').toLowerCase();
  if (text === 'write') return 'write';
  if (text === 'setfeature') return 'setFeature';
  if (text === 'getfeature') return 'getFeature';
  return 'setOut';
}

/**
 * 为一枚 HID 集合创建宿主桥：沙箱里的 io 最终通过 host.call 落到 daemon RPC。
 * 追踪打开过的 session，适配器超时/抛错后统一关闭，避免 HID 句柄泄漏。
 */
function createHostBridge(rawDevice) {
  const snap = Object.freeze({
    vid: rawDevice.vid,
    pid: rawDevice.pid,
    usagePage: rawDevice.usagePage,
    usage: rawDevice.usage,
    inputLen: rawDevice.inputLen,
    outputLen: rawDevice.outputLen,
    featureLen: rawDevice.featureLen,
    inLen: rawDevice.inputLen,
    outLen: rawDevice.outputLen,
    product: rawDevice.product,
  });
  const sessions = new Set();
  let stopped = false;
  const dreq = (cmd, payload, timeoutMs) => daemon.request(cmd, payload, timeoutMs);

  async function openDevice(options = {}) {
    // 显式给长度表示适配器在挑集合；此时只用它指定的过滤条件。
    const explicitLength = ['inLen', 'outLen', 'featureLen'].some((key) => options[key] !== undefined);
    const opened = await dreq('open', {
      vid: options.vid || snap.vid,
      pid: options.pid || snap.pid,
      usagePage: options.usagePage || snap.usagePage,
      usage: options.usage || snap.usage,
      inLen: options.inLen ?? (explicitLength ? undefined : snap.inputLen),
      outLen: options.outLen ?? (explicitLength ? undefined : snap.outputLen),
      featureLen: options.featureLen ?? (explicitLength ? undefined : snap.featureLen),
      writable: options.writable !== false,
    });
    if (stopped) {
      dreq('close', { session: opened.session }, 2000).catch(() => {});
      throw new Error('读取已取消');
    }
    sessions.add(opened.session);
    return opened;
  }

  const call = async (method, args = []) => {
    const [first, second, third] = args;
    switch (method) {
      case 'open': {
        const opened = await openDevice(first || {});
        return JSON.stringify({ id: opened.session });
      }
      case 'read':
        return JSON.stringify(await dreq('read', {
          session: first,
          timeoutMs: Math.min(Number(second && second.timeoutMs) || 300, 5000),
        }));
      case 'write':
        return JSON.stringify(await dreq('write', {
          session: first,
          hex: normalizeHex(second),
          mode: mapExchangeMode(third && third.mode),
          timeoutMs: Math.min(Number(third && third.timeoutMs) || 400, 5000),
        }));
      case 'setFeature':
        return JSON.stringify(await dreq('write', { session: first, hex: normalizeHex(second), mode: 'setFeature' }));
      case 'getFeature':
        return JSON.stringify(await dreq('getFeature', { session: first, hex: normalizeHex(second) }));
      case 'flush':
        return JSON.stringify(await dreq('flush', { session: first, idleMs: args[1] ?? 20 }));
      case 'close':
        sessions.delete(first);
        await dreq('close', { session: first }).catch(() => {});
        return 'null';
      case 'exchange': {
        // 会话式「写-读」组合原语：open → write → 批量 read → close。
        const spec = first && typeof first === 'object' ? first : {};
        const session = await openDevice({ ...spec, writable: spec.writable !== false });
        try {
          const mode = String(spec.mode || 'setout');
          const hexText = normalizeHex(spec.hex);
          const wait = Math.min(Number(spec.wait) || 800, 10000);
          const lowered = mode.toLowerCase();
          if (lowered === 'getfeat' || lowered === 'getfeature') {
            const result = await dreq('getFeature', { session: session.session, hex: hexText });
            return JSON.stringify({
              device: session.device,
              mode: 'getfeat',
              sent: hexText,
              reports: result.report ? [result.report] : [],
            });
          }
          await dreq('write', { session: session.session, hex: hexText, mode: mapExchangeMode(mode), timeoutMs: wait });
          const reads = Math.min(Number(spec.reads) || 4, 32);
          const reports = [];
          const deadline = Date.now() + wait;
          while (reports.length < reads && Date.now() < deadline) {
            const result = await dreq('read', { session: session.session, timeoutMs: 120 });
            if (!result.report) break;
            reports.push(result.report);
          }
          return JSON.stringify({ device: session.device, mode, sent: hexText, reports });
        } finally {
          sessions.delete(session.session);
          await dreq('close', { session: session.session }).catch(() => {});
        }
      }
      case 'listen':
        // 只读被动监听（输入上报型协议）；daemon 上限 30 秒，RPC 超时放得更宽。
        return JSON.stringify(await dreq('listen', {
          vid: String((first && first.vid) || snap.vid),
          pid: String((first && first.pid) || snap.pid),
          usagePage: (first && first.usagePage) || snap.usagePage,
          seconds: Math.min(Math.max(Math.round(Number(first && first.seconds) || 3), 1), 30),
        }, 32000));
      case 'listDevices':
        return JSON.stringify((await dreq('list', {})).devices || []);
      case 'sleep':
        await new Promise((resolve) => setTimeout(resolve, Math.min(Number(first) || 0, 5000)));
        return 'null';
      default:
        throw new Error('未知 adapter io 方法：' + method);
    }
  };

  return {
    deviceJson: JSON.stringify(snap),
    call,
    sessions,
    markStopped: () => { stopped = true; },
  };
}

/** 单枚适配器产出的设备行（对齐 index.js 的 adapterDevice）。 */
function adapterRow(adapter, status, extra = {}) {
  return normalizeReading({
    key: adapter.id,
    name: adapter.name,
    kind: adapter.kind,
    transport: adapter.transport,
    status,
    percent: null,
    charging: null,
    ...extra,
  }, 'adapter');
}

/** 遍历适配器：匹配到 HID 集合就调用 read(io) 取电量，失败按语义归类。 */
async function readAdapterDevices(onDevice) {
  if (!daemon) return;
  if (adapterRuntime.adapters.length === 0) return;
  let hidDevices;
  try {
    const result = await daemon.request('list', {}, 15000);
    hidDevices = Array.isArray(result.devices) ? result.devices : [];
  } catch (error) {
    adapterRuntime.errors.push({ file: '(daemon list)', message: msg(error) });
    return;
  }
  for (const adapter of adapterRuntime.adapters) {
    const device = hidDevices.find((candidate) => adapterMatches(adapter, candidate));
    if (!device) {
      // 宽匹配协议族不代表用户拥有该设备；只有显式声明 showWhenMissing 才显示占位。
      if (adapter.showWhenMissing) onDevice(adapterRow(adapter, 'missing'));
      continue;
    }
    const bridge = createHostBridge(device);
    try {
      const io = adapter.ioFactory({ deviceJson: bridge.deviceJson, call: bridge.call });
      const reading = await withTimeout(adapter.read(io), 8000, '适配器 ' + adapter.id);
      const percent = Math.round(Number(reading && reading.percent));
      if (!Number.isFinite(percent) || percent < 0 || percent > 100) {
        throw new Error('read() 必须返回 0–100 的 percent');
      }
      const displayName = typeof (reading && reading.name) === 'string' && reading.name.trim()
        ? reading.name.trim()
        : adapter.name;
      onDevice(adapterRow(adapter, 'online', {
        name: displayName,
        percent,
        charging: typeof (reading && reading.charging) === 'boolean' ? reading.charging : null,
      }));
    } catch (error) {
      const message = msg(error);
      const status = /超时|无应答|NoResponse|timeout|休眠/i.test(message) ? 'asleep' : 'error';
      onDevice(adapterRow(adapter, status, { detail: message }));
    } finally {
      bridge.markStopped();
      for (const sessionId of bridge.sessions) {
        await daemon.request('close', { session: sessionId }, 2000).catch(() => {});
      }
      bridge.sessions.clear();
    }
  }
}

// ----------------------------------------------------------------------------
// 七、快照轮询：多数据源合并 + 注册表合成 + 缓存
// ----------------------------------------------------------------------------

const pollState = {
  snapshot: {
    ok: false,
    generatedAt: null,
    generatedAtText: '',
    daemonVersion: null,
    daemonOk: false,
    degraded: true,
    degradedReason: '正在读取外设电量…',
    devices: [],
    onlineCount: 0,
    errors: [],
    refreshing: true,
  },
  lastPolledAt: 0,
  inflight: null,
  again: false,
  daemonVersion: null,
  daemonOk: false,
};

// 蓝牙扫描缓存：BLE 扫描约 1–3 秒，按 TTL 复用，force 时用短阈值。
const bleCache = { readings: [], scannedAt: 0, error: null, diagnostics: null, winFallbackCount: 0, winFallbackError: null };

/** 提取蓝牙设备 Key 里的 12 位小写 MAC 地址，用于跨 BLE·GATT 与 Windows PnP 通道精准匹配与去重。 */
function extractBtMac(key) {
  const s = String(key || '').toLowerCase();
  const m1 = s.match(/([0-9a-f]{2}(?::[0-9a-f]{2}){5})$/);
  if (m1) return m1[1].replace(/:/g, '');
  const m2 = s.match(/dev_([0-9a-f]{12})/i);
  if (m2) return m2[1].toLowerCase();
  const m3 = s.match(/&([0-9a-f]{12})(?:_|$)/i);
  if (m3) return m3[1].toLowerCase();
  return '';
}

/** 兜底读取 Windows 已知蓝牙设备电量（原生 pnputil，语言无关 DEVPKEY 解析，约 0.5 秒完成，不阻塞）。 */
function readWindowsBluetoothBatteryFallback() {
  return new Promise((resolve) => {
    const sysRoot = process.env.SystemRoot || 'C:\\Windows';
    const pnputilExe = join(sysRoot, 'System32', 'pnputil.exe');
    execFile(
      existsSync(pnputilExe) ? pnputilExe : 'pnputil.exe',
      ['/enum-devices', '/class', 'Bluetooth', '/connected', '/properties'],
      { timeout: 8000, windowsHide: true, maxBuffer: 8 * 1024 * 1024, encoding: 'buffer' },
      (err, stdoutBuf) => {
        if (err || !stdoutBuf || stdoutBuf.length === 0) {
          bleCache.winFallbackCount = 0;
          bleCache.winFallbackError = err ? msg(err) : 'empty stdout';
          return resolve([]);
        }
        try {
          let stdout = stdoutBuf.toString('utf8');
          if (stdout.includes('\uFFFD')) {
            try { stdout = new TextDecoder('gb18030').decode(stdoutBuf); } catch {}
          }
          const blocks = String(stdout).split(/\r?\n\r?\n+/);
          const now = Date.now();
          const results = [];
          for (const block of blocks) {
            const idMatch =
              block.match(/DEVPKEY_Device_InstanceId[^\r\n]*\r?\n\s*([^\r\n]+)/i) ||
              block.match(/(?:Instance ID|实例\s*ID)[^:\r\n]*:\s*([^\r\n]+)/i);
            if (!idMatch) continue;
            const instanceId = idMatch[1].trim();
            if (!/^BTH(LE|ENUM)\\/i.test(instanceId)) continue;
            const battMatch = block.match(/\{104ea319-6ee2-4701-bd47-8ddbf425bbe5\}\[2\][^\r\n]*\r?\n\s*(?:0x[0-9a-f]+\s*\((\d+)\)|(\d+))/i);
            if (!battMatch) continue;
            const percent = Number(battMatch[1] || battMatch[2]);
            if (!Number.isFinite(percent)) continue;
            const connMatch = block.match(/\{83da6326-97a6-4088-9453-a1923f573b29\}\[15\][^\r\n]*\r?\n\s*(TRUE|FALSE|是|否)/i);
            const isConnected = Boolean(connMatch && /^(TRUE|是)$/i.test(connMatch[1]));
            const chgMatch = block.match(/\{104ea319-6ee2-4701-bd47-8ddbf425bbe5\}\[3\][^\r\n]*\r?\n\s*(TRUE|FALSE|是|否)/i);
            const hwCharging = chgMatch && /^(TRUE|是)$/i.test(chgMatch[1]) ? true : null;
            let recentlyConnected = false;
            const lastConnMatch = block.match(/DEVPKEY_Bluetooth_LastConnectedTime[^\r\n]*\r?\n\s*(\d{4})[\/-](\d{1,2})[\/-](\d{1,2})\s+(\d{1,2}):(\d{2}):(\d{2})/i);
            if (lastConnMatch) {
              const dt = new Date(
                Number(lastConnMatch[1]),
                Number(lastConnMatch[2]) - 1,
                Number(lastConnMatch[3]),
                Number(lastConnMatch[4]),
                Number(lastConnMatch[5]),
                Number(lastConnMatch[6]),
              );
              const ageMs = Math.abs(now - dt.getTime());
              if (ageMs <= 30 * 60 * 1000) recentlyConnected = true;
            }
            if (!isConnected && !recentlyConnected) continue;
            const descMatch =
              block.match(/DEVPKEY_Device_FriendlyName[^\r\n]*\r?\n\s*([^\r\n]+)/i) ||
              block.match(/DEVPKEY_NAME[^\r\n]*\r?\n\s*([^\r\n]+)/i) ||
              block.match(/(?:Device Description|设备描述)[^:\r\n]*:\s*([^\r\n]+)/i);
            const name = descMatch ? descMatch[1].trim() : 'Bluetooth 设备';
            const catMatch = block.match(/DEVPKEY_DeviceContainer_Category[^\r\n]*\r?\n\s*([^\r\n]+)/i);
            const catStr = catMatch ? catMatch[1] : '';
            const inferredKind = /keyboard/i.test(catStr) ? 'keyboard'
              : /mouse/i.test(catStr) ? 'mouse'
                : /audio|head|ear/i.test(catStr) ? 'headset'
                  : /gam|controller/i.test(catStr) ? 'gamepad'
                    : guessKind(name);
            results.push(normalizeReading({
              key: 'ble:' + instanceId.toUpperCase(),
              name,
              kind: inferredKind,
              transport: '蓝牙 · Windows 已知',
              status: isConnected ? 'online' : 'asleep',
              percent,
              charging: hwCharging,
            }, 'ble'));
          }
          bleCache.winFallbackCount = results.length;
          bleCache.winFallbackError = null;
          resolve(results);
        } catch (parseErr) {
          bleCache.winFallbackCount = 0;
          bleCache.winFallbackError = msg(parseErr);
          resolve([]);
        }
      },
    );
  });
}

async function scanBle() {
  let daemonReadings = [];
  let daemonErr = null;
  // 并行跑独立 bleDaemon（4.5秒超时，超时即重置子进程，绝不阻塞主 daemon）与 Windows pnputil 兜底（~0.4秒）。
  const blePromise = bleDaemon
    ? bleDaemon.request('ble', {}, 4500).then(
      (data) => ({ ok: true, data }),
      (error) => {
        if (error && error.code === 'timeout') bleDaemon.reset();
        return { ok: false, error };
      },
    )
    : Promise.resolve({ ok: false, error: new Error('bleDaemon 不可用') });

  const [daemonResult, winReadings] = await Promise.all([
    blePromise,
    readWindowsBluetoothBatteryFallback(),
  ]);

  if (daemonResult.ok) {
    const data = daemonResult.data;
    const raw = Array.isArray(data.devices) ? data.devices : [];
    daemonReadings = raw
      .filter((d) => d && d.percent != null && Number.isFinite(Number(d.percent)))
      .map((d) => normalizeReading({
        key: 'ble:' + (d.id || d.name || 'unknown'),
        name: d.name || 'Bluetooth 设备',
        kind: d.kind || 'bluetooth',
        transport: d.source === 'windows' ? '蓝牙 · Windows 已知'
          : d.source === 'fastpair' ? '蓝牙 · Fast Pair' : 'BLE · GATT',
        status: 'online',
        percent: Number(d.percent),
        charging: typeof d.charging === 'boolean' ? d.charging : null,
        detail: d.detail || null,
        components: Array.isArray(d.components) ? d.components : [],
      }, 'ble'));
    bleCache.diagnostics = data.diagnostics || null;
  } else {
    daemonErr = msg(daemonResult.error);
  }

  // 合并 Windows PnP 已知蓝牙电量，并按蓝牙 MAC 地址（12位十六进制）去重，避免同一把设备以 BLE·GATT 和 Windows 已知各出现一次。
  const merged = new Map();
  const seenMacs = new Set();
  const seenNames = new Set();
  for (const r of daemonReadings) {
    merged.set(r.key, r);
    const mac = extractBtMac(r.key);
    if (mac) seenMacs.add(mac);
    if (r.name) seenNames.add(r.name.toLowerCase());
  }
  for (const r of winReadings) {
    const mac = extractBtMac(r.key);
    if (merged.has(r.key)) continue;
    if (mac && seenMacs.has(mac)) continue;
    if (r.name && seenNames.has(r.name.toLowerCase())) continue;
    merged.set(r.key, r);
    if (mac) seenMacs.add(mac);
  }
  bleCache.readings = [...merged.values()];
  bleCache.scannedAt = Date.now();
  bleCache.error = bleCache.readings.length > 0 ? null : daemonErr;
}

async function ensureBle(force, bypassCache = false) {
  const ttlMs = Math.max(30, Number(state.bleTtlSeconds) || 600) * 1000;
  const staleAfter = (bleCache.scannedAt === 0 || bypassCache) ? 0 : (force ? 30000 : ttlMs);
  if (bleCache.scannedAt === 0 || bypassCache || Date.now() - bleCache.scannedAt > staleAfter) {
    await scanBle();
  }
  return bleCache.readings;
}

/** 最近一次成功读数缓存：设备休眠/拔出时展示「上次 x%」。 */
const lastKnown = new Map();

/** 电量变化趋势持久化：用于为不报 IsCharging 标志的 BLE 设备（如按 10% 步进上报电量的键盘）自动推断充电状态。 */
const BATTERY_TREND_FILE = join(SETTINGS_DIR, '.pb-battery-trend.json');
const CHARGING_HOLD_MS = 25 * 60 * 1000; // BLE 键盘常以 10% 步进上报，上升后 25 分钟内保持充电态（掉电则立刻清除）

function loadBatteryTrend() {
  try {
    if (existsSync(BATTERY_TREND_FILE)) {
      const parsed = JSON.parse(readFileSync(BATTERY_TREND_FILE, 'utf8'));
      if (parsed && typeof parsed === 'object') return parsed;
    }
  } catch {}
  return {};
}

function saveBatteryTrend(map) {
  try {
    mkdirSync(SETTINGS_DIR, { recursive: true });
    writeFileSync(BATTERY_TREND_FILE, JSON.stringify(map, null, 2), 'utf8');
  } catch {}
}

/** 结合硬件 charging 标志与电量上升趋势，补全充电状态。 */
function applyChargingTrend(readings) {
  const trend = loadBatteryTrend();
  const now = Date.now();
  let dirty = false;
  const enriched = readings.map((r) => {
    if (!r || r.status !== 'online' || r.percent == null || !Number.isFinite(Number(r.percent))) {
      return r;
    }
    const mac = extractBtMac(r.key);
    const tid = mac ? ('mac:' + mac) : r.key;
    const prev = trend[tid] || null;
    const pct = Number(r.percent);
    let charging = r.charging;
    let detail = r.detail;
    let risingAt = prev && Number.isFinite(Number(prev.risingAt)) ? Number(prev.risingAt) : 0;

    if (charging === true) {
      risingAt = now;
    } else if (prev && Number.isFinite(Number(prev.percent))) {
      const prevPct = Number(prev.percent);
      if (pct > prevPct) {
        // 电量明显上升 → 正在充电
        risingAt = now;
        charging = true;
      } else if (pct < prevPct) {
        // 电量下降 → 明确放电，立刻结束充电态
        risingAt = 0;
        if (charging == null) charging = false;
      } else if (risingAt > 0 && now - risingAt <= CHARGING_HOLD_MS && pct < 100) {
        // 步进上报期间电量持平，仍在保持窗口内
        charging = true;
      } else if (pct >= 100 && risingAt > 0 && now - risingAt > 5 * 60 * 1000) {
        risingAt = 0;
      }
    }

    if (charging === true && r.charging !== true) {
      detail = detail ? (detail + ' · 充电中') : '充电中（电量上升检测）';
    }

    if (!prev || prev.percent !== pct || prev.risingAt !== risingAt || now - (prev.at || 0) > 60_000) {
      trend[tid] = { percent: pct, at: now, risingAt };
      dirty = true;
    }
    return { ...r, charging, detail };
  });
  if (dirty) saveBatteryTrend(trend);
  return enriched;
}

/** 把读数与 devices.json 注册表合成卡片快照。 */
function buildSnapshot(rawReadings, errors, daemonVersion) {
  const readings = applyChargingTrend(rawReadings);
  const readingByKey = new Map();
  const readingByMac = new Map();
  for (const reading of readings) {
    if (readingByKey.has(reading.key)) continue;
    readingByKey.set(reading.key, reading);
    const mac = extractBtMac(reading.key);
    if (mac && !readingByMac.has(mac)) readingByMac.set(mac, reading);
    if (reading.status === 'online' && reading.percent != null) {
      lastKnown.set(reading.key, { percent: reading.percent, charging: reading.charging });
      if (mac) lastKnown.set('mac:' + mac, { percent: reading.percent, charging: reading.charging });
    }
  }

  const registry = readRegistry();
  const rows = [];
  const usedKeys = new Set();
  const usedMacs = new Set();

  // 1) 注册表设备（含自定义名）：优先精确 Key 匹配，其次按蓝牙 MAC 跨通道匹配（BLE·GATT ↔ Windows PnP）。
  for (const entry of [...registry].sort((a, b) => a.order - b.order)) {
    const entryMac = extractBtMac(entry.key);
    const reading = readingByKey.get(entry.key) || (entryMac ? readingByMac.get(entryMac) : null);
    if (reading) {
      usedKeys.add(reading.key);
      if (entryMac) usedMacs.add(entryMac);
      const rMac = extractBtMac(reading.key);
      if (rMac) usedMacs.add(rMac);
    }
    if (!entry.visible && !(state.showHidden && reading)) continue;
    if (reading) {
      const resolvedKind = (entry.kind && entry.kind !== 'bluetooth' && entry.kind !== 'device')
        ? entry.kind
        : (reading.kind || entry.kind);
      rows.push({ ...reading, key: entry.key, kind: resolvedKind, displayName: entry.customName || reading.name, order: entry.order });
    } else {
      const last = lastKnown.get(entry.key) || (entryMac ? lastKnown.get('mac:' + entryMac) : null) || null;
      rows.push({
        key: entry.key,
        name: entry.name,
        displayName: entry.customName || entry.name,
        kind: entry.kind,
        transport: entry.transport,
        status: 'unplugged',
        percent: last ? last.percent : null,
        charging: last ? last.charging : null,
        detail: null,
        components: [],
        updatedAt: null,
        source: 'registry',
        order: entry.order,
      });
    }
  }
  // 2) 有读数但不在注册表里的设备（新设备/未注册）追加在最后（按 Key 和 MAC 双重去重）。
  for (const [key, reading] of readingByKey) {
    if (usedKeys.has(key)) continue;
    const rMac = extractBtMac(key);
    if (rMac && usedMacs.has(rMac)) continue;
    rows.push({ ...reading, displayName: reading.name, order: 9999 });
  }

  // 3) 在线设备优先，其余按注册表顺序；截断到 maxRows。
  rows.sort((a, b) => {
    const ga = a.status === 'online' ? 0 : 1;
    const gb = b.status === 'online' ? 0 : 1;
    if (ga !== gb) return ga - gb;
    return (a.order ?? 9999) - (b.order ?? 9999) || a.displayName.localeCompare(b.displayName, 'zh');
  });
  const capped = rows.slice(0, Math.max(1, Number(state.maxRows) || 6));

  const onlineCount = rows.filter((r) => r.status === 'online').length;
  const daemonOk = pollState.daemonOk;
  return {
    ok: true,
    generatedAt: Date.now(),
    generatedAtText: nowHMS(),
    daemonVersion,
    daemonOk,
    degraded: !daemonOk,
    degradedReason: daemonOk ? null : 'daemon 不可用，仅显示注册表设备（devices.json）',
    devices: capped.map((row) => ({
      key: row.key,
      displayName: row.displayName,
      kind: row.kind,
      transport: row.transport,
      status: row.status,
      percent: row.percent,
      charging: row.charging,
      detail: row.detail,
      components: row.components,
      updatedAt: row.updatedAt,
      source: row.source,
      low: row.status === 'online' && row.percent != null && row.percent <= 20,
    })),
    hiddenCount: Math.max(0, rows.length - capped.length),
    onlineCount,
    totalCount: rows.length,
    errors,
  };
}

const SHARED_SNAPSHOT_FILE = join(SETTINGS_DIR, '.pb-shared-snapshot.json');
const SHARED_POLL_LOCK_FILE = join(SETTINGS_DIR, '.pb-poll.lock');
const CDP_LEADER_LOCK_FILE = join(SETTINGS_DIR, '.pb-cdp-leader.lock');
const SHARED_CACHE_TTL_MS = 60_000;
const FORCE_MIN_INTERVAL_MS = 15_000;
const EVENT_COOLDOWN_MS = 45_000;
const CDP_LEADER_TTL_MS = 15_000;

let lastConfigMtimeSig = '';
let lastReadingsCache = [];
let lastErrorsCache = [];

function getConfigMtimeSig() {
  const mtime = (p) => {
    try { return statSync(p).mtimeMs; } catch { return 0; }
  };
  return mtime(DEVICE_REGISTRY_FILE) + ':' + mtime(STATE_FILE);
}

/** 从跨进程共享快照同步更新的状态，避免多个 MCP 实例持有不同步时间戳互相覆盖导致卡片闪烁。 */
function syncSnapshotFromShared() {
  const shared = readSharedSnapshot();
  if (!shared || !shared.snapshot) return false;
  const sharedGen = Number(shared.snapshot.generatedAt) || 0;
  const localGen = Number(pollState.snapshot && pollState.snapshot.generatedAt) || 0;
  if (sharedGen > localGen) {
    pollState.snapshot = shared.snapshot;
    pollState.lastPolledAt = Number(shared.savedAtMs) || sharedGen;
    if (shared.snapshot.daemonVersion) pollState.daemonVersion = shared.snapshot.daemonVersion;
    pollState.daemonOk = Boolean(shared.snapshot.daemonOk);
    return true;
  }
  return false;
}

/** 跨进程 CDP 注入主控租约：同一时刻仅允许 1 个 server.mjs 执行定时保活注入，杜绝多实例乒乓重绘。 */
function acquireCdpLeaderLease() {
  try {
    mkdirSync(SETTINGS_DIR, { recursive: true });
    const now = Date.now();
    if (existsSync(CDP_LEADER_LOCK_FILE)) {
      try {
        const cur = JSON.parse(readFileSync(CDP_LEADER_LOCK_FILE, 'utf8'));
        const curPid = Number(cur && cur.pid);
        const curAt = Number(cur && cur.at) || 0;
        if (curPid && curPid !== process.pid && isPidAliveLocal(curPid) && now - curAt < CDP_LEADER_TTL_MS) {
          return false;
        }
      } catch {}
    }
    writeFileSync(CDP_LEADER_LOCK_FILE, JSON.stringify({ pid: process.pid, at: now, port: httpPort }), 'utf8');
    return true;
  } catch {
    return true;
  }
}

function releaseCdpLeaderLease() {
  try {
    if (!existsSync(CDP_LEADER_LOCK_FILE)) return;
    const cur = JSON.parse(readFileSync(CDP_LEADER_LOCK_FILE, 'utf8'));
    if (cur && Number(cur.pid) === process.pid) unlinkSync(CDP_LEADER_LOCK_FILE);
  } catch {}
}

/** 仅按最新 devices.json 与 pb-state.json 重建快照并推送到左侧栏（无需重扫硬件，毫秒级生效）。 */
async function reloadConfigAndInject() {
  try {
    Object.assign(state, loadState());
    lastConfigMtimeSig = getConfigMtimeSig();
    if (lastReadingsCache.length > 0 || pollState.daemonOk) {
      pollState.snapshot = buildSnapshot(lastReadingsCache, lastErrorsCache, pollState.daemonVersion);
      pollState.snapshot.refreshing = false;
      writeSharedSnapshot(pollState.snapshot);
    } else {
      await pollOnce({ force: true });
    }
    await injectAll();
  } catch (error) {
    log('配置热重载失败：' + msg(error));
  }
  return pollState.snapshot;
}

function isPidAliveLocal(pid) {
  const n = Number(pid);
  if (!Number.isInteger(n) || n <= 0) return false;
  try {
    process.kill(n, 0);
    return true;
  } catch (err) {
    return Boolean(err && err.code === 'EPERM');
  }
}

function readSharedSnapshot() {
  try {
    if (!existsSync(SHARED_SNAPSHOT_FILE)) return null;
    const data = JSON.parse(readFileSync(SHARED_SNAPSHOT_FILE, 'utf8'));
    if (data && data.snapshot && Number.isFinite(Number(data.savedAtMs))) return data;
  } catch {}
  return null;
}

function writeSharedSnapshot(snapshot) {
  try {
    mkdirSync(SETTINGS_DIR, { recursive: true });
    writeFileSync(SHARED_SNAPSHOT_FILE, JSON.stringify({ savedAtMs: Date.now(), pid: process.pid, snapshot }), 'utf8');
  } catch {}
}

function tryAcquirePollLock() {
  try {
    mkdirSync(SETTINGS_DIR, { recursive: true });
    const payload = JSON.stringify({ pid: process.pid, at: Date.now() });
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        writeFileSync(SHARED_POLL_LOCK_FILE, payload, { encoding: 'utf8', flag: 'wx' });
        return true;
      } catch (err) {
        if (!err || err.code !== 'EEXIST') return true;
        try {
          const raw = JSON.parse(readFileSync(SHARED_POLL_LOCK_FILE, 'utf8'));
          const alive = raw && raw.pid !== process.pid && isPidAliveLocal(raw.pid);
          const fresh = raw && Date.now() - Number(raw.at || 0) < 35_000;
          if (alive && fresh) return false;
        } catch {}
        try { unlinkSync(SHARED_POLL_LOCK_FILE); } catch {}
      }
    }
    return false;
  } catch {
    return true;
  }
}

function releasePollLock() {
  try {
    if (!existsSync(SHARED_POLL_LOCK_FILE)) return;
    const raw = JSON.parse(readFileSync(SHARED_POLL_LOCK_FILE, 'utf8'));
    if (raw && raw.pid === process.pid) unlinkSync(SHARED_POLL_LOCK_FILE);
  } catch {}
}

/** 一轮完整轮询：xinput → 适配器（2.4G/有线 HID）→ 标准电量 → BLE → Phone Link。 */
function pollOnce({ force = false, bypassCache = false } = {}) {
  if (pollState.inflight) {
    if (force) pollState.again = true;
    return pollState.inflight;
  }

  // 跨进程共享快照与互斥：防止多个 Antigravity/Orca/DSH 实例并发读写 2.4G HID 接收器导致外设重连风暴。
  // 手动强制刷新（bypassCache=true）跳过缓存，确保新切换的蓝牙设备能立刻扫出来。
  const shared = readSharedSnapshot();
  if (shared && !bypassCache) {
    const ageMs = Date.now() - Number(shared.savedAtMs);
    const minInterval = force ? FORCE_MIN_INTERVAL_MS : SHARED_CACHE_TTL_MS;
    if (ageMs >= 0 && ageMs < minInterval) {
      pollState.snapshot = shared.snapshot;
      pollState.lastPolledAt = Number(shared.savedAtMs);
      if (shared.snapshot.daemonVersion) pollState.daemonVersion = shared.snapshot.daemonVersion;
      pollState.daemonOk = Boolean(shared.snapshot.daemonOk);
      return Promise.resolve(pollState.snapshot);
    }
  }
  if (!tryAcquirePollLock()) {
    if (shared && shared.snapshot) {
      pollState.snapshot = shared.snapshot;
      return Promise.resolve(pollState.snapshot);
    }
    return Promise.resolve(pollState.snapshot);
  }

  pollState.inflight = (async () => {
    // 每次实际轮询前热重载本地配置与用户适配器，改 pb-state.json 或新增适配器免重启生效。
    try {
      Object.assign(state, loadState());
      loadAdapters();
    } catch {}
    const errors = [];
    const readings = [];
    let daemonVersion = pollState.daemonVersion;

    // 0) daemon 健康检查；失败时进入降级模式（只显示 devices.json 注册表）。
    if (daemon) {
      try {
        const pong = await daemon.request('ping', {}, 8000);
        daemonVersion = (pong && pong.version) || '0.1.0';
        pollState.daemonOk = true;
      } catch (error) {
        pollState.daemonOk = false;
        errors.push('daemon 不可用：' + msg(error));
      }
    } else {
      pollState.daemonOk = false;
      errors.push('未找到 peripheral-battery-daemon.exe（可设 PB_PACKAGE_DIR 指定包目录）');
    }

    if (pollState.daemonOk && daemon) {
      // 1) XInput 手柄（可选数据源，失败不影响其他源）。
      try {
        const xi = await daemon.request('xinput', {});
        for (const d of xi.devices || []) readings.push(normalizeReading(d, 'xinput'));
      } catch {
        // 没有手柄是常态。
      }

      // 2) 出厂/用户适配器：2.4G 与有线 HID 设备（罗技 G502、迈从 K99 V2 等）。
      try {
        await readAdapterDevices((device) => readings.push(device));
      } catch (error) {
        errors.push('适配器读取失败：' + msg(error));
      }

      // 3) 标准 HID Battery Usage（通用兜底，跳过已被适配器覆盖的设备）。
      try {
        const generic = await daemon.request('genericBattery', {}, 20000);
        for (const d of generic.devices || []) {
          const normalized = normalizeReading(d, 'generic');
          const duplicated = readings.some(
            (r) => r.key === normalized.key || (r.name && r.name === normalized.name),
          );
          if (!duplicated) readings.push(normalized);
        }
      } catch {
        // 旧 daemon 不支持时忽略。
      }

      // 5) Phone Link 手机（可选数据源）。
      try {
        const phone = await daemon.request('phonelink', {}, 10000);
        for (const d of phone.devices || []) readings.push(normalizeReading(d, 'phonelink'));
      } catch {
        // 没有 Phone Link 是常态。
      }
    }

    // 4) 蓝牙（BLE / Fast Pair / Windows 已知电量），独立于主 daemon，即使 daemon 降级也能读到蓝牙电量。
    try {
      const ble = await ensureBle(force, bypassCache);
      for (const d of ble) readings.push(d);
    } catch (error) {
      errors.push('蓝牙扫描失败：' + msg(error));
    }

    lastReadingsCache = readings;
    lastErrorsCache = errors;
    lastConfigMtimeSig = getConfigMtimeSig();
    pollState.snapshot = buildSnapshot(readings, errors, daemonVersion);
    pollState.snapshot.refreshing = false;
    pollState.lastPolledAt = Date.now();
    if (daemonVersion) pollState.daemonVersion = daemonVersion;
    writeSharedSnapshot(pollState.snapshot);
    return pollState.snapshot;
  })();

  pollState.inflight.finally(() => {
    releasePollLock();
    pollState.inflight = null;
    if (pollState.again) {
      pollState.again = false;
      setTimeout(() => pollOnce({ force: true }).catch(() => {}), 1500);
    }
  });
  return pollState.inflight;
}

// ----------------------------------------------------------------------------
// 八、本机 HTTP 刷新通道：手动刷新的降级数据入口（仅监听 127.0.0.1）
// ----------------------------------------------------------------------------

let httpPort = 0;

function startHttpServer() {
  const handler = (req, res) => {
    // 卡片页面与端口不同源，统一放开 CORS（只绑 127.0.0.1，无安全暴露面）。
    res.setHeader('access-control-allow-origin', '*');
    res.setHeader('access-control-allow-methods', 'GET,POST,OPTIONS');
    res.setHeader('access-control-allow-headers', '*');
    if (req.method === 'OPTIONS') {
      res.writeHead(204);
      res.end();
      return;
    }
    const sendJson = (code, obj) => {
      res.writeHead(code, { 'content-type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify(obj));
    };
    const url = (req.url || '/').split('?')[0];
    if (req.method === 'GET' && url === '/snapshot') {
      sendJson(200, pollState.snapshot);
    } else if (req.method === 'POST' && url === '/refresh') {
      pollOnce({ force: true, bypassCache: true })
        .then(async (snap) => { await injectAll().catch(() => {}); sendJson(200, snap); })
        .catch((error) => sendJson(500, { ok: false, error: msg(error) }));
    } else if (req.method === 'POST' && url === '/reload') {
      reloadConfigAndInject()
        .then((snap) => sendJson(200, snap))
        .catch((error) => sendJson(500, { ok: false, error: msg(error) }));
    } else if (req.method === 'GET' && url === '/health') {
      sendJson(200, {
        ok: true,
        plugin: 'peripheral-battery',
        version: PLUGIN_VERSION,
        daemonOk: pollState.daemonOk,
        onlineCount: pollState.snapshot.onlineCount,
        lastPolledAt: pollState.lastPolledAt,
        bleReadings: bleCache.readings.length,
        bleError: bleCache.error,
        winFallbackCount: bleCache.winFallbackCount,
        winFallbackError: bleCache.winFallbackError,
      });
    } else {
      sendJson(404, { ok: false, error: 'not found' });
    }
  };

  const base = Math.max(1024, Math.min(65535, Number(state.httpPort) || 39171));
  const tryPort = (port, remaining) => {
    const server = createServer(handler);
    server.on('error', () => {
      if (remaining > 0) tryPort(port + 1, remaining - 1);
      else log('HTTP 刷新通道未能绑定端口（' + base + ' 起 16 个均被占用），手动刷新将走 CDP binding/兜底');
    });
    server.listen(port, '127.0.0.1', () => {
      httpPort = port;
      state.httpPort = port;
      saveState(state);
      log('HTTP 刷新通道已启动：http://127.0.0.1:' + port + '/refresh');
    });
  };
  tryPort(base, 16);
}

// ----------------------------------------------------------------------------
// 九、CDP 注入：把磨砂液态玻璃卡片插到「上下文/配额」卡片正上方（位置 ①）
//
// 手动刷新链路（修复后，三层递进）：
//   ① CDP Runtime.addBinding 回调（主路径）：点击 → window.__pbRequestRefresh() →
//      本进程收到 Runtime.bindingCalled → pollOnce(force) → Runtime.evaluate 推送
//      新快照到 window.__pbApplySnapshot → 卡片立即重绘。页面侧零 fetch，
//      天然免疫 CSP / 混合内容 / 回环端口漂移；
//   ② 本机 HTTP POST /refresh（次路径）：binding 不可用或 4 秒无推送时降级使用；
//   ③ data-pb-refresh-pending 兜底标志：两者都失败时置标志，由 keep-alive 注入循环
//      拾取后强制轮询（≤5 秒）。
// ----------------------------------------------------------------------------

/** 收集 Antigravity 的 CDP 调试端口（DevToolsActivePort 第一行 + 常见回退端口）。 */
function getCdpPorts() {
  const ports = new Set();
  const appData = process.env.APPDATA || '';
  const localAppData = process.env.LOCALAPPDATA || '';
  const candidates = [
    join(appData, 'Antigravity', 'DevToolsActivePort'),
    join(localAppData, 'Antigravity', 'DevToolsActivePort'),
  ];
  for (const file of candidates) {
    try {
      if (existsSync(file)) {
        const firstLine = readFileSync(file, 'utf8').split(/\r?\n/)[0].trim();
        const port = Number.parseInt(firstLine, 10);
        if (port > 0 && port <= 65535) ports.add(port);
      }
    } catch {
      // 单个候选失败不影响其他。
    }
  }
  for (const fallback of [9222, 9223, 9229]) ports.add(fallback);
  return [...ports];
}

/** 手动刷新 CDP binding 名：页面点击 → bindingCalled → 服务端强制轮询并推送新快照。 */
const PB_BINDING_NAME = '__pbRequestRefresh';

/** 每个目标页面的常驻 CDP 会话（WebSocket 长连接 + Runtime.addBinding）。 */
const cdpSessions = new Map();

/** 向会话发送一条 CDP 命令并等待结果（失败/超时返回 null）。 */
function cdpCommand(entry, method, params, timeoutMs = 4000) {
  return new Promise((resolve) => {
    if (!entry || entry.closed || !entry.ws || entry.ws.readyState !== 1) {
      resolve(null);
      return;
    }
    const id = entry.nextId++;
    const timer = setTimeout(() => {
      entry.pending.delete(id);
      resolve(null);
    }, timeoutMs);
    entry.pending.set(id, { timer, resolve });
    try {
      entry.ws.send(JSON.stringify({ id, method, params }));
    } catch {
      clearTimeout(timer);
      entry.pending.delete(id);
      resolve(null);
    }
  });
}

/** 对会话页面求值一段表达式，返回字符串结果（失败返回 null）。 */
async function cdpEvaluate(entry, expression, timeoutMs = 4000) {
  const response = await cdpCommand(entry, 'Runtime.evaluate', {
    expression,
    returnByValue: true,
  }, timeoutMs);
  const result = response && response.result;
  if (!result || result.exceptionDetails) return null;
  const value = result.result && result.result.value;
  return value == null ? null : String(value);
}

/** 收到页面 binding 回调：强制轮询一轮，并把新快照推回页面（无需页面侧 fetch）。 */
async function handleManualRefreshBinding(entry) {
  log('收到卡片手动刷新（CDP binding 回调），强制轮询一次并推送新快照');
  const snap = await pollOnce({ force: true, bypassCache: true }).catch((error) => ({
    ok: false,
    degraded: true,
    degradedReason: msg(error),
    generatedAt: 0,
    generatedAtText: '',
    devices: [],
    errors: [msg(error)],
  }));
  // 第二个 JSON.stringify 把快照变成安全的字符串字面量，页面侧再 JSON.parse。
  await cdpEvaluate(
    entry,
    'window.__pbApplySnapshot(' + JSON.stringify(JSON.stringify(snap)) + ', "binding")',
    8000,
  ).catch(() => {});
}

/** 建立（或复用）到目标页面的常驻 CDP 会话；失败返回 null。 */
const openingSessions = new Map();

function ensureCdpSession(target) {
  const existing = cdpSessions.get(target.id);
  if (existing && !existing.closed && existing.bindingReady) {
    return Promise.resolve(existing);
  }
  // 并发去重：同一目标同时只允许一个建连过程（keep-alive 5 秒节拍下避免双 WS）。
  const pendingOpen = openingSessions.get(target.id);
  if (pendingOpen) return pendingOpen;
  const opening = openCdpSession(target).finally(() => {
    if (openingSessions.get(target.id) === opening) openingSessions.delete(target.id);
  });
  openingSessions.set(target.id, opening);
  return opening;
}

function openCdpSession(target) {
  return new Promise((resolve) => {
    let settled = false;
    const entry = {
      id: target.id,
      title: String(target.title || '').slice(0, 60),
      ws: null,
      nextId: 1,
      pending: new Map(),
      bindingReady: false,
      closed: false,
    };
    const finish = (value) => {
      if (settled) return;
      settled = true;
      resolve(value);
    };
    const connectTimer = setTimeout(() => finish(null), 3500);
    const ws = new WebSocket(target.webSocketDebuggerUrl);
    entry.ws = ws;
    const settleFail = () => {
      clearTimeout(connectTimer);
      finish(null);
    };
    ws.onopen = async () => {
      const enabled = await cdpCommand(entry, 'Runtime.enable', {}, 2000);
      if (!enabled) {
        entry.closed = true;
        try { ws.close(); } catch { /* 忽略 */ }
        settleFail();
        return;
      }
      const bound = await cdpCommand(entry, 'Runtime.addBinding', { name: PB_BINDING_NAME }, 2000);
      if (!bound) {
        entry.closed = true;
        try { ws.close(); } catch { /* 忽略 */ }
        settleFail();
        return;
      }
      entry.bindingReady = true;
      clearTimeout(connectTimer);
      finish(entry);
    };
    ws.onmessage = (ev) => {
      let data;
      try {
        data = JSON.parse(String(ev.data));
      } catch {
        return;
      }
      if (data.id !== undefined) {
        const pending = entry.pending.get(data.id);
        if (pending) {
          entry.pending.delete(data.id);
          clearTimeout(pending.timer);
          pending.resolve(data);
        }
        return;
      }
      if (data.method === 'Runtime.bindingCalled' && data.params && data.params.name === PB_BINDING_NAME) {
        handleManualRefreshBinding(entry).catch(() => {});
      }
    };
    ws.onerror = () => {
      entry.closed = true;
      if (cdpSessions.get(entry.id) === entry) cdpSessions.delete(entry.id);
      settleFail();
    };
    ws.onclose = () => {
      entry.closed = true;
      for (const [, pending] of entry.pending) {
        clearTimeout(pending.timer);
        pending.resolve(null);
      }
      entry.pending.clear();
      if (cdpSessions.get(entry.id) === entry) cdpSessions.delete(entry.id);
      settleFail();
    };
    cdpSessions.set(entry.id, entry);
  });
}

/** 关闭全部 CDP 会话（--once 退出前调用）。 */
function disposeCdpSessions() {
  for (const [, entry] of cdpSessions) {
    entry.closed = true;
    try { entry.ws && entry.ws.close(); } catch { /* 忽略 */ }
  }
  cdpSessions.clear();
}

/** 页面内执行的注入脚本主体（无模板字符串，纯字符串拼接，便于嵌入常量）。 */
const INJECT_BODY = [
  "(() => {",
  "  var HOST_ID = 'peripheral-battery-card-host';",
  "  var SNAP = __PB_SNAPSHOT__;",
  "  var PORT = __PB_PORT__;",
  "  var KIND_ICON = __PB_ICONS__;",
  "  try {",
  "    // ---- 1) 定位左侧栏列：设置按钮 → 页脚容器 → 侧栏列（与 agy-beautify 同一锚定链）----",
  "    var settingsBtn = document.querySelector('button[data-testid=\"settings-button\"]');",
  "    var footerWrap = settingsBtn ? settingsBtn.parentElement : null;",
  "    var col = footerWrap ? footerWrap.parentElement : null;",
  "    if (!col) return '{\"state\":\"no-anchor\"}';",
  "    // ---- 2) 选锚点：优先 agy-beautify 的「上下文/配额」Dock（插到其正上方 = 位置 ①）；",
  "    //        Dock 不存在时退化为底部分隔线/页脚上方，仍保持同一位置。----",
  "    var host = document.getElementById(HOST_ID);",
  "    var dock = document.getElementById('agy-beautify-sidebar-dock');",
  "    var anchor;",
  "    if (dock && dock.parentElement === col && dock !== host) {",
  "      anchor = dock;",
  "    } else {",
  "      var prev = footerWrap.previousElementSibling;",
  "      anchor = (prev && prev !== host && prev.childElementCount === 0 && String(prev.className || '').indexOf('h-px') >= 0) ? prev : footerWrap;",
  "    }",
  "    // ---- 3) 建挂载点：宿主容器内边距与 agy Dock 完全一致（4px 8px 6px）→ 宽度对齐 ----",
  "    var fresh = !host || !host.isConnected || host.parentElement !== col;",
  "    if (fresh) {",
  "      if (host) host.remove();",
  "      host = document.createElement('div');",
  "      host.id = HOST_ID;",
  "      host.style.cssText = 'flex-shrink:0;width:100%;padding:4px 8px 6px;box-sizing:border-box;min-width:0;';",
  "      host.attachShadow({ mode: 'open' });",
  "    }",
  "    if (host.nextElementSibling !== anchor) col.insertBefore(host, anchor);",
  "    // ---- 4) 单调时间戳与签名比对：绝不用旧快照覆盖新渲染，内容没变时只保位不重绘 ----",
  "    var pending = host.getAttribute('data-pb-refresh-pending') === '1';",
  "    if (!fresh && !pending && SNAP.generatedAt && host.__pbGeneratedAt && SNAP.generatedAt < host.__pbGeneratedAt) {",
  "      return '{\"state\":\"stale-skipped\",\"pending\":false}';",
  "    }",
  "    var sigParts = ['v' + SNAP.generatedAt];",
  "    for (var i = 0; i < SNAP.devices.length; i++) {",
  "      var d0 = SNAP.devices[i];",
  "      sigParts.push(d0.key + ':' + d0.status + ':' + d0.percent + ':' + (d0.charging ? 1 : 0) + ':' + d0.displayName);",
  "    }",
  "    var sig = sigParts.join('|');",
  "    if (!fresh && host.__pbSig === sig && !pending) return '{\"state\":\"kept\",\"pending\":false}';",
  "    host.__pbSig = sig;",
  "    host.removeAttribute('data-pb-refresh-pending');",
  "    var dark = document.body.classList.contains('dark') || document.body.classList.contains('theme-dark') || document.documentElement.classList.contains('dark');",
  "    // ---- 5) 调色板：与下方监控卡片（液态玻璃）保持同一套明暗变量 ----",
  "    var P = dark ? {",
  "      bg: 'linear-gradient(155deg, rgba(28,37,62,0.72), rgba(15,21,38,0.62))',",
  "      bd: 'rgba(255,255,255,0.14)',",
  "      sh: '0 8px 22px rgba(0,0,0,0.28), inset 0 1px 0 rgba(255,255,255,0.15)',",
  "      main: '#f1f5f9', sub: '#cbd5e1', muted: '#94a3b8',",
  "      track: 'rgba(255,255,255,0.1)', div: 'rgba(255,255,255,0.09)', hover: 'rgba(255,255,255,0.09)',",
  "      ok: '#4ade80', okFill: 'linear-gradient(90deg,#34d399,#38bdf8)'",
  "    } : {",
  "      bg: 'linear-gradient(155deg, rgba(255,255,255,0.82), rgba(242,247,255,0.66))',",
  "      bd: 'rgba(255,255,255,0.86)',",
  "      sh: '0 6px 18px rgba(15,23,42,0.08), inset 0 1px 0 rgba(255,255,255,0.95)',",
  "      main: '#0f172a', sub: '#334155', muted: '#64748b',",
  "      track: 'rgba(15,23,42,0.095)', div: 'rgba(15,23,42,0.08)', hover: 'rgba(15,23,42,0.06)',",
  "      ok: '#059669', okFill: 'linear-gradient(90deg,#10b981,#38bdf8)'",
  "    };",
  "    function esc(s) {",
  "      return String(s == null ? '' : s).replace(/[&<>'\"]/g, function (c) {",
  "        return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '\"': '&quot;', \"'\": '&#39;' }[c];",
  "      });",
  "    }",
  "    function valueText(d) {",
  "      if (d.status === 'online') return d.percent == null ? '电量未知' : (d.charging ? '⚡ ' + d.percent + '%' : d.percent + '%');",
  "      if (d.status === 'asleep') return d.percent != null ? '休眠 · 上次 ' + d.percent + '%' : '休眠';",
  "      if (d.status === 'unplugged') return d.percent != null ? '离线 · 上次 ' + d.percent + '%' : '离线';",
  "      if (d.status === 'missing') return '未接入';",
  "      return '读取失败';",
  "    }",
  "    function toneFor(d) {",
  "      if (d.status !== 'online' || d.percent == null) return { val: P.muted, fill: P.track, low: false, dim: true, chg: false };",
  "      if (d.charging === true) return { val: dark ? '#38bdf8' : '#0284c7', fill: 'linear-gradient(90deg,#10b981,#38bdf8,#22d3ee,#10b981)', low: false, dim: false, chg: true };",
  "      if (d.percent <= 20) return { val: '#ff6b6b', fill: 'linear-gradient(90deg,#f97316,#ef4444)', low: true, dim: false, chg: false };",
  "      if (d.percent <= 50) return { val: '#fa8c16', fill: 'linear-gradient(90deg,#fbbf24,#f97316)', low: false, dim: false, chg: false };",
  "      return { val: P.ok, fill: P.okFill, low: false, dim: false, chg: false };",
  "    }",
  "    // ---- 6) 渲染卡片（可被手动刷新按钮携带新快照重复调用）----",
  "    function renderCard(snap) {",
  "      var rowsHtml = [];",
  "      var devices = snap.devices || [];",
  "      if (devices.length === 0) {",
  "        rowsHtml.push('<div class=\"pb-off\">' + esc(snap.degradedReason || '未发现在线外设') + '</div>');",
  "      }",
  "      for (var i = 0; i < devices.length; i++) {",
  "        var d = devices[i];",
  "        var tone = toneFor(d);",
  "        var tipParts = [];",
  "        if (d.charging === true) tipParts.push(d.detail && d.detail.indexOf('充电中') >= 0 ? ('⚡ ' + d.detail) : '⚡ 充电中');",
  "        if (d.transport) tipParts.push(d.transport);",
  "        if (d.detail && !(d.charging === true && d.detail.indexOf('充电中') >= 0)) tipParts.push(d.detail);",
  "        if (d.updatedAt) tipParts.push(d.updatedAt + ' 读取');",
  "        if (d.components && d.components.length) {",
  "          tipParts.push(d.components.map(function (c) { return (c.label || '') + ' ' + (c.percent == null ? '?' : c.percent) + '%'; }).join(' / '));",
  "        }",
  "        var tipText = tipParts.join(' · ');",
  "        var pct = d.percent == null ? 0 : Math.max(0, Math.min(100, d.percent));",
  "        rowsHtml.push(",
  "          '<div class=\"pb-item' + (tone.low ? ' pb-low' : '') + (tone.chg ? ' pb-charging' : '') + '\" title=\"' + esc(tipText) + '\">',",
  "          (tipText ? '<div class=\"pb-tip\">' + esc(tipText) + '</div>' : ''),",
  "          '<div class=\"pb-row\">',",
  "          '<span class=\"pb-ico\">' + (KIND_ICON[d.kind] || KIND_ICON.device) + '</span>',",
  "          '<span class=\"pb-name\">' + esc(d.displayName) + '</span>',",
  "          '<span class=\"pb-val\" style=\"color:' + tone.val + '\">' + esc(valueText(d)) + '</span>',",
  "          '</div>',",
  "          '<div class=\"pb-track\"><div class=\"pb-fill\" style=\"width:' + pct + '%;background-image:' + (tone.dim ? 'none' : tone.fill) + ';background-color:' + (tone.dim ? P.track : 'transparent') + (tone.dim ? '' : ';box-shadow:0 0 8px rgba(56,189,248,0.35)') + '\"></div></div>',",
  "          '</div>'",
  "        );",
  "      }",
  "      var footParts = [];",
  "      if (snap.generatedAtText) footParts.push(snap.generatedAtText + ' 更新');",
  "      footParts.push(snap.onlineCount + '/' + snap.totalCount + ' 在线');",
  "      if (snap.hiddenCount > 0) footParts.push('+' + snap.hiddenCount + ' 未显示');",
  "      if (snap.degraded) footParts.push('降级：devices.json');",
  "      var refreshSvg = '<svg width=\"12\" height=\"12\" viewBox=\"0 0 24 24\" fill=\"none\" stroke=\"currentColor\" stroke-width=\"2.3\" stroke-linecap=\"round\" stroke-linejoin=\"round\" aria-hidden=\"true\"><path d=\"M3 12a9 9 0 0 1 9-9 9.75 9.75 0 0 1 6.74 2.74L21 8\"/><path d=\"M21 3v5h-5\"/><path d=\"M21 12a9 9 0 0 1-9 9 9.75 9.75 0 0 1-6.74-2.74L3 16\"/><path d=\"M8 16H3v5\"/></svg>';",
  "      var battSvg = '<svg width=\"12\" height=\"12\" viewBox=\"0 0 24 24\" fill=\"none\" stroke=\"currentColor\" stroke-width=\"2\" stroke-linecap=\"round\" stroke-linejoin=\"round\" aria-hidden=\"true\"><rect x=\"2\" y=\"8\" width=\"15\" height=\"9\" rx=\"2.5\"/><path d=\"M21 11.5v2\"/><path d=\"M10.5 10l-2.5 3h3l-2.5 3\"/></svg>';",
  "      var styleEl = shadow.getElementById('pbStyle');",
  "      var rootEl = shadow.getElementById('pbRoot');",
  "      var themeKey = (dark ? 'dark' : 'light') + ':v112';",
  "      if (!styleEl || !rootEl || host.__pbTheme !== themeKey) {",
  "        host.__pbTheme = themeKey;",
  "        shadow.innerHTML = [",
  "          '<style id=\"pbStyle\">',",
  "          '* { box-sizing: border-box; }',",
  "          '.pb-card { position:relative; width:100%; min-width:0; overflow:visible; border-radius:13px; padding:9px 10px 8px;',",
  "            'font-family:inherit; font-size:11px; color:' + P.main + '; background:' + P.bg + '; border:1px solid ' + P.bd + ';',",
  "            'box-shadow:' + P.sh + '; backdrop-filter:blur(18px) saturate(175%); -webkit-backdrop-filter:blur(18px) saturate(175%);',",
  "            'user-select:none; }',",
  "          '.pb-hd { display:flex; align-items:center; justify-content:space-between; gap:6px; }',",
  "          '.pb-title { display:inline-flex; align-items:center; gap:5px; font-weight:700; font-size:11px; color:' + P.main + '; }',",
  "          '.pb-refresh { border:0; background:transparent; color:' + P.muted + '; width:20px; height:20px; border-radius:6px;',",
  "            'display:grid; place-items:center; cursor:pointer; padding:0; transition:background .12s ease,color .12s ease; flex:0 0 auto; }',",
  "          '.pb-refresh:hover { background:' + P.hover + '; color:' + P.main + '; }',",
  "          '.pb-refresh[data-busy=\"1\"] svg { animation:pb-spin .9s linear infinite; }',",
  "          '@keyframes pb-spin { to { transform:rotate(360deg); } }',",
  "          '.pb-rows { display:flex; flex-direction:column; gap:7px; margin-top:7px; }',",
  "          '.pb-item { position:relative; min-width:0; border-radius:6px; padding:1px 0; }',",
  "          '.pb-tip { position:absolute; left:0; right:0; bottom:calc(100% + 4px); z-index:30; pointer-events:none;',",
  "            'opacity:0; transform:translateY(3px); transition:opacity .14s ease,transform .14s ease;',",
  "            'padding:4px 7px; border-radius:7px; font-size:10px; line-height:1.35; white-space:normal; word-break:break-word;',",
  "            'color:' + (dark ? '#e2e8f0' : '#0f172a') + '; background:' + (dark ? 'rgba(15,23,42,0.94)' : 'rgba(255,255,255,0.96)') + ';',",
  "            'border:1px solid ' + (dark ? 'rgba(56,189,248,0.35)' : 'rgba(15,23,42,0.14)') + '; box-shadow:0 6px 16px rgba(0,0,0,0.28); }',",
  "          '.pb-item:hover .pb-tip { opacity:1; transform:translateY(0); }',",
  "          '.pb-row { display:flex; align-items:center; gap:6px; min-width:0; }',",
  "          '.pb-ico { flex:0 0 auto; font-size:12px; line-height:1; }',",
  "          '.pb-name { flex:1 1 auto; min-width:0; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; color:' + P.sub + '; }',",
  "          '.pb-val { flex:0 0 auto; font-weight:800; font-variant-numeric:tabular-nums; font-size:11px; }',",
  "          '.pb-track { position:relative; height:5px; border-radius:999px; background:' + P.track + '; overflow:hidden; margin-top:4px; }',",
  "          '.pb-fill { position:absolute; left:0; top:0; bottom:0; border-radius:999px; overflow:hidden; transition:width .25s ease; }',",
  "          '.pb-low .pb-val { animation:pb-blink 1.6s ease-in-out infinite; }',",
  "          '@keyframes pb-blink { 0%,100% { opacity:1; } 50% { opacity:.5; } }',",
  "          '.pb-charging .pb-fill { background-size:200% 100% !important; animation:pb-charge-flow 2s linear infinite; }',",
  "          '.pb-charging .pb-fill::after { content:\"\"; position:absolute; top:0; bottom:0; left:0; width:45%;',",
  "            'background:linear-gradient(90deg, transparent, rgba(255,255,255,0.75), transparent);',",
  "            'animation:pb-charge-sheen 1.5s ease-in-out infinite; }',",
  "          '@keyframes pb-charge-flow { 0% { background-position:0% 0; } 100% { background-position:200% 0; } }',",
  "          '@keyframes pb-charge-sheen { 0% { transform:translateX(-120%); } 100% { transform:translateX(280%); } }',",
  "          '.pb-off { color:' + P.muted + '; font-size:10.5px; padding:3px 0 1px; }',",
  "          '.pb-foot { margin-top:8px; padding-top:5px; border-top:1px solid ' + P.div + '; font-size:9.5px; color:' + P.muted + ';',",
  "            'display:flex; justify-content:space-between; gap:6px; font-variant-numeric:tabular-nums; }',",
  "          '</style>',",
  "          '<div id=\"pbRoot\"></div>'",
  "        ].join('');",
  "        rootEl = shadow.getElementById('pbRoot');",
  "      }",
  "      rootEl.innerHTML = [",
  "        '<div class=\"pb-card\">',",
  "        '<div class=\"pb-hd\">',",
  "        '<span class=\"pb-title\">' + battSvg + '<span>外设电量</span></span>',",
  "        '<button type=\"button\" class=\"pb-refresh\" id=\"pbRefreshBtn\" title=\"刷新外设电量\" aria-label=\"刷新外设电量\">' + refreshSvg + '</button>',",
  "        '</div>',",
  "        '<div class=\"pb-rows\">' + rowsHtml.join('') + '</div>',",
  "        '<div class=\"pb-foot\"><span>' + esc(footParts.join(' · ')) + '</span><span>' + esc(snap.daemonVersion ? 'daemon v' + snap.daemonVersion : '') + '</span></div>',",
  "        '</div>'",
  "      ].join('');",
  "      host.__pbGeneratedAt = snap.generatedAt || 0;",
  "      // ---- 手动刷新三层链路：CDP binding 主路径 → HTTP 降级 → pending 兜底 ----",
  "      var applySnap = function (snap2, path) {",
  "        if (!snap2 || !Array.isArray(snap2.devices)) return false;",
  "        if (path) host.setAttribute('data-pb-refresh-path', path);",
  "        host.__pbSig = renderCard(snap2);",
  "        host.removeAttribute('data-pb-refresh-pending');",
  "        return true;",
  "      };",
  "      host.__pbApply = function (json, path) {",
  "        try {",
  "          var snap2 = typeof json === 'string' ? JSON.parse(json) : json;",
  "          if (applySnap(snap2, path || 'binding')) {",
  "            var nb = shadow.getElementById('pbRefreshBtn');",
  "            if (nb) nb.removeAttribute('data-busy');",
  "            return 'ok';",
  "          }",
  "          return 'bad';",
  "        } catch (e) { return 'err:' + e; }",
  "      };",
  "      var settlePending = function () {",
  "        host.setAttribute('data-pb-refresh-path', 'pending');",
  "        host.setAttribute('data-pb-refresh-pending', '1');",
  "        var pb = shadow.getElementById('pbRefreshBtn');",
  "        if (pb) pb.removeAttribute('data-busy');",
  "      };",
  "      var tryHttp = function () {",
  "        try {",
  "          var ctrl = new AbortController();",
  "          var timer = setTimeout(function () { ctrl.abort(); }, 3500);",
  "          fetch('http://127.0.0.1:' + PORT + '/refresh', { method: 'POST', cache: 'no-store', signal: ctrl.signal })",
  "            .then(function (resp) { clearTimeout(timer); return resp.json(); })",
  "            .then(function (data) {",
  "              if (data && Array.isArray(data.devices)) {",
  "                host.__pbApply(JSON.stringify(data), 'http');",
  "              } else {",
  "                settlePending();",
  "              }",
  "            })",
  "            .catch(function () { settlePending(); });",
  "        } catch (e) { settlePending(); }",
  "      };",
  "      var btn = shadow.getElementById('pbRefreshBtn');",
  "      if (btn) btn.onclick = function () {",
  "        if (btn.getAttribute('data-busy') === '1') return;",
  "        btn.setAttribute('data-busy', '1');",
  "        if (typeof window.__pbRequestRefresh === 'function') {",
  "          // 主路径：CDP binding 回调。服务端强制轮询后经 __pbApplySnapshot 推送新快照。",
  "          host.setAttribute('data-pb-refresh-path', 'binding');",
  "          try {",
  "            window.__pbRequestRefresh(JSON.stringify({ t: Date.now() }));",
  "            setTimeout(function () {",
  "              var cb = shadow.getElementById('pbRefreshBtn');",
  "              if (cb && cb.getAttribute('data-busy') === '1') tryHttp();",
  "            }, 4000);",
  "          } catch (e) {",
  "            tryHttp();",
  "          }",
  "        } else {",
  "          tryHttp();",
  "        }",
  "      };",
  "      var parts = ['v' + snap.generatedAt];",
  "      for (var j = 0; j < snap.devices.length; j++) {",
  "        var d2 = snap.devices[j];",
  "        parts.push(d2.key + ':' + d2.status + ':' + d2.percent + ':' + (d2.charging ? 1 : 0) + ':' + d2.displayName);",
  "      }",
  "      return parts.join('|');",
  "    }",
  "    var shadow = host.shadowRoot;",
  "    // ---- 7) 页面级桥接 API：服务端推送快照 / 验证读取卡片状态 ----",
  "    window.__pbApplySnapshot = function (json, path) {",
  "      try {",
  "        var h = document.getElementById(HOST_ID);",
  "        if (!h || !h.shadowRoot || typeof h.__pbApply !== 'function') return 'no-renderer';",
  "        return h.__pbApply(json, path || 'binding');",
  "      } catch (e) { return 'err:' + e; }",
  "    };",
  "    window.__pbCardInfo = function () {",
  "      try {",
  "        var h = document.getElementById(HOST_ID);",
  "        if (!h || !h.shadowRoot) return null;",
  "        var foot = h.shadowRoot.querySelector('.pb-foot span');",
  "        var cb = h.shadowRoot.getElementById('pbRefreshBtn');",
  "        return {",
  "          generatedAt: h.__pbGeneratedAt || 0,",
  "          footText: foot ? String(foot.textContent) : null,",
  "          busy: cb ? cb.getAttribute('data-busy') === '1' : null,",
  "          pending: h.getAttribute('data-pb-refresh-pending') === '1',",
  "          lastPath: h.getAttribute('data-pb-refresh-path') || null,",
  "          binding: typeof window.__pbRequestRefresh === 'function',",
  "          applyReady: typeof h.__pbApply === 'function'",
  "        };",
  "      } catch (e) { return { error: String((e && e.message) || e) }; }",
  "    };",
  "    renderCard(SNAP);",
  "    return '{\"state\":\"rendered\",\"pending\":' + (pending ? 'true' : 'false') + ',\"rows\":' + (SNAP.devices ? SNAP.devices.length : 0) + '}';",
  "  } catch (e) {",
  "    return '{\"state\":\"error\",\"error\":' + JSON.stringify(String((e && e.message) || e)) + '}';",
  "  }",
  "})()",
].join('\n');

/** 组装注入表达式：把快照/端口/图标表以 JSON 字面量嵌入页面脚本。 */
function buildInjectScript(snapshot, port) {
  return INJECT_BODY
    .replace('__PB_SNAPSHOT__', () => JSON.stringify(snapshot))
    .replace('__PB_PORT__', () => JSON.stringify(port))
    .replace('__PB_ICONS__', () => JSON.stringify({
      mouse: '🖱️', keyboard: '⌨️', headset: '🎧', gamepad: '🎮',
      phone: '📱', pen: '🖋️', bluetooth: '🎧', device: '🔋',
    }));
}

/** 对所有 Antigravity 主窗口页面注入一次，返回每个页面的结果。 */
async function injectAll() {
  syncSnapshotFromShared();
  const expression = buildInjectScript(pollState.snapshot, httpPort);
  const results = [];
  for (const port of getCdpPorts()) {
    let targets = null;
    try {
      const res = await fetch('http://127.0.0.1:' + port + '/json/list', { signal: AbortSignal.timeout(1500) });
      if (!res.ok) continue;
      targets = await res.json();
    } catch {
      continue;
    }
    for (const target of targets) {
      if (target.type !== 'page' || !target.webSocketDebuggerUrl) continue;
      if (!/Antigravity/i.test(target.title || '')) continue;
      const entry = await ensureCdpSession(target);
      if (!entry) {
        results.push({ title: String(target.title || '').slice(0, 60), state: 'no-cdp-session' });
        continue;
      }
      const out = await cdpEvaluate(entry, expression, 5000);
      let parsed = null;
      try { parsed = JSON.parse(out || 'null'); } catch { /* 解析失败按 null */ }
      results.push({ title: entry.title, binding: entry.bindingReady, ...(parsed || { state: 'no-response' }) });
    }
    if (results.length > 0) break; // 找到活动端口即停止尝试其它端口。
  }
  return results;
}

/** 保活循环：仅主控进程每 5 秒检查配置变更与保活注入，杜绝多实例乒乓闪烁。 */
async function keepAliveTick() {
  try {
    if (!acquireCdpLeaderLease()) return;
    const curSig = getConfigMtimeSig();
    if (lastConfigMtimeSig && curSig !== lastConfigMtimeSig) {
      await reloadConfigAndInject();
      return;
    }
    const results = await injectAll();
    for (const result of results) {
      if (result.pending) {
        log('收到卡片手动刷新兜底请求（binding/HTTP 均未响应），强制轮询一次');
        pollOnce({ force: true, bypassCache: true }).then(() => injectAll()).catch(() => {});
      } else if (result.state === 'error') {
        log('注入脚本页面内异常：' + (result.error || '未知'));
      }
    }
  } catch {
    // Antigravity 未运行时静默。
  }
}

/** --once 验证：模拟点击刷新按钮，断言卡片「更新时间」发生变化（验证 CDP binding 主链路）。 */
async function verifyClickRefresh(maxWaitMs = 30000) {
  const out = {
    attempted: false,
    clicked: false,
    before: null,
    after: null,
    changed: false,
    viaBinding: false,
    lastPath: null,
    durationMs: 0,
    notes: [],
  };
  const started = Date.now();
  const entry = [...cdpSessions.values()].find((e) => !e.closed && e.bindingReady);
  if (!entry) {
    out.notes.push('没有可用的 CDP 常驻会话（Antigravity 未运行或调试端口不可达），跳过点击验证');
    return out;
  }
  out.attempted = true;
  const infoExpr = '(function () { try { return window.__pbCardInfo ? JSON.stringify(window.__pbCardInfo()) : null; } catch (e) { return null; } })()';
  const readInfo = async () => {
    const raw = await cdpEvaluate(entry, infoExpr, 3000);
    if (!raw) return null;
    try { return JSON.parse(raw); } catch { return null; }
  };
  for (let attempt = 1; attempt <= 3 && !out.changed; attempt++) {
    const before = await readInfo();
    if (!before || before.generatedAt === undefined) {
      out.notes.push('第 ' + attempt + ' 次尝试：卡片信息不可读（__pbCardInfo 缺失，可能被旧版进程重渲染）');
      await new Promise((resolve) => setTimeout(resolve, 2000));
      continue;
    }
    out.viaBinding = before.binding === true;
    if (attempt === 1) out.before = before;
    const clickExpr = '(function () { try { var b = document.getElementById("peripheral-battery-card-host").shadowRoot.getElementById("pbRefreshBtn"); if (!b) return "no-btn"; b.click(); return "clicked"; } catch (e) { return "err:" + e; } })()';
    const clickOut = await cdpEvaluate(entry, clickExpr, 3000);
    if (clickOut !== 'clicked') {
      out.notes.push('第 ' + attempt + ' 次尝试：模拟点击失败（' + (clickOut || 'no-response') + '）');
      await new Promise((resolve) => setTimeout(resolve, 2000));
      continue;
    }
    out.clicked = true;
    let takeoverNoted = false;
    const deadline = Date.now() + maxWaitMs;
    while (Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 400));
      const cur = await readInfo();
      if (!cur) continue;
      const generatedChanged = Boolean(
        cur.generatedAt && before.generatedAt && cur.generatedAt !== before.generatedAt,
      );
      // 新版渲染的「更新时间」带秒级（HH:MM:SS），可与旧版（HH:MM）区分归属。
      const footChanged = Boolean(
        cur.footText && /\d{2}:\d{2}:\d{2}/.test(cur.footText) && cur.footText !== before.footText,
      );
      if (!generatedChanged && !footChanged && !takeoverNoted && cur.footText && before.footText
        && cur.footText !== before.footText && !/\d{2}:\d{2}:\d{2}/.test(cur.footText)) {
        takeoverNoted = true;
        out.notes.push('检测到旧版常驻进程抢先重渲染卡片（HH:MM 无秒级），继续等待新版推送');
      }
      if (generatedChanged || footChanged) {
        out.after = cur;
        out.changed = true;
        break;
      }
    }
    if (!out.changed) {
      out.after = await readInfo();
      if (out.after && out.after.pending) {
        out.notes.push('点击后卡片进入 pending 兜底（binding/HTTP 均未及时响应）');
      }
    }
    out.lastPath = (out.after && out.after.lastPath) || null;
    if (attempt < 3 && !out.changed) {
      await new Promise((resolve) => setTimeout(resolve, 5000));
    }
  }
  out.durationMs = Date.now() - started;
  return out;
}

/** 探测是否仍有旧版常驻进程在跑（/health 带 plugin 字段但无 version 即旧版）。 */
async function detectOldResident() {
  for (let port = 39171; port <= 39186; port++) {
    if (port === httpPort) continue;
    try {
      const res = await fetch('http://127.0.0.1:' + port + '/health', { signal: AbortSignal.timeout(700) });
      if (!res.ok) continue;
      const data = await res.json();
      if (data && data.plugin === 'peripheral-battery' && !data.version) return port;
    } catch {
      // 端口不可达，试下一个。
    }
  }
  return 0;
}

// ----------------------------------------------------------------------------
// 十、MCP stdio 服务（极简 JSON-RPC，供 agent 调用）
// ----------------------------------------------------------------------------

function snapshotSummaryText(snap) {
  const lines = [];
  lines.push('外设电量快照（' + (snap.generatedAtText || '尚未刷新') + '）：');
  if (snap.degraded) lines.push('⚠ ' + (snap.degradedReason || '数据源降级'));
  const devices = snap.devices || [];
  if (devices.length === 0) {
    lines.push('未发现在线外设。');
  }
  for (const d of devices) {
    const value = d.status === 'online'
      ? (d.percent == null ? '电量未知' : d.percent + '%' + (d.charging ? '（充电中）' : ''))
      : d.status === 'asleep' ? '休眠' + (d.percent != null ? ' · 上次 ' + d.percent + '%' : '')
        : d.status === 'unplugged' ? '离线' + (d.percent != null ? ' · 上次 ' + d.percent + '%' : '')
          : d.status === 'missing' ? '未接入' : '读取失败';
    lines.push('- ' + d.displayName + '：' + value + (d.transport ? '（' + d.transport + '）' : '') + (d.low ? ' ⚠ 低电量' : ''));
  }
  if (snap.errors && snap.errors.length) lines.push('数据源备注：' + snap.errors.join('；'));
  return lines.join('\n');
}

function startMcpServer() {
  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
  const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\n');

  rl.on('line', async (line) => {
    if (!line.trim()) return;
    let req;
    try { req = JSON.parse(line); } catch { return; }
    const { id, method, params } = req;

    if (method === 'initialize') {
      send({
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: '2024-11-05',
          capabilities: { tools: {} },
          serverInfo: { name: 'peripheral-battery', version: PLUGIN_VERSION },
        },
      });
    } else if (method === 'tools/list') {
      send({
        jsonrpc: '2.0',
        id,
        result: {
          tools: [
            {
              name: 'battery_refresh',
              description: '强制刷新本机蓝牙/2.4G 外设电量（罗技 G502、迈从 K99 V2 等），刷新 Antigravity 左侧栏「外设电量」卡片，并返回电量摘要。',
              inputSchema: { type: 'object', properties: {} },
            },
            {
              name: 'battery_snapshot',
              description: '返回「外设电量」插件当前缓存的设备电量快照（不强制刷新硬件）。',
              inputSchema: { type: 'object', properties: {} },
            },
          ],
        },
      });
    } else if (method === 'tools/call' && params && params.name === 'battery_refresh') {
      const snap = await pollOnce({ force: true, bypassCache: true }).catch((error) => ({ ok: false, error: msg(error) }));
      await injectAll();
      send({
        jsonrpc: '2.0',
        id,
        result: { content: [{ type: 'text', text: snapshotSummaryText(snap) }] },
      });
    } else if (method === 'tools/call' && params && params.name === 'battery_snapshot') {
      send({
        jsonrpc: '2.0',
        id,
        result: { content: [{ type: 'text', text: snapshotSummaryText(pollState.snapshot) }] },
      });
    } else if (id !== undefined) {
      send({ jsonrpc: '2.0', id, result: {} });
    }
  });
}

// ----------------------------------------------------------------------------
// 十一、入口：--once 单次验证 / 常驻模式（定时刷新 + CDP 保活 + MCP）
// ----------------------------------------------------------------------------

const ONCE_MODE = process.argv.includes('--once');

async function main() {
  log('插件目录：' + PLUGIN_DIR);
  log('数据包目录：' + (PACKAGE_DIR || '未找到（电量将降级为 devices.json 注册表）'));
  loadAdapters();

  if (ONCE_MODE) {
    // 单次验证模式：启动 HTTP 刷新通道 → 强制读一轮真实电量 → 注入卡片（含 CDP binding）
    // → 模拟点击刷新按钮 → 断言卡片「更新时间」变化 → 打印报告退出。
    startHttpServer();
    const snap = await pollOnce({ force: true });
    const injected = await injectAll();
    await new Promise((resolve) => setTimeout(resolve, 500)); // 留时间给端口绑定/binding 注册。
    const verify = await verifyClickRefresh();
    const oldResidentPort = await detectOldResident();
    if (oldResidentPort) {
      verify.notes.push(
        '检测到旧版常驻进程仍在 127.0.0.1:' + oldResidentPort + ' 运行，其 5 秒保活会用旧代码重渲染卡片、与本验证互相覆盖；'
        + '请先停止旧进程（deploy-and-verify.cmd 已含该步骤）后重新验证',
      );
    }
    const report = {
      ok: true,
      plugin: 'peripheral-battery',
      mode: 'once',
      dataSources: {
        packageDir: PACKAGE_DIR,
        daemonOk: pollState.daemonOk,
        daemonVersion: pollState.daemonVersion,
        adaptersLoaded: adapterRuntime.adapters.length,
        adapterIds: adapterRuntime.adapters.map((a) => a.id),
        adapterErrors: adapterRuntime.errors,
      },
      snapshot: {
        generatedAtText: snap.generatedAtText,
        degraded: snap.degraded,
        degradedReason: snap.degradedReason,
        onlineCount: snap.onlineCount,
        totalCount: snap.totalCount,
        devices: snap.devices.map((d) => ({
          name: d.displayName,
          status: d.status,
          percent: d.percent,
          charging: d.charging,
          transport: d.transport,
          source: d.source,
          low: d.low,
        })),
        errors: snap.errors,
      },
      cdp: { injectedPages: injected.length, results: injected },
      verify: {
        ...verify,
        httpPort,
        bindingName: PB_BINDING_NAME,
        note: '更新时间带秒级（HH:MM:SS）；verify.changed=true 即模拟点击刷新链路验证通过',
      },
    };
    console.log(JSON.stringify(report, null, 2));
    disposeCdpSessions();
    daemon && daemon.dispose();
    bleDaemon && bleDaemon.dispose();
    // stdout 为管道时写入是异步的：留 100ms 冲刷，避免 process.exit 截断 JSON 报告。
    setTimeout(() => process.exit(0), 100);
    return;
  }

  // 常驻模式：HTTP 刷新通道 + 定时轮询 + daemon 插拔事件 + CDP 保活 + MCP stdio。
  startHttpServer();

  // daemon 报告设备到达/移除 → 仅对 arrived 事件做冷却防抖刷新，避免 2.4G 键盘重连时形成「事件→刷新→再重连」死循环。
  let eventTimer = null;
  if (daemon) {
    daemon.onEvent = (event) => {
      const evName = String((event && event.event) || '');
      log('daemon 事件：' + evName);
      if (/remove|detach|disconnect/i.test(evName)) return;
      if (Date.now() - (pollState.lastPolledAt || 0) < EVENT_COOLDOWN_MS) return;
      clearTimeout(eventTimer);
      eventTimer = setTimeout(() => {
        if (Date.now() - (pollState.lastPolledAt || 0) < EVENT_COOLDOWN_MS) return;
        pollOnce({ force: false }).catch(() => {});
      }, 5000);
    };
  }

  // 父进程 MCP 管道关闭时主动释放 daemon 与主控租约并退出，避免残留孤儿进程长期抢占 HID。
  process.stdin.on('end', () => {
    releasePollLock();
    releaseCdpLeaderLease();
    daemon && daemon.dispose();
    bleDaemon && bleDaemon.dispose();
    process.exit(0);
  });
  process.stdin.on('close', () => {
    releasePollLock();
    releaseCdpLeaderLease();
    daemon && daemon.dispose();
    bleDaemon && bleDaemon.dispose();
    process.exit(0);
  });

  // 首轮等电量读好（最多 12 秒）再开始注入，避免卡片先闪「空」。
  await Promise.race([
    pollOnce({ force: true }).catch(() => {}),
    new Promise((resolve) => setTimeout(resolve, 12000)),
  ]);

  // 定时刷新：按 pb-state.json 的 refreshSeconds 周期后台轮询。
  setInterval(() => pollOnce({}).catch(() => {}), Math.max(30, Number(state.refreshSeconds) || 120) * 1000);

  // CDP 保活：每 5 秒确保卡片挂载在位置 ①，并拾取手动刷新兜底标志。
  const keepAlive = () => { keepAliveTick().catch(() => {}); };
  keepAlive();
  setInterval(keepAlive, 5000);

  startMcpServer();
  log('常驻模式已启动（刷新间隔 ' + state.refreshSeconds + 's，MCP 工具：battery_refresh / battery_snapshot，binding：' + PB_BINDING_NAME + '）');
}

main().catch((error) => {
  log('启动失败：' + msg(error));
  if (ONCE_MODE) {
    console.log(JSON.stringify({ ok: false, error: msg(error) }));
    process.exit(1);
  }
});
