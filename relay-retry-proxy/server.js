#!/usr/bin/env node
'use strict';

// 中转站重试代理：TRAE -> 本代理 -> 中转站
// 仅依赖 Node 内置模块，Node 14+ 可运行。

const http = require('http');
const https = require('https');
const fs = require('fs');
const path = require('path');

const CONFIG_PATH = path.join(__dirname, 'config.json');
const UI_PATH = path.join(__dirname, 'index.html');

const DEFAULT_CONFIG = {
  port: 8787,
  upstream: 'https://your-relay.example.com',
  maxRetries: 8,
  baseDelayMs: 1000,
  maxDelayMs: 15000,
  retryBudgetMs: 120000,
  requestTimeoutMs: 300000,
  retry5xx: true,
  cheapConfigPath: '',
};

function loadConfig() {
  try {
    return { ...DEFAULT_CONFIG, ...JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8')) };
  } catch {
    return { ...DEFAULT_CONFIG };
  }
}

function saveConfig() {
  fs.writeFileSync(CONFIG_PATH, JSON.stringify(config, null, 2));
}

// ---- 子模型（cheap-llm-mcp）配置：直接读写它的 config.json ----
const CHEAP_DEFAULTS = {
  baseUrl: 'http://127.0.0.1:8787/v1',
  apiKey: '',
  defaultModel: 'deepseek-v4.1-flash-1214',
  models: {},
  maxTokens: 8192,
  timeoutMs: 180000,
};

function cheapConfigPath() {
  return config.cheapConfigPath
    ? path.resolve(__dirname, config.cheapConfigPath)
    : path.resolve(__dirname, '..', 'cheap-llm-mcp', 'config.json');
}

function loadCheapConfig() {
  try {
    return { ...CHEAP_DEFAULTS, ...JSON.parse(fs.readFileSync(cheapConfigPath(), 'utf8')) };
  } catch {
    return { ...CHEAP_DEFAULTS };
  }
}

function saveCheapConfig(cfg) {
  fs.writeFileSync(cheapConfigPath(), JSON.stringify(cfg, null, 2) + '\n', 'utf8');
}

function maskKey(k) {
  if (!k) return '';
  if (k.length <= 10) return '****';
  return k.slice(0, 5) + '****' + k.slice(-4);
}

function cheapChat({ baseUrl, apiKey, model, prompt, maxTokens, timeoutMs }) {
  return new Promise((resolve, reject) => {
    let url;
    try {
      url = new URL(String(baseUrl).replace(/\/+$/, '') + '/chat/completions');
    } catch (e) {
      return reject(new Error('子模型上游地址无效'));
    }
    const payload = { model, messages: [{ role: 'user', content: prompt }], stream: false };
    if (Number(maxTokens) > 0) payload.max_tokens = Number(maxTokens);
    const body = Buffer.from(JSON.stringify(payload), 'utf8');
    const lib = url.protocol === 'https:' ? https : http;
    const req = lib.request(
      url,
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'content-length': body.length,
          authorization: 'Bearer ' + apiKey,
        },
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          if (res.statusCode < 200 || res.statusCode >= 300) {
            return reject(new Error('返回 ' + res.statusCode + ': ' + text.slice(0, 300)));
          }
          try {
            const j = JSON.parse(text);
            const msg = j.choices && j.choices[0] && j.choices[0].message;
            const content = msg && typeof msg.content === 'string' ? msg.content : '';
            if (!content && msg && typeof msg.reasoning_content === 'string') return resolve(msg.reasoning_content);
            resolve(content);
          } catch (e) {
            reject(new Error('解析响应失败'));
          }
        });
      }
    );
    req.setTimeout(Number(timeoutMs), () => req.destroy(new Error('请求超时 (' + timeoutMs + 'ms)')));
    req.on('error', reject);
    req.write(body);
    req.end();
  });
}

const config = loadConfig();
const activePort = config.port;

const stats = {
  startedAt: Date.now(),
  totalRequests: 0,
  totalRetries: 0,
  retriedSuccess: 0,
  totalFailed: 0,
};
const logs = [];
const MAX_LOGS = 200;

function addLog(entry) {
  logs.push(entry);
  if (logs.length > MAX_LOGS) logs.shift();
  const note = entry.note ? ' | ' + entry.note : '';
  console.log(`[${new Date(entry.t).toLocaleTimeString()}] ${entry.method} ${entry.path} -> ${entry.status} (attempt ${entry.attempts}, ${entry.ms}ms)${note}`);
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

function clampInt(v, min, max, fallback) {
  const n = Number(v);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.round(n)));
}

// 请求头：去掉逐跳头、host，并去掉 accept-encoding（避免压缩流干扰透传）
const REQ_SKIP = new Set([
  'connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization',
  'te', 'trailer', 'transfer-encoding', 'upgrade', 'host', 'accept-encoding',
]);
// 响应头：只去掉逐跳头
const RES_SKIP = new Set([
  'connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization',
  'te', 'trailer', 'transfer-encoding', 'upgrade',
]);

function upstreamHeaders(reqHeaders) {
  const h = {};
  for (const [k, v] of Object.entries(reqHeaders)) {
    if (REQ_SKIP.has(k.toLowerCase())) continue;
    h[k] = v;
  }
  return h;
}

function responseHeaders(upHeaders) {
  const h = {};
  for (const [k, v] of Object.entries(upHeaders)) {
    if (RES_SKIP.has(k.toLowerCase())) continue;
    h[k] = v;
  }
  return h;
}

function buildTarget(incomingUrl) {
  const base = new URL(config.upstream);
  if (base.protocol !== 'http:' && base.protocol !== 'https:') {
    throw new Error('上游地址必须是 http/https 地址');
  }
  const basePath = base.pathname.replace(/\/+$/, '');
  let p = incomingUrl.startsWith('/') ? incomingUrl : '/' + incomingUrl;
  // 上游地址已带路径前缀（如 /v1 或完整 .../v1/chat/completions）时，避免与请求路径重复拼接
  if (basePath && p === basePath) {
    p = '';
  } else if (basePath && p.startsWith(basePath + '/')) {
    p = p.slice(basePath.length);
  }
  return new URL(base.origin + basePath + p);
}

function attemptUpstream(target, method, headers, body) {
  return new Promise((resolve, reject) => {
    const lib = target.protocol === 'https:' ? https : http;
    const upReq = lib.request(target, { method, headers }, (upRes) => resolve({ upReq, upRes }));
    upReq.setTimeout(config.requestTimeoutMs, () => {
      upReq.destroy(new Error('upstream timeout (' + config.requestTimeoutMs + 'ms)'));
    });
    upReq.on('error', reject);
    if (body.length) upReq.write(body);
    upReq.end();
  });
}

function collectBody(stream, limit = 64 * 1024) {
  return new Promise((resolve) => {
    const chunks = [];
    let size = 0;
    stream.on('data', (c) => {
      if (size < limit) {
        chunks.push(c);
        size += c.length;
      }
    });
    stream.on('end', () => resolve(Buffer.concat(chunks)));
    stream.on('error', () => resolve(Buffer.concat(chunks)));
  });
}

function parseRetryAfter(v) {
  if (!v) return 0;
  const n = Number(v);
  if (Number.isFinite(n)) return Math.max(0, n * 1000);
  const t = Date.parse(v);
  if (!Number.isNaN(t)) return Math.max(0, t - Date.now());
  return 0;
}

function computeDelay(attempt, retryAfterMs) {
  if (retryAfterMs > 0) {
    return Math.min(retryAfterMs, 60000) + Math.floor(Math.random() * 500);
  }
  const base = Math.min(config.maxDelayMs, config.baseDelayMs * Math.pow(2, attempt - 1));
  return Math.round(base * (1 + Math.random() * 0.3));
}

function errHint(buf) {
  try {
    const j = JSON.parse(buf.toString('utf8'));
    const msg = (j.error && j.error.message) || j.message || j.msg;
    if (msg) return String(msg).slice(0, 120);
  } catch {}
  return buf.toString('utf8').replace(/\s+/g, ' ').slice(0, 120);
}

function forwardResponse(upRes, res, status, attempt, method, reqPath, started) {
  const ok = status < 400;
  if (ok) {
    if (attempt > 1) stats.retriedSuccess++;
  } else {
    stats.totalFailed++;
  }
  let note = '';
  if (ok) note = attempt > 1 ? '重试后成功' : '';
  else note = attempt > 1 ? '重试耗尽，返回最后错误' : '原样透传';

  addLog({ t: Date.now(), method, path: reqPath, status, attempts: attempt, ms: Date.now() - started, note });

  res.writeHead(status, responseHeaders(upRes.headers));
  upRes.on('error', () => {
    try { res.destroy(); } catch {}
  });
  res.on('close', () => {
    if (!upRes.complete) upRes.destroy();
  });
  upRes.pipe(res);
}

async function handleProxy(req, res) {
  const started = Date.now();
  const method = req.method;
  const reqPath = req.url;
  stats.totalRequests++;

  let body;
  try {
    body = await readBody(req);
  } catch (e) {
    res.writeHead(400, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: { message: '读取请求体失败: ' + e.message } }));
    return;
  }

  let clientGone = false;
  res.on('close', () => {
    if (!res.writableEnded) clientGone = true;
  });

  let target;
  try {
    target = buildTarget(reqPath);
  } catch (e) {
    stats.totalFailed++;
    res.writeHead(500, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: { message: '上游地址配置无效: ' + e.message } }));
    return;
  }

  const headers = upstreamHeaders(req.headers);
  if (body.length) headers['content-length'] = String(body.length);
  else delete headers['content-length'];

  const deadline = started + config.retryBudgetMs;
  let attempt = 0;

  while (true) {
    if (clientGone) return;
    attempt++;

    let result;
    try {
      result = await attemptUpstream(target, method, headers, body);
    } catch (err) {
      if (attempt <= config.maxRetries) {
        const delay = computeDelay(attempt, 0);
        if (Date.now() + delay < deadline) {
          stats.totalRetries++;
          addLog({ t: Date.now(), method, path: reqPath, status: 0, attempts: attempt, ms: Date.now() - started, note: '网络错误: ' + err.message + ' -> ' + delay + 'ms 后重试' });
          await sleep(delay);
          continue;
        }
      }
      stats.totalFailed++;
      addLog({ t: Date.now(), method, path: reqPath, status: 0, attempts: attempt, ms: Date.now() - started, note: '失败: ' + err.message });
      if (!res.headersSent) {
        res.writeHead(502, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { message: '代理上游请求失败: ' + err.message, type: 'proxy_error' } }));
      } else {
        res.end();
      }
      return;
    }

    const { upRes } = result;
    const status = upRes.statusCode || 0;
    const retryable = status === 429 || (config.retry5xx && status >= 500 && status <= 599);

    // 不可重试，或次数已用完：原样转发
    if (!retryable || attempt > config.maxRetries) {
      forwardResponse(upRes, res, status, attempt, method, reqPath, started);
      return;
    }

    // 可重试：收下错误体（日志 + 兜底原样返回）
    const errBody = await collectBody(upRes);
    const retryAfterMs = parseRetryAfter(upRes.headers['retry-after']);
    const delay = computeDelay(attempt, retryAfterMs);

    if (Date.now() + delay >= deadline) {
      stats.totalFailed++;
      addLog({ t: Date.now(), method, path: reqPath, status, attempts: attempt, ms: Date.now() - started, note: '重试预算耗尽，返回原错误: ' + errHint(errBody) });
      const h = responseHeaders(upRes.headers);
      h['content-length'] = String(errBody.length);
      res.writeHead(status, h);
      res.end(errBody);
      return;
    }

    stats.totalRetries++;
    addLog({ t: Date.now(), method, path: reqPath, status, attempts: attempt, ms: Date.now() - started, note: errHint(errBody) + ' -> ' + delay + 'ms 后重试' });
    await sleep(delay);
  }
}

function handleApi(req, res) {
  const send = (code, obj) => {
    res.writeHead(code, { 'content-type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify(obj));
  };

  if (req.method === 'GET' && req.url === '/api/state') {
    return send(200, {
      config,
      activePort,
      restartRequired: config.port !== activePort,
      stats: { ...stats, uptimeSec: Math.floor((Date.now() - stats.startedAt) / 1000) },
      logs: logs.slice(-100),
    });
  }

  if (req.method === 'POST' && req.url === '/api/config') {
    readBody(req).then((buf) => {
      let patch;
      try {
        patch = JSON.parse(buf.toString('utf8'));
      } catch {
        return send(400, { ok: false, error: 'JSON 解析失败' });
      }
      const next = { ...config };
      if (typeof patch.upstream === 'string') {
        const u = patch.upstream.trim().replace(/\/+$/, '');
        if (!/^https?:\/\//i.test(u)) return send(400, { ok: false, error: '上游地址必须以 http:// 或 https:// 开头' });
        next.upstream = u;
      }
      next.port = clampInt(patch.port, 1, 65535, next.port);
      next.maxRetries = clampInt(patch.maxRetries, 0, 50, next.maxRetries);
      next.baseDelayMs = clampInt(patch.baseDelayMs, 50, 60000, next.baseDelayMs);
      next.maxDelayMs = clampInt(patch.maxDelayMs, 100, 300000, next.maxDelayMs);
      next.retryBudgetMs = clampInt(patch.retryBudgetMs, 1000, 1800000, next.retryBudgetMs);
      next.requestTimeoutMs = clampInt(patch.requestTimeoutMs, 1000, 3600000, next.requestTimeoutMs);
      if (typeof patch.retry5xx === 'boolean') next.retry5xx = patch.retry5xx;
      Object.assign(config, next);
      saveConfig();
      return send(200, { ok: true, config, activePort, restartRequired: config.port !== activePort });
    });
    return;
  }

  if (req.method === 'GET' && req.url === '/api/cheap') {
    const c = loadCheapConfig();
    return send(200, {
      path: cheapConfigPath(),
      config: {
        baseUrl: c.baseUrl,
        defaultModel: c.defaultModel,
        models: c.models || {},
        maxTokens: c.maxTokens,
        timeoutMs: c.timeoutMs,
        hasApiKey: !!c.apiKey,
        apiKeyMasked: maskKey(c.apiKey),
      },
    });
  }

  if (req.method === 'POST' && req.url === '/api/cheap') {
    readBody(req).then((buf) => {
      let patch;
      try {
        patch = JSON.parse(buf.toString('utf8'));
      } catch {
        return send(400, { ok: false, error: 'JSON 解析失败' });
      }
      const cur = loadCheapConfig();
      const next = { ...cur };
      if (typeof patch.baseUrl === 'string') {
        const u = patch.baseUrl.trim().replace(/\/+$/, '');
        if (!/^https?:\/\//i.test(u)) return send(400, { ok: false, error: '子模型上游地址必须以 http:// 或 https:// 开头' });
        next.baseUrl = u;
      }
      if (typeof patch.defaultModel === 'string' && patch.defaultModel.trim()) {
        next.defaultModel = patch.defaultModel.trim();
      }
      if (patch.models && typeof patch.models === 'object' && !Array.isArray(patch.models)) {
        const models = {};
        for (const [k, v] of Object.entries(patch.models)) {
          const kk = String(k).trim();
          const vv = String(v).trim();
          if (kk && vv) models[kk] = vv;
        }
        next.models = models;
      }
      next.maxTokens = clampInt(patch.maxTokens, 0, 200000, next.maxTokens);
      next.timeoutMs = clampInt(patch.timeoutMs, 1000, 3600000, next.timeoutMs);
      if (typeof patch.apiKey === 'string' && patch.apiKey.trim()) next.apiKey = patch.apiKey.trim();
      saveCheapConfig(next);
      return send(200, {
        ok: true,
        config: {
          baseUrl: next.baseUrl,
          defaultModel: next.defaultModel,
          models: next.models || {},
          maxTokens: next.maxTokens,
          timeoutMs: next.timeoutMs,
          hasApiKey: !!next.apiKey,
          apiKeyMasked: maskKey(next.apiKey),
        },
      });
    });
    return;
  }

  if (req.method === 'POST' && req.url === '/api/cheap/test') {
    readBody(req).then(async (buf) => {
      let body;
      try {
        body = JSON.parse(buf.toString('utf8'));
      } catch {
        return send(400, { ok: false, error: 'JSON 解析失败' });
      }
      const prompt = typeof body.prompt === 'string' ? body.prompt.trim() : '';
      if (!prompt) return send(400, { ok: false, error: '请输入测试内容' });
      const c = loadCheapConfig();
      let model = c.defaultModel;
      const m = typeof body.model === 'string' ? body.model.trim() : '';
      if (m) model = (c.models && c.models[m]) || m;
      const started = Date.now();
      try {
        const text = await cheapChat({
          baseUrl: c.baseUrl,
          apiKey: c.apiKey,
          model,
          prompt,
          maxTokens: c.maxTokens,
          timeoutMs: c.timeoutMs,
        });
        return send(200, { ok: true, model, ms: Date.now() - started, text });
      } catch (e) {
        return send(200, { ok: false, model, ms: Date.now() - started, error: e && e.message ? e.message : String(e) });
      }
    });
    return;
  }

  if (req.method === 'POST' && req.url === '/api/reset') {
    stats.startedAt = Date.now();
    stats.totalRequests = 0;
    stats.totalRetries = 0;
    stats.retriedSuccess = 0;
    stats.totalFailed = 0;
    logs.length = 0;
    return send(200, { ok: true });
  }

  send(404, { ok: false, error: 'not found' });
}

const server = http.createServer((req, res) => {
  if (req.url === '/' || req.url === '/index.html') {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(fs.readFileSync(UI_PATH));
    return;
  }
  if (req.url === '/favicon.ico') {
    res.writeHead(204);
    res.end();
    return;
  }
  if (req.url.startsWith('/api/')) {
    handleApi(req, res);
    return;
  }
  handleProxy(req, res).catch((err) => {
    if (!res.headersSent) {
      res.writeHead(500, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { message: String((err && err.message) || err) } }));
    } else {
      try { res.end(); } catch {}
    }
  });
});

server.listen(activePort, '127.0.0.1', () => {
  console.log('[relay-retry-proxy] 已启动');
  console.log('  面板:     http://127.0.0.1:' + activePort + '/');
  console.log('  代理入口: http://127.0.0.1:' + activePort + '/v1/chat/completions');
  console.log('  上游地址: ' + config.upstream);
});
