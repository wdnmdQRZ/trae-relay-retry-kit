#!/usr/bin/env node
'use strict';

// cheap-llm-mcp：把子任务交给便宜/自定义模型执行的 MCP 工具（stdio，零依赖）
// 主模型用 TRAE 窗口里当前选中的任意模型即可；子模型在本目录 config.json 里配置。

const http = require('http');
const https = require('https');
const fs = require('fs');
const path = require('path');

const CONFIG_PATH = path.join(__dirname, 'config.json');

const DEFAULTS = {
  baseUrl: 'http://127.0.0.1:8787/v1',
  apiKey: '',
  defaultModel: 'deepseek-v4.1-flash-1214',
  models: {},
  maxTokens: 8192,
  timeoutMs: 180000,
};

function loadConfig() {
  try {
    return { ...DEFAULTS, ...JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8')) };
  } catch {
    return { ...DEFAULTS };
  }
}

// 每次调用时重新读取 config.json，改完配置无需重启
function getConfig() {
  const cfg = loadConfig();
  if (process.env.CHEAP_LLM_API_KEY) cfg.apiKey = process.env.CHEAP_LLM_API_KEY;
  return cfg;
}

function log(...args) {
  console.error('[cheap-llm-mcp]', ...args);
}

function resolveModel(name, cfg) {
  if (!name) return cfg.defaultModel;
  if (cfg.models && cfg.models[name]) return cfg.models[name];
  return name;
}

function chatCompletion({ model, prompt, system }, cfg) {
  return new Promise((resolve, reject) => {
    let url;
    try {
      url = new URL(String(cfg.baseUrl).replace(/\/+$/, '') + '/chat/completions');
    } catch (e) {
      return reject(new Error('config.baseUrl 无效: ' + cfg.baseUrl));
    }

    const messages = [];
    if (system) messages.push({ role: 'system', content: system });
    messages.push({ role: 'user', content: prompt });

    const payload = { model, messages, stream: false };
    if (Number(cfg.maxTokens) > 0) payload.max_tokens = Number(cfg.maxTokens);

    const body = Buffer.from(JSON.stringify(payload), 'utf8');
    const lib = url.protocol === 'https:' ? https : http;

    const req = lib.request(
      url,
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'content-length': body.length,
          authorization: 'Bearer ' + cfg.apiKey,
        },
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          if (res.statusCode < 200 || res.statusCode >= 300) {
            return reject(new Error('上游返回 ' + res.statusCode + ': ' + text.slice(0, 500)));
          }
          try {
            const j = JSON.parse(text);
            const msg = j.choices && j.choices[0] && j.choices[0].message;
            const content = msg && typeof msg.content === 'string' ? msg.content : '';
            if (!content && msg && typeof msg.reasoning_content === 'string') {
              return resolve(msg.reasoning_content);
            }
            resolve(content);
          } catch (e) {
            reject(new Error('解析响应失败: ' + text.slice(0, 300)));
          }
        });
      }
    );

    req.setTimeout(Number(cfg.timeoutMs), () => {
      req.destroy(new Error('请求超时 (' + cfg.timeoutMs + 'ms)'));
    });
    req.on('error', reject);
    req.write(body);
    req.end();
  });
}

const TOOLS = [
  {
    name: 'ask_model',
    description:
      '把一个子任务交给更便宜/更快的子模型执行并返回文本结果。适合：批量总结、分类、简单改写、翻译、检索结果归纳、生成样板代码等不需要主模型亲自处理的活。子模型看不到当前对话上下文，prompt 需要写清楚完整任务。',
    inputSchema: {
      type: 'object',
      properties: {
        prompt: { type: 'string', description: '交给子模型的完整任务描述' },
        model: { type: 'string', description: '子模型别名（见 list_models）或直接填模型 ID；不填则用默认子模型' },
        system: { type: 'string', description: '可选：给子模型的系统提示词' },
      },
      required: ['prompt'],
    },
  },
  {
    name: 'list_models',
    description: '列出可用的子模型别名、默认子模型和当前上游地址。',
    inputSchema: { type: 'object', properties: {} },
  },
];

async function callTool(name, args) {
  const cfg = getConfig();

  if (name === 'list_models') {
    const lines = ['默认子模型: ' + cfg.defaultModel, '上游地址: ' + cfg.baseUrl];
    const aliases = Object.entries(cfg.models || {});
    if (aliases.length) {
      lines.push('别名:');
      for (const [k, v] of aliases) lines.push('  ' + k + ' -> ' + v);
    } else {
      lines.push('别名: （无，config.json 的 models 里可添加）');
    }
    return { content: [{ type: 'text', text: lines.join('\n') }] };
  }

  if (name === 'ask_model') {
    const prompt = args && typeof args.prompt === 'string' ? args.prompt : '';
    if (!prompt.trim()) {
      return { content: [{ type: 'text', text: '缺少参数 prompt' }], isError: true };
    }
    const model = resolveModel(args && typeof args.model === 'string' ? args.model.trim() : '', cfg);
    const system = args && typeof args.system === 'string' ? args.system : '';
    try {
      const out = await chatCompletion({ model, prompt, system }, cfg);
      return { content: [{ type: 'text', text: out || '(子模型返回空内容)' }] };
    } catch (e) {
      return {
        content: [{ type: 'text', text: '调用子模型失败: ' + (e && e.message ? e.message : String(e)) }],
        isError: true,
      };
    }
  }

  return { content: [{ type: 'text', text: '未知工具: ' + name }], isError: true };
}

function send(msg) {
  process.stdout.write(JSON.stringify(msg) + '\n');
}

function reply(id, result) {
  send({ jsonrpc: '2.0', id, result });
}

function replyError(id, code, message) {
  send({ jsonrpc: '2.0', id, error: { code, message } });
}

async function handleMessage(msg) {
  if (!msg || typeof msg !== 'object') return;
  const { id, method, params } = msg;

  // 通知（无 id）不需要回复
  if (id === undefined || id === null) return;

  if (method === 'initialize') {
    const protocolVersion =
      params && typeof params.protocolVersion === 'string' ? params.protocolVersion : '2024-11-05';
    return reply(id, {
      protocolVersion,
      capabilities: { tools: {} },
      serverInfo: { name: 'cheap-llm', version: '1.0.0' },
    });
  }

  if (method === 'ping') return reply(id, {});

  if (method === 'tools/list') return reply(id, { tools: TOOLS });

  if (method === 'tools/call') {
    const name = params && params.name;
    const args = (params && params.arguments) || {};
    const result = await callTool(name, args);
    return reply(id, result);
  }

  if (method === 'resources/list') return reply(id, { resources: [] });
  if (method === 'prompts/list') return reply(id, { prompts: [] });

  replyError(id, -32601, 'Method not found: ' + method);
}

let buffer = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  buffer += chunk;
  let idx;
  while ((idx = buffer.indexOf('\n')) !== -1) {
    const line = buffer.slice(0, idx).trim();
    buffer = buffer.slice(idx + 1);
    if (!line) continue;
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      log('忽略无法解析的行:', line.slice(0, 120));
      continue;
    }
    handleMessage(msg).catch((e) => {
      log('处理消息失败:', e && e.message ? e.message : e);
      if (msg && msg.id !== undefined && msg.id !== null) {
        replyError(msg.id, -32603, String(e && e.message ? e.message : e));
      }
    });
  }
});

process.stdin.on('end', () => {
  const line = buffer.trim();
  if (line) {
    try {
      const msg = JSON.parse(line);
      handleMessage(msg).catch(() => {});
    } catch {}
  }
});

const c0 = getConfig();
log('started; upstream=' + c0.baseUrl + '; defaultModel=' + c0.defaultModel);
