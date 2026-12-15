# 智能体转人工原因诊断

读取 manifestPath，通过 agentId 和快照 run 核对智能体与统计周期。只诊断 reasons 指定的 1 至 5 项原因。每个 (category, reasonKey) 在 items 或 missing 中返回一次，保留清单中的原名称。CLI 从清单回填次数、占比和工单编号。

## 流程节点触发

仅处理 TRANSFER_TO_HUMAN_BY_CHATFLOW 下 TRANSFER_NODE_TRIGGERED 的三级原因。按 report-samples.md 阅读该原因的 samples，在 analysis 中说明样本中观察到的诉求和人工处理。没有人工回复时，只描述可核实的处理经过。

对 CHAT_FLOW 智能体，用原因名称和样本中可用的节点标识核对证据文件中 graph 字段保存的当前发布图：

| 核对结果 | 结构化输出 |
|---|---|
| 找到对应出口 | 返回 items。graphAnalysis 根据图中的入边、前置节点和条件说明触发路径；多个分支共用出口时说明共同条件。displayReason 沿用有业务含义的原名称，名称笼统时按图中条件概括。 |
| 已核对完整发布图，未找到对应出口 | 返回 items，displayReason 填 null。graphAnalysis 写“该原因在统计期内有转人工记录，在当前已发布的 Chatflow 中未找到对应节点。”到此完成节点核对，无需补查历史版本、推断删除或寻找替代出口。 |
| 当前发布图未取得、不可读或不属于该智能体 | 在 missing 中记录原因和具体缺项，供主 Agent 派发补证。 |

若清单中的智能体类型不适用流程图，displayReason 填 null，graphAnalysis 说明适用范围。suggestion 结合已核实的图和样本提出措施；未定位到出口时，建议限于样本支持的业务步骤或待核实的当前承接方式。

## 固定原因

知识缺失和质检使用清单统计，无需流程图或工单取样。displayReason 填 null，graphAnalysis 和 analysis 说明分类及统计依据。

- LACK_OF_KNOWLEDGE 合并为知识缺失，措施为补充知识。
- RISK_CONTROL 将 CUSTOM_INSPECTION 归入自定义质检，其余归入系统质检。按分类和可用配置提出措施。
