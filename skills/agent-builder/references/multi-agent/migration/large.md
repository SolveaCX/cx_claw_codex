# Multi 到 Chatflow 的大图迁移

源提示词、动作和工具结果需要分批审阅时，主 agent 负责全局 SOP、派单、合并、用户决定和草稿写入。每个 worker 负责一个批次的迁移决定，或一个已确认的实施分片。只剩一批或只需核查一个配置时，主 agent 可直接完成。

命令中的 `$cli` 是本次安装目录的 `plugin-cli.mjs` 绝对路径。`$task` 是为本次迁移选定的可写持久目录。在派单前将变量和文档引用展开成实际路径。查询租户数据时沿用当前 `--context`。

## 取得源配置并分批

```bash
mkdir -p "$task" &&
node "$cli" agent get --context "$context" --id "$agentId" > "$task/source.json" &&
node "$cli" template options --context "$context" > "$task/template-options.json" &&
node "$cli" agent-builder migration inspect --input "$task/source.json" --out-dir "$task" --template-options-file "$task/template-options.json"
```

从回执的 `artifacts.dir` 取得 `$dir`。先读 `overview.mmd` 和 `index.ai.json`，将入口、主线、分流条件、等待点和上下游写入基础计划。续跑复用同一目录；源配置或项目模板状态变化后在新目录重新分析。

```bash
node "$cli" agent-builder migration prepare-batches --index-file "$dir/index.ai.json" --chunks-file "$dir/chunks.json" --progress-file "$dir/progress.json" --out-dir "$dir/batches" --parallelism 5
```

`progress.json` 记录领取和完成状态，`worker_manifest.json` 指定当前批次的输入和产物。每批默认最多 4 个 chunk、12 个动作、20,000 个提示词字符；同一个确定性路由环保持完整。准备命令只生成清单。在宿主支持并行时同轮派出至多 5 个独立 worker，串行宿主按实际容量推进。已有活动批次时复用清单。输入找不到时先核对派单的实际路径；确实缺少 context 时主 agent 用原 batch ID 调 `emit-batch-context` 重建。

### 分析派单模板

```text
目标与本批职责：<源流程、当前批次、上下游和已确认决定>。
输入：<worker.context_file>。预期产物：<worker.plan_file>。
必读：<本插件 migration/principles.md 和 large.md 的绝对路径>。
仅处理本批。通读每个源节点的完整提示词和工具配置，按源节点提交迁移决定；返回批次 ID、实际文件路径、仍阻塞的问题。出错返回步骤、路径和原始错误。
```

worker 先执行 `node "$cli" agent-builder migration node-plan --context-file "$input"` 查 pending，再附 `--source-id "$id"` 取得该源节点必须覆盖的 refs、可选目标类型及当前节点的工具绑定。每个决定文件如下：

```json
{
  "source_id":"a",
  "sop_mapping":{"blocks":[{"id":"ask","responsibility":"询问订单号","selected_nodes":["AGENT"]}],"relations":[{"from":"ask","to_source_id":"b","condition":"客户提供了订单号"}]},
  "decisions":[{"refs":["agents/a"],"decision":"preserved","mapped_to":["ask"],"reason":"客户需在此提供订单号"}],
  "open_questions":[]
}
```

示例只列一个 ref；实际须覆盖回执中每项一次。跨源交接用 `to_source_id`，目标拆成多步时在目标源节点的 agents 决定里写 `entry_block_id`。提示词决定填写 `reviewed_full_prompt`、`control_semantics`、`discovered_blocks`；用 `protected_ref_id` 引用脚本已识别的动作。其余动作写唯一原文或准确字符区间、目标类型和步骤 ID。只有真正影响执行的缺口记为 `blocking: true`。

```bash
node "$cli" agent-builder migration node-plan --context-file "$input" --source-id "$id" --decision-file "$decision"
```

逐节点决定会保存。中断后从 pending 继续，齐全时脚本写出整批 plan。主 agent 核实每个产物后执行：

```bash
node "$cli" agent-builder migration merge-batch-plans --base-plan-file "$dir/migration_plan.template.json" --manifest-file "$dir/batches/worker_manifest.json" --progress-file "$dir/progress.json" --out-file "$dir/migration_plan.json" --open-questions-file "$dir/open_questions.json" --mermaid-file "$dir/sop_mapping.mmd"
```

还有 pending 就继续领取下一批。批次齐全后集中处理阻塞问题，填写 `review_scope`，按[迁移原则](principles.md)展示全局图并记录这版方案的确认。批次切换、技术返修和重试沿用同版确认。

## 实现分片与总装

主 agent 按确认后的职责写 `groups.json`，例如 `{"orders":["ask","lookup"],"refund":["offer_refund"]}`。值为 SOP 步骤 ID，每步由一个分片负责。

```bash
node "$cli" agent-builder migration prepare-fragments --plan-file "$dir/migration_plan.json" --index-file "$dir/index.full.json" --groups-file "$task/groups.json" --out-dir "$task/chatflow"
```

资源映射、确认的替代模板等放入任务目录，可重复传 `--shared-input <绝对路径>`。每片直接复制回执中对应的 worker 对象：

```text
实现职责与上下游：<本片职责、入口、交接条件及已确认业务决定>。
本片清单：<worker 对象>。读 required_docs，按 block_ids 从 input_files 取证；unmatched_types 按已确认职责到 node_docs_dir 核对节点合同。
复制分类器配置，更新提示词中的工具或分支调用。将本片节点和片内边写入 fragment_file。返回实际路径、跨片连线端点和命中条件，以及未核实的调用。
```

按清单核实各片产物。主 agent 将全图 entry 和跨片 edges 写入清单的 integration_file。以下命令依次核对方案确认、合并 source、审计映射、核对提示词动作、编译并校验 graph：

```bash
node "$cli" agent-builder migration build-fragments --context "$context" --manifest-file "$task/chatflow/fragment_manifest.json"
```

失败时按回执的 stage 和原始错误修复并复用清单重试；只有本次成功回执的 graph_file 用于草稿写入。`--offline` 仅预检。按[Chatflow 工作流](../../chatflow/workflow.md)执行 preview，核对已确认的写入范围，再 commit 并用 `inspect --source draft` 回读。
