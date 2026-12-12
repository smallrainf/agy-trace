# Agy Trace

Antigravity 2.0 原生 **Token 轨迹与工具调用瀑布流分析插件**（MCP App）。

## 核心特性

- **双源只读解析**：融合明文 `brain/<id>/.system_generated/logs/transcript.jsonl`（与 `transcript_full.jsonl` / `steps/<idx>/output.txt`）及只读 SQLite `conversations/<id>.db`，自动降级兜底，兼容 `agy` CLI。
- **守恒 Token 归因**：串行单工具直出真实增量，并行多工具按实际入上下文权重做最大余数法守恒分摊，总和严丝合缝对齐模型账单增量 $\Delta C$。
- **滚动留存拖累**：统计大载荷在下次压缩前的存活轮数，量化累计重复读取拖累。
- **4 类自动异常标红**：单次暴涨（`CONTEXT_BOMB`）、短间隔缓存雪崩（`CACHE_MISS_SPIKE`）、重复读取/重复命令（`DUPLICATE_READ`）、上下文压缩断崖（`COMPACTION_CLIFF`）。
- **子智能体 / Swarm 递归关联**：自动挂载子会话调用树，严格分离「主会话上下文」与「含子智能体总消耗」。
- **隐私脱敏导出**：一键脱敏本机路径、API Key、Bearer Token 与私钥块，支持导出 Markdown 复盘报告或一键发送给当前对话 Agent 进行工作流优化。

## 界面预览

### 调用瀑布流 & 上下文水位趋势

![Agy Trace 调用瀑布流](assets/screenshot-waterfall.png)

## 开发与安装

```bash
npm install
npm test
npm run build
npm run install-plugin
```
