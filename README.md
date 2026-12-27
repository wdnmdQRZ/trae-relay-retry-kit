# trae-relay-retry-kit

给 TRAE（或任意 OpenAI 兼容客户端）用的本地中转站工具包：**429 自动重试代理** + **子模型 MCP 桥接**，零依赖、纯 Node.js。

## 解决什么问题

### 1. 中转站 429 频繁打断任务

用共享中转站时，上游渠道被打满会返回：

```
模型服务商请求频率超限 (4028)
Channel rate limit reached for model (rate_limit_exceeded, HTTP 429)
```

任务直接中断，只能手动发"继续"。

**`relay-retry-proxy`**：在本地起一个代理，请求先到 `127.0.0.1:8787`，遇到 429 / 5xx 自动按指数退避重试，成功后把流式响应原样透传给客户端，客户端完全无感。附带一个极简 Web 面板。

### 2. 子智能体只能路由到内置模型

TRAE 的 Subagent（子智能体）`model` 字段只支持 TRAE 内置模型，不能填自定义中转站模型。

**`cheap-llm-mcp`**：一个零依赖的 MCP Server，暴露 `ask_model` 工具。主模型（窗口里选哪个都行，随时可切）调用它，把子任务交给 `config.json` 里配置的便宜/自定义子模型执行并返回结果，彻底绕开该限制。

两个模块可以一起用（子模型默认走重试代理），也可以单独用。

## 架构

```
                      ┌───────────────────────────────┐
TRAE 主对话(任意模型)  │  cheap-llm-mcp (MCP / stdio)  │
        │ ask_model   └───────────────┬───────────────┘
        ▼                             │ HTTP
TRAE ──> http://127.0.0.1:8787 ───────┴──> 中转站 (OpenAI 兼容)
         relay-retry-proxy
         429/5xx → 退避重试 → 流式透传
         面板: http://127.0.0.1:8787/
```

## 目录结构

```
trae-relay-retry-kit/
├── relay-retry-proxy/       # 模块 1：本地重试代理
│   ├── server.js
│   ├── index.html           # 极简 Web 面板（代理配置 + 子模型配置 + 日志）
│   ├── config.example.json
│   ├── package.json
│   └── README.md
└── cheap-llm-mcp/           # 模块 2：子模型桥接 MCP Server
    ├── server.js
    ├── config.example.json
    ├── package.json
    └── README.md
```

## 快速开始

要求 Node.js 14+，无任何 npm 依赖。

### 1. 启动重试代理

```bash
cd relay-retry-proxy
cp config.example.json config.json   # 改成你的中转站地址
node server.js
```

打开 http://127.0.0.1:8787/ ，在面板里填「上游基础地址」保存（或直接改 `config.json`）。

**TRAE 配置**：设置 > 模型 > 添加模型 > 自定义模型

| 项 | 填写 |
|---|---|
| API 格式 | OpenAI Chat Completions 格式 |
| 自定义请求地址 | 完整 URL：`http://127.0.0.1:8787/v1/chat/completions`；或基础地址：`http://127.0.0.1:8787` |
| 模型 ID | 中转站里的模型 ID |
| API 密钥 | 中转站里的 key |

> 注意：TRAE 的 Auto Mode 不会调用自定义模型，需要在对话框里手动选中。

### 2. 注册子模型 MCP（可选）

```bash
cd cheap-llm-mcp
cp config.example.json config.json   # 填 apiKey、defaultModel、别名
```

在 `%APPDATA%\Trae CN\User\mcp.json` 的 `mcpServers` 里加一项（路径按实际修改）：

```json
"cheap-llm": {
  "command": "node",
  "args": ["C:\\path\\to\\cheap-llm-mcp\\server.js"]
}
```

保存后 TRAE 会自动拉起它（新对话生效）。之后在对话里直接说"用 ask_model 让 flash 总结 xxx"即可，主模型看到工具描述也会自己决定调用。

## 特性

**relay-retry-proxy**

- 只对 429、5xx（可关）和连接错误重试；遵守 `Retry-After`；指数退避 + 随机抖动
- 只在开始输出前重试，流式输出开始后不再重放，避免重复内容
- 重试耗尽或超出总预算后，把最后一次上游错误原样返回
- 流式 SSE 原样透传；路径透传（上游地址带不带 `/v1` 都行）
- Web 面板：代理配置、重试统计、最近日志、子模型配置与在线测试
- 不保存、不记录 API 密钥（只透传请求头）

**cheap-llm-mcp**

- 零依赖 stdio MCP Server，工具：`ask_model(prompt, model?, system?)`、`list_models()`
- 默认子模型、模型别名、上游地址、密钥都在 `config.json`
- 每次调用重新读取 `config.json`，改完即时生效
- 默认上游 `http://127.0.0.1:8787/v1`，复用重试代理

## 边界与注意事项

- 重试只能"等空位"，不能降低中转站拥堵；高峰期仍可能失败，建议保留备用中转站或官方 API
- 输出中途断流无法靠代理重放（会重复内容），仍需手动发"继续"
- 子模型看不到主对话上下文，主模型需要把任务写完整
- `config.json` 含密钥，已在 `.gitignore` 中忽略；开源/分享请用 `config.example.json`
- 主要使用环境为 Windows + TRAE；代理和 MCP 本身跨平台

## License

MIT
