# MULTI_AGENT Workflow

## 不支持新建

用户要求新建 MULTI_AGENT 时，直接说明：

```text
MULTI_AGENT 是 legacy 形态，不支持新建，因为路由和工具动作分散在旧 graph/prompt/meta tools 中，不好维护。新建多节点流程请改用 CHAT_FLOW。
```

然后切到 `../chatflow/overview.md`。

## 查看 / 解释已有 MULTI_AGENT

1. 如果用户只给 agent_id，先取完整对象：

```bash
node "<PLUGIN_ROOT>/plugin-cli.mjs" agent get --id <agent_id> --pretty
```

2. 选用当前任务的持久目录 `$task`，将完整对象保存到：

```text
"$task/source.json"
```

3. 按 `graph-spec.md` 读取旧图字段。如果 graph 很大或 `displayPrompt` 含大量 HTML，必须先跑 analyzer：

```bash
node "<PLUGIN_ROOT>/plugin-cli.mjs" agent-builder migration inspect \
  --input "$task/source.json" \
  --out-dir "$task" \
  --pretty
```

4. 解释结果必须区分：

- old agents / tools / explicit agentEdges / action edges 数量。
- 入口 agent。
- 真实外部工具和 actionStatus。
- template / transfer / finish / KB 结构能力。
- prompt 中疑似旧工具指令和前端占位符。
- 风险项：dangling ref、KB 空目录、模板缺失、prompt/action 冲突。

纯查看/解释任务的结果必须直接展示在对话里。可以保留 `overview.mmd`、`index.ai.json` 等 state 文件作为审计
证据，但不要让用户下载文件才能看到流程。迁移任务的交互门按 small / large 文档执行；large 模式不得把
每个 batch 的局部图或计划逐轮展示给用户。

## 更新已有 MULTI_AGENT

只有用户明确要求更新已有 MULTI_AGENT 时才进入 `update.md`。更新前必须先解释当前结构，并让用户确认 Mermaid、agent 清单、工具清单和 action 清单。

## 迁移到 CHAT_FLOW

先读[迁移原则](migration/principles.md)。源图可在一个上下文内审阅时按[小图迁移](migration/small.md)，需要分批或分片时按[大图迁移](migration/large.md)。
