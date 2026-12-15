# 角色分工、派发和验收

主 Agent 固定本轮 reportDir、context、项目和周期，将角色名、输入范围、绝对证据路径和对应说明交给专用子任务。用宿主的子 Agent 工具发起任务，以表中角色为任务名或任务说明的首行。每轮同时派发依赖已就绪且彼此独立的任务；子任务只返回自己的结果，不继续派发。主 Agent 负责合并和写入共享文件。

| 角色 | 输入和边界 | 返回 |
|---|---|---|
| [insights-classification](agent-classification.md) | 全部活跃 agentIds 或指定补派 ID。读取名称和职责描述，按主要服务阶段区分购买前后、运输进度与包裹异常；八类中证据不足归其他。保留每个 ID。 | items 每项含 agentId、category，缺项记入 missing。 |
| [insights-strategy](strategy-task.md) | targets 每项含 dimension（intent 或 channel）和 target。简单路由约十个目标一批，复杂路由单列。按 health-diagnosis.md 解释当前策略。 | items 逐目标填 dimension、target、reason、suggestion、evidenceIds；有适用行动时填 priority、kind，其余填 null。 |
| [insights-evidence](evidence-task.md) | 一个 agentId，可选成对的 category、reasonKey。运行 evidence。范围相同的取证只派一次。 | agentId、manifestPath（命令输出 file）、graphPath（图保存在同一文件，有图填 file）、missing。核对 ID、周期和各原因状态。 |
| [insights-reasons](reason-task.md) | 一个 agentId、已核实的证据文件、1–5 个互不重复的 (category, reasonKey)。按 reason-task.md、report-samples.md 只分析指定项。 | agentId、items、missing；每项保留 category、reasonKey、displayReason（可为 null）、graphAnalysis、analysis、suggestion。 |

任何已核实对象在 items 或 missing 中出现一次。missing 每项为 target、reason；分类的 target 是 ID，策略用 dimension:target，原因用 category:reasonKey。当前发布图已读取且未找到出口属于已完成；缺图、缺样本、权限或调用错误写明具体对象和步骤。

主 Agent 组合原分配参数和返回值，运行 `insights validate-batch --data-file <路径>` 核验。分类文件填 role、agentIds、items、missing；策略填 role、targets、items、missing；取证填 role、agentId、result；原因填 role、agentId、reasons、result。输入范围必须从原派发任务复制。结构和覆盖校验通过后，再检查引用和结论是否受证据支持。大样本留在证据目录，仅回传必要标识、状态和结论。

保留验收通过的结果，对可恢复的缺项向原角色补派一次；每个对象独立计次，其他就绪对象继续。取证补派复用原目录和范围；原因补派仍限一个代表、1–5 个原因。限流按接口提示等待。完整报告缺少必需证据时指出阻塞对象；局部问答交付已核实部分并列出缺项。汇总后渲染校验失败，按字段修正，最多两轮。
