# relay-retry-proxy（中转站重试代理）

解决：TRAE 等客户端接中转站时，上游渠道被打满返回 `HTTP 429`（`模型服务商请求频率超限 (4028)` / `Channel rate limit reached for model`），任务中断、需要手动发"继续"。

本工具在本地起一个零依赖代理：请求先到 `127.0.0.1:8787`，遇到 429 / 5xx 自动按退避策略重试，成功后把流式响应原样透传给客户端；带一个极简 Web 面板查看配置、重试次数和日志。

## 原理

```
TRAE ──> http://127.0.0.1:8787/v1/chat/completions ──> 中转站
              │ 429 / 5xx / 网络错误且尚未输出
              └─> 等待（指数退避 + 抖动，遵守 Retry-After）后重试，最多 N 次
```

- 只对 429、5xx（可关）和连接错误重试；
- 只在响应开始转发前重试，流式输出开始后不再重放，避免重复内容；
- 重试耗尽或超出重试总预算后，把最后一次上游错误原样返回；
- 请求体会缓存在内存中以支持重放（上下文很长时内存占用相应增大）。

## 快速开始

要求 Node.js 14+，无任何 npm 依赖。

```bash
cd relay-retry-proxy
cp config.example.json config.json
node server.js
```

打开 http://127.0.0.1:8787/ ，在面板里填「上游基础地址」（如 `https://你的中转站域名` 或 `https://你的中转站域名/v1`），保存即可。

## TRAE 配置

设置 > 模型 > 添加模型 > 自定义模型：

| 项 | 填写 |
|---|---|
| API 格式 | OpenAI Chat Completions 格式 |
| 自定义请求地址 | 开启"完整 URL"：`http://127.0.0.1:8787/v1/chat/completions`；或关闭后填基础地址 `http://127.0.0.1:8787` |
| 模型 ID | 中转站里的模型 ID |
| API 密钥 | 中转站里的 key |

注意：Auto Mode 不会调用自定义模型，需要在对话框里手动选中这个自定义模型。

## 子模型面板（cheap-llm-mcp）

如果把 `cheap-llm-mcp` 放在同级目录（`../cheap-llm-mcp/config.json`），面板里会自动出现「子模型（cheap-llm-mcp）」区块：可改默认子模型、别名（别名=模型ID）、上游地址、密钥，并可在线测试 `ask_model`。保存后对 cheap-llm-mcp 立即生效（它每次调用都会重读 `config.json`）。

## 配置项

| 项 | 默认 | 说明 |
|---|---|---|
| port | 8787 | 监听端口（仅绑定 127.0.0.1），修改后需重启 |
| upstream | - | 中转站基础地址，如 `https://xxx.com` 或 `https://xxx.com/v1` |
| maxRetries | 8 | 最大重试次数（不含首次请求） |
| baseDelayMs | 1000 | 初始退避，之后每次翻倍 |
| maxDelayMs | 15000 | 单次等待上限 |
| retryBudgetMs | 120000 | 从首次请求起的总重试预算，超出后不再重试 |
| requestTimeoutMs | 300000 | 单次上游请求的空闲超时 |
| retry5xx | true | 是否重试 5xx |
| cheapConfigPath | 空 | 子模型配置文件路径；留空默认用 `../cheap-llm-mcp/config.json` |

配置保存在同目录的 `config.json`（首次保存时生成）。

## 边界

- 重试只能"等空位"，不能降低中转站拥堵；高峰期仍可能失败，建议保留备用中转站或官方 API。
- 输出中途断流无法靠代理重放（会重复内容），仍需手动发"继续"。
- 本工具不保存、不记录 API 密钥（只透传请求头）。

## License

MIT
