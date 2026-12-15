# 租户健康度即时诊断

本方案迁移 solvea-kit 主分支 `4105a1bfed48079994f97afc5d1124484e10210e` 的 insights 即时诊断流程。员工可就单个意图、渠道、智能体或转人工原因追问，也可生成全租户 HTML 报告。正式周月报的查询、申请、定时调度与后台消费沿用现有系统。

## 范围与取数

使用当前会话的授权租户。项目按请求指定值、环境变量 `SOLVEA_PROJECT_ID`、租户首个项目的顺序选取，并校验项目归属。周期按上海时间，包含开始日，不含结束日。看板请求传最后一个包含日，可按渠道过滤；工单与消息看板沿用源接口的租户查询范围。项目 ID 用于渠道配置、策略、智能体和原因取证。在多项目租户中解释结果时保留这一范围差异。

完整快照包含工单、消息、意图、渠道、智能体五个维度。局部快照也采集周期工单和消息总量，提供对象占比和收益分母。渠道指标按配置中的渠道单独查询。整个周期先汇总计数，再计算回复率（AI 回复消息数 / 总消息数）和报告解决率（AI 进线解决工单数 / 总工单数）。分母为零显示不可用。健康分来自请求的 health 字段，未提供时报告显示“未提供”。

## 诊断与交付

| 阶段 | 主 Agent 与专用角色 | CLI 确定性处理 |
|---|---|---|
| 固定范围 | 主 Agent 核对租户、项目、周期、渠道和维度；追问可复用匹配的快照。 | snapshot 获取数据并一次性写入独立诊断目录。 |
| 选取对象 | 分类角色将活跃智能体按主要业务职责归入八类，主 Agent 验收全部 ID。 | agents 列出活跃对象；targets 按工单量降序、字符串 ID 升序选每类代表，并列出有转人工的代表。局部策略问题可先查 targets。 |
| 策略分析 | 策略角色核对候选规则的顺序、条件、动作和兜底。 | routes 提供生效的 MESSAGE 路由。targets 标记无适用规则、零回复和低于 10% 的目标；根据可确定的路由排除无需策略诊断的场景。配置无法读取时保留指标和缺项。 |
| 原因取证 | 每位代表由一个取证角色负责。原因分析角色每批只处理一位代表的 1–5 个原因。 | evidence 固定原因树，汇总知识缺失、质检、流程出口，保留至少 10 条的原因。流程原因先取 5 单；均无人工回复时再查第二页。CHAT_FLOW 核对当前发布图。reasons 可读取取证进度。 |
| 验收与报告 | 主 Agent 并行派发已就绪任务，保留已验收结果，对可恢复缺项补派一次，汇总 findings、improvements 和 limitations。 | validate-batch 检查分配范围及回传覆盖；schema 给出诊断格式；render 与 export 共用证据验收、指标回填和 HTML 渲染。 |

每个策略目标和每位需取证的代表各有一条 finding，每个合格原因对应一条 handoffAnalysis。流程采样失败时记录该原因，继续处理其他原因，重试复用完成项。发布图已核实但未找到出口可记录为结论。局部问答可交付已核实部分；完整报告须补齐必需证据。渲染失败后按对象或字段最多修复两轮。

每项行动通过 findingIds 引用应采取行动的结论。单个代表独立关联 opportunityId。以回复率 40% 为目标估算提升百分点，同一行动关联意图与渠道时避免重复计益。行动按 P0、P1、同级预估收益排序。报告展示渠道、Top 20 意图、智能体分组与成员、代表原因和行动明细。

## 本地使用

在本仓库运行 `bun run dev:plugin`，在加载了 cxclaw-dev 的 playground 会话中输入“诊断当前租户上周的健康度并生成 HTML 报告”。按插件提示选择租户。验证 CLI 或重放证据时，可按以下顺序操作，D 为本轮独立目录，C 为已选租户的 contextId。

```sh
cli=playground/.codex/plugins/cxclaw-dev/plugin-cli.mjs
node "$cli" insights snapshot --context "$C" --dir "$D" --start-date 2026-11-30 --end-exclusive 2026-12-07
node "$cli" insights agents --context "$C" --dir "$D"
# 主 Agent 写入 request.json 和已验收的 categories.json
node "$cli" insights targets --context "$C" --dir "$D"
# 对每个 reasonAgents 中的 ID 执行
node "$cli" insights evidence --context "$C" --dir "$D" --agent-id "$AGENT_ID"
# 按 schema 汇总诊断后写入 diagnosis.json
node "$cli" insights render --context "$C" --dir "$D" --output "$D/report.html"
```

request.json 保留 tenantId、projectId、currentStart、currentEndExclusive 和 health。与 snapshot.json 的范围冲突会阻止交付。evidence-ID.json 保存本轮代表清单和发布图；样本与原始记录保存在本轮目录中。export 返回结构化诊断和 HTML，适合程序化验证。旧草稿若使用 actionId 等字段，需按当前 schema 重新汇总。

## 回归验收

运行 `bun test src/commands/insights.test.ts` 可离线验证。测试对照基线 Python 实现生成的脱敏样例，比较目标选择、结构化诊断和七张 HTML 表格的单元格。另一个用例让三个流程原因中的第二项首次取样失败，验证首次状态、重试调用和最终状态。真实租户的权限、数据内容和模型生成的诊断文字需在授权会话中验证。
