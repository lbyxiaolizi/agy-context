/**
 * @fileoverview Zero-dependency lightweight SEP-1865 MCP App client SDK.
 * Implements the exact JSON-RPC postMessage protocol used by Antigravity MCP Apps
 * without bundling Zod, JSON Schema validators, or server-side transport code.
 */

export const LATEST_PROTOCOL_VERSION = '2026-01-26';
const DEFAULT_RPC_TIMEOUT_MS = 120000;
const MAX_PROGRESS_WALL_MS = 300000;
const CSS_CUSTOM_PROP_RE = /^--[a-zA-Z0-9_-]+$/;

function isPlainObject(val) {
  return Boolean(val && typeof val === 'object' && !Array.isArray(val));
}

function deepMergeObjects(base, patch) {
  const out = isPlainObject(base) ? { ...base } : {};
  if (!isPlainObject(patch)) return out;
  for (const [key, value] of Object.entries(patch)) {
    if (value === undefined) continue;
    if (isPlainObject(value) && isPlainObject(out[key])) {
      out[key] = deepMergeObjects(out[key], value);
    } else if (isPlainObject(value)) {
      out[key] = deepMergeObjects({}, value);
    } else {
      out[key] = value;
    }
  }
  return out;
}

export function applyDocumentTheme(theme) {
  if (typeof document === 'undefined' || !theme) return;
  const root = document.documentElement;
  root.setAttribute('data-theme', theme);
  root.style.colorScheme = theme;
}

export function applyHostStyleVariables(vars, target) {
  if (!vars || typeof vars !== 'object') return;
  const el = target || (typeof document !== 'undefined' ? document.documentElement : null);
  if (!el || !el.style) return;
  for (const [key, value] of Object.entries(vars)) {
    if (value !== undefined && value !== null && CSS_CUSTOM_PROP_RE.test(key)) {
      el.style.setProperty(key, String(value));
    }
  }
}

export class App {
  constructor(appInfo, appCapabilities = {}, options = { autoResize: true }) {
    this._appInfo = appInfo || { name: 'mcp-app', version: '1.0.0' };
    this._appCapabilities = appCapabilities || {};
    this._options = options || { autoResize: true };
    this._nextId = 1;
    this._pending = new Map();
    this._progressToId = new Map();
    this._hostCapabilities = undefined;
    this._hostInfo = undefined;
    this._hostContext = undefined;
    this._initializedSent = false;
    this._connected = false;
    this._target = null;
    this._source = null;
    this._stopResize = null;

    this.ontoolinput = undefined;
    this.ontoolinputpartial = undefined;
    this.ontoolresult = undefined;
    this.ontoolcancelled = undefined;
    this.onhostcontextchanged = undefined;
    this.onprogress = undefined;
    this.onteardown = undefined;

    this._onMessage = (event) => {
      if (!this._connected) return;
      if (this._source && event?.source !== this._source) return;
      const msg = event?.data;
      if (!msg || typeof msg !== 'object' || msg.jsonrpc !== '2.0') return;

      if (msg.id !== undefined && msg.method === undefined && ('result' in msg || 'error' in msg)) {
        const pending = this._pending.get(msg.id);
        if (!pending) return;
        this._pending.delete(msg.id);
        if (pending.progressToken !== undefined) {
          this._progressToId.delete(pending.progressToken);
        }
        clearTimeout(pending.timer);
        if (msg.error) {
          pending.reject(new Error(msg.error.message || 'MCP App RPC error'));
        } else {
          pending.resolve(msg.result);
        }
        return;
      }

      if (typeof msg.method === 'string' && msg.id !== undefined) {
        this._handleRequest(msg);
        return;
      }

      if (typeof msg.method === 'string') {
        this._handleNotification(msg);
      }
    };
  }

  getHostContext() {
    return this._hostContext;
  }

  getHostCapabilities() {
    return this._hostCapabilities;
  }

  getHostVersion() {
    return this._hostInfo;
  }

  async _handleRequest(msg) {
    try {
      if (msg.method === 'ping') {
        this._post({ jsonrpc: '2.0', id: msg.id, result: {} });
        return;
      }
      if (msg.method === 'ui/resource-teardown') {
        if (typeof this.onteardown === 'function') {
          await this.onteardown(msg.params ?? {});
        }
        this._post({ jsonrpc: '2.0', id: msg.id, result: {} });
        return;
      }
      this._post({
        jsonrpc: '2.0',
        id: msg.id,
        error: { code: -32601, message: `Method not found: ${msg.method}` }
      });
    } catch (err) {
      this._post({
        jsonrpc: '2.0',
        id: msg.id,
        error: { code: -32603, message: err?.message || 'Internal error' }
      });
    }
  }

  _handleNotification(msg) {
    const params = msg.params ?? {};
    switch (msg.method) {
      case 'ui/notifications/tool-input':
        this.ontoolinput?.(params);
        break;
      case 'ui/notifications/tool-input-partial':
        this.ontoolinputpartial?.(params);
        break;
      case 'ui/notifications/tool-result':
        this.ontoolresult?.(params);
        break;
      case 'ui/notifications/tool-cancelled':
        this.ontoolcancelled?.(params);
        break;
      case 'ui/notifications/host-context-changed':
        this._hostContext = deepMergeObjects(this._hostContext, params);
        this.onhostcontextchanged?.(params);
        break;
      case 'notifications/progress': {
        const token = params.progressToken;
        if (token !== undefined) {
          const reqId = this._progressToId.has(token) ? this._progressToId.get(token) : token;
          const entry = this._pending.get(reqId);
          if (entry?.resetTimer) entry.resetTimer();
        }
        this.onprogress?.(params);
        break;
      }
      default:
        break;
    }
  }

  _post(message) {
    if (!this._connected || !this._target || typeof this._target.postMessage !== 'function') return;
    this._target.postMessage(message, '*');
  }

  notification({ method, params }) {
    if (!this._connected) return;
    const payload = params !== undefined ? { jsonrpc: '2.0', method, params } : { jsonrpc: '2.0', method };
    this._post(payload);
  }

  request({ method, params }, { timeoutMs = DEFAULT_RPC_TIMEOUT_MS, maxTotalTimeoutMs = MAX_PROGRESS_WALL_MS } = {}) {
    if (!this._connected) {
      return Promise.reject(new Error('App not connected'));
    }
    const id = this._nextId++;
    const effectiveMaxWall = Math.max(timeoutMs, maxTotalTimeoutMs);
    const createdAt = Date.now();
    let requestParams = params;
    let progressToken;

    if (params && typeof params === 'object' && !Array.isArray(params)) {
      if (params._meta && params._meta.progressToken !== undefined) {
        progressToken = params._meta.progressToken;
      } else if (method === 'tools/call') {
        progressToken = id;
        requestParams = {
          ...params,
          _meta: { ...(params._meta || {}), progressToken }
        };
      }
    }

    return new Promise((resolve, reject) => {
      const expire = () => {
        if (!this._pending.delete(id)) return;
        if (progressToken !== undefined) {
          this._progressToId.delete(progressToken);
        }
        reject(new Error(`Request timed out: ${method}`));
      };

      const startTimer = (delayMs) => setTimeout(expire, Math.max(1, delayMs));

      const entry = {
        resolve,
        reject,
        progressToken,
        timer: startTimer(Math.min(timeoutMs, effectiveMaxWall)),
        resetTimer: () => {
          const elapsed = Date.now() - createdAt;
          const remainingCap = effectiveMaxWall - elapsed;
          if (remainingCap <= 0) return;
          clearTimeout(entry.timer);
          entry.timer = startTimer(Math.min(timeoutMs, remainingCap));
        }
      };

      this._pending.set(id, entry);
      if (progressToken !== undefined) {
        this._progressToId.set(progressToken, id);
      }

      const payload = requestParams !== undefined
        ? { jsonrpc: '2.0', id, method, params: requestParams }
        : { jsonrpc: '2.0', id, method };
      this._post(payload);
    });
  }

  async callServerTool(params, options) {
    if (typeof params === 'string') {
      throw new Error(`callServerTool() expects an object argument, received string "${params}"`);
    }
    return this.request({ method: 'tools/call', params }, options);
  }

  openLink(params, options) {
    return this.request({ method: 'ui/open-link', params }, options);
  }

  setupSizeChangedNotifications() {
    if (typeof ResizeObserver === 'undefined' || typeof document === 'undefined') return () => {};
    let scheduled = false;
    let disposed = false;
    let rafId = null;
    let timeoutId = null;
    let lastWidth = 0;
    let lastHeight = 0;

    const measure = () => {
      scheduled = false;
      rafId = null;
      timeoutId = null;
      if (disposed || !this._connected) return;
      const root = document.documentElement;
      if (!root) return;
      const body = document.body;
      const height = Math.ceil(Math.max(
        root.scrollHeight || 0,
        root.offsetHeight || 0,
        body?.scrollHeight || 0,
        body?.offsetHeight || 0
      ));
      const width = Math.ceil(window.innerWidth || root.clientWidth || 0);
      if (width !== lastWidth || height !== lastHeight) {
        lastWidth = width;
        lastHeight = height;
        this.notification({
          method: 'ui/notifications/size-changed',
          params: { width, height }
        });
      }
    };

    const trigger = () => {
      if (disposed || scheduled) return;
      scheduled = true;
      if (typeof requestAnimationFrame === 'function') {
        rafId = requestAnimationFrame(measure);
      } else {
        timeoutId = setTimeout(measure, 16);
      }
    };

    trigger();
    const observer = new ResizeObserver(trigger);
    observer.observe(document.documentElement);
    if (document.body) observer.observe(document.body);

    return () => {
      disposed = true;
      scheduled = false;
      if (rafId !== null && typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(rafId);
        rafId = null;
      }
      if (timeoutId !== null) {
        clearTimeout(timeoutId);
        timeoutId = null;
      }
      observer.disconnect();
    };
  }

  async connect(target = typeof window !== 'undefined' ? window.parent : null, source = target, { initTimeoutMs = 8000 } = {}) {
    if (this._connected) {
      throw new Error('App is already connected. Call close() before connecting again.');
    }
    this._target = target;
    this._source = source;
    this._initializedSent = false;
    this._connected = true;
    if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
      window.addEventListener('message', this._onMessage);
    }

    try {
      const initResult = await this.request({
        method: 'ui/initialize',
        params: {
          appCapabilities: this._appCapabilities,
          appInfo: this._appInfo,
          protocolVersion: LATEST_PROTOCOL_VERSION
        }
      }, { timeoutMs: initTimeoutMs });
      if (!initResult || typeof initResult !== 'object') {
        throw new Error('Invalid ui/initialize result');
      }
      this._hostCapabilities = initResult.hostCapabilities;
      this._hostInfo = initResult.hostInfo;
      this._hostContext = initResult.hostContext;
      this.notification({ method: 'ui/notifications/initialized' });
      this._initializedSent = true;
      if (this._options?.autoResize !== false) {
        this._stopResize = this.setupSizeChangedNotifications();
      }
      return initResult;
    } catch (err) {
      this.close();
      throw err;
    }
  }

  close() {
    this._connected = false;
    this._initializedSent = false;
    if (this._stopResize) {
      try { this._stopResize(); } catch {}
      this._stopResize = null;
    }
    if (typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
      window.removeEventListener('message', this._onMessage);
    }
    const err = new Error('Connection closed');
    for (const entry of this._pending.values()) {
      clearTimeout(entry.timer);
      entry.reject(err);
    }
    this._pending.clear();
    this._progressToId.clear();
    this._target = null;
    this._source = null;
  }
}
