# cheap-llm-mcp（子模型桥接 MCP）

让 TRAE 里的**主模型（窗口里选哪个都行，内置或自定义、随时可切）**通过 MCP 工具 `ask_model`，把子任务交给**另一个模型**执行并返回结果。

它绕开了 TRAE Subagent 的 `model` 字段只能填内置模型的限制：子模型完全由本目录 `config.json` 决定。

## 暴露的工具

| 工具 | 作用 |
|---|---|
| `ask_model(prompt, model?, system?)` | 把一段完整任务交给子模型，返回文本结果。`model` 可填别名（见下）或直接填模型 ID，不填用 `defaultModel` |
| `list_models()` | 列出当前默认子模型、别名和上游地址 |

示例别名：`flash` → `deepseek-v4.1-flash-1214`，`glm` → `glm-5.3`，`kimi` → `kimi-k3.1-pro`。

## 配置（config.json）

| 字段 | 说明 |
|---|---|
| baseUrl | OpenAI 兼容接口地址，默认 `http://127.0.0.1:8787/v1`（走重试代理，自动享受 429 退避重试；也可直接填中转站地址） |
| apiKey | 中转站密钥（也支持环境变量 `CHEAP_LLM_API_KEY` 覆盖） |
| defaultModel | 不指定 model 时用的子模型 |
| models | 别名 → 模型 ID 映射，可自行增删 |
| maxTokens | 子模型最大输出 token |
| timeoutMs | 单次请求超时 |

## 在 TRAE 中注册

编辑 `%APPDATA%\Trae CN\User\mcp.json`，在 `mcpServers` 里加：

```json
"cheap-llm": {
  "command": "node",
  "args": ["C:\\path\\to\\cheap-llm-mcp\\server.js"]
}
```

保存后 TRAE 会自动拉起它（新对话生效）；如未加载可在「设置 > MCP」确认 `cheap-llm` 已启用。

## 怎么用

在对话框里（主模型保持你当前选的模型）直接说：

- "用 ask_model 让 flash 总结一下 `xxx` 文件的内容"
- "把这段日志交给子模型分类，有问题再告诉我"
- "先让 glm 写个初稿，你再审一遍"

主模型看到工具描述后也会自己决定何时调用；子模型看不到主对话上下文，所以主模型需要把任务写完整。

## 说明

- 零依赖，Node 14+ 可运行；stdio 传输（换行分隔 JSON-RPC）。
- 每次调用都会重新读取 `config.json`，改配置即时生效。
- `config.json` 里含密钥，已加入 `.gitignore`；开源时用 `config.example.json`。

## License

MIT
