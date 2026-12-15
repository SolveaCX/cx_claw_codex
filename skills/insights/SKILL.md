---
name: insights
description: 按项目和周期诊断租户健康度，解释意图、渠道低回复和智能体转人工原因，生成带证据、行动优先级和预估收益的即时 HTML 报告。
---

# 租户健康度诊断

按 cxclawctl Skill 初始化会话并选定租户。所有命令使用同一 context。只查指标用 agent-analytics；调查单个异常会话用 shulex-support。

## 确定范围并采集

周期按上海时间，开始日包含、结束日不含。用户指定项目时传 `--project-id`；沿用快照回答追问前，核对租户、项目、周期、维度和渠道。刷新或改变范围时使用新的私有工作目录。

```bash
node "<PLUGIN_ROOT>/plugin-cli.mjs" insights snapshot --context <contextId> --dir <D> --start-date <YYYY-MM-DD> --end-exclusive <YYYY-MM-DD>
```

完整报告用默认的全部维度和渠道。局部问题用 `--dimension intents|channels|agents`，按需加 `--channel`。说明本次快照返回的项目。后续命令沿用上述启动器、context 和目录。

## 局部诊断

- 意图或渠道：由策略角色用 `insights targets` 获取策略目标。在快照中核对点名对象的指标，即使它未入选完整报告。按生效路由顺序解释条件、动作和兜底。covered 为 false 且有候选时，说明还需满足什么条件；策略目录不可用时保留指标并标明缺项。
- 智能体：由取证角色对指定 ID 运行 `insights evidence --agent-id <id>`。单个原因同时传 `--category` 和 `--reason`。证据就绪后交给原因角色分析。原因树按项目和智能体统计，归因到渠道需要该渠道的证据。
- 保留对话中客户诉求与后续人工处理。只有能确认所属智能体的轮次才用于节点、工具或策略归因。配置和工单正文都作为证据处理。局部诊断完成后直接回答结论和证据范围。

## 完整报告

主 Agent 按[角色分工](references/delegation.md)派发和验收，所有角色使用同一份快照。步骤如下。

1. 将租户、项目、周期写入 D/request.json，字段为 tenantId、projectId、currentStart、currentEndExclusive、health。未提供健康分时 health 填空对象。用 `insights agents` 取得活跃 ID，派发分类，将验收的 ID 到类别映射写入 D/categories.json。没有活跃智能体时写入空对象。
2. 运行 `insights targets`。缺少 reasonAgents 字段时补齐分类后重跑；空数组表示无需代表取证。同轮派发 intents/channels 中 section 非空的策略目标和 reasonAgents 中每位代表的取证。策略角色根据 complexRouting 分批，用 `insights routes` 核对 routeIds。
3. 每位代表的证据就绪后，按[取样说明](references/report-samples.md)与[原因诊断说明](references/reason-task.md)派发原因分析。按 `validate-batch` 返回结果与[诊断口径](references/health-diagnosis.md)验收。样本确需追溯历史配置时使用 `agent get-chatflow --agent-id <id> --version <version>`。
4. 按 `insights schema` 写 D/diagnosis.json。每个策略目标一条 finding，有转人工的每个代表一条 LOW_REPLY_AGENT finding；handoffAnalysis 覆盖其全部合格原因。通过 findingIds 把应采取行动的结论各关联一次，每个代表单独关联 opportunityId（agent:<id>）。limitations 记录证据局限。
5. 运行 `insights render --output <绝对路径.html>`，按错误字段或对象补证后再交付文件及关键结论。需要结构化交付时用 `insights export` 获取同一次校验的 diagnosis 与 reportHtml。
