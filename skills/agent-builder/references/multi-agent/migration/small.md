# Multi 到 Chatflow：小图迁移

适用于可以直接理解的 Multi 配置。按[迁移原则](principles.md)保留业务行为。若 `displayPrompt` 含大量 HTML、工具状态和动作承担主要流程、或提示词与动作之间的冲突需要分批梳理，转到[大图迁移](large.md)。

准备好宿主可写的持久目录 `$task`，将 `$cli` 设为本插件的 plugin-cli.mjs 绝对路径。用当前租户的 `agent get` 将完整源配置保存为 `$task/source.json`。

## 1. 理解源流程，梳理 SOP

从 [Multi 配置](../graph-spec.md)还原入口、可达的职责、工具/分类结果、客户回复和等待、人工接管及终端。小图可以直接分析；已有 `topology`、`flow_understanding.seed.json` 或 `migration_contracts` 时复用。用虚线表示由模型选择的交接，用实线表示命中条件后的确定跳转。

按“触发条件 → 客服动作 → 客户看到什么或何时回复 → 下游”说明 SOP。若发现不可达节点、多个入口、缺失的动作目标或会改变执行结果的配置冲突，说明影响和可选处理方式。按迁移原则处理可自行决定的事项，将剩余阻塞集中提出。

## 2. 写迁移计划

已有 `migration_plan.json` 时继续填写。首次建计划可复用 `inspect` 输出的 `artifacts.migration_plan_template`：从 `migration_plan.template.json` 复制一份到同目录的 `migration_plan.json`，保留预填的源 ID 和记录。需要生成模板时，对已保存的源配置运行：

```bash
node "$cli" template options --context "$context" > "$task/template-options.json" && \
node "$cli" agent-builder migration inspect \
  --input "$task/source.json" \
  --template-options-file "$task/template-options.json" \
  --out-dir "$task"
```

| 计划部分 | 填写内容 |
|---|---|
| `flow_skeleton` | 从入口写出主线、受保护分支、等待点和汇合点。 |
| `sop_mapping` | 记录业务步骤、候选节点和条件关系；完成选型后回填各块的 `selected_nodes`。 |
| `merge_groups` | 合并时记录目标、来源和等价依据；没有合并时保留空数组。 |
| `node_decision` | 对每个源智能体填写候选类别、选定类别、理由和证据。 |
| `coverage` | 按源 ID 核对工具、动作、资源和提示词等记录，将 `pending` 更新为有依据的决定和去向。 |

直接整理的小图也按以上结构填写，并保留适用的人工接管和终端分组。覆盖项按[覆盖与业务疑问](principles.md#覆盖与业务疑问)处理。可复用 `mapping_rules.json` 中用户已确认且适用于本分支的决定。

## 3. 生成目标映射

在图中展示每个业务步骤、候选节点类别和连接条件。下面展示完成选型后的 `sop_mapping` 部分：

```json
{
  "sop_mapping": {
    "blocks": [
      {
        "id": "collect_order",
        "responsibility": "Collect the order information",
        "candidate_nodes": ["QUESTION"],
        "selected_nodes": ["QUESTION"]
      },
      {
        "id": "lookup_order",
        "responsibility": "Look up the order and route by result",
        "candidate_nodes": ["TOOL", "IF_ELSE"],
        "selected_nodes": ["TOOL", "IF_ELSE"]
      }
    ],
    "relations": [
      {"from": "collect_order", "to": "lookup_order", "condition": "order information complete"}
    ]
  }
}
```

将 inspect 回执中的 `artifacts.dir` 设为 `$dir`。填写本次目标草稿范围与业务差异后，生成供用户审阅的 Mermaid：

```bash
node "$cli" agent-builder migration emit-mapping-mermaid \
  --plan-file "$dir/migration_plan.json" \
  --out-file "$dir/sop_mapping.mmd"
```

按[阶段与职责边界](principles.md#阶段与职责边界)展示本版方案、记录确认，再实现目标节点。续跑时复用已确认的同版方案。
