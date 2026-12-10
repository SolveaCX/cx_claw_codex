# Multi 到 Chatflow 的迁移原则

迁移从现有 Multi 智能体配置开始：根据提示词、工具绑定和动作分支还原执行流程，再映射为 Chatflow 节点和连线。验收时核对相同输入和工具结果下的回复、等待、路由和终止条件；用户确认的行为变更单独记录。

## 核心概念

| 概念 | 定义 | 对应字段或产物 |
|---|---|---|
| 源 Multi / 目标 Chatflow | 源配置描述当前执行行为，目标配置用节点和连线实现确认后的流程。 | 源配置的 `agents[]`、工具和动作；目标 Chatflow source |
| 源配置依据 | 支持某个迁移判断的具体配置或提示词原文。工具结果分支可追溯到状态和对应动作。 | `prompt`、`actionStatuses`、`toolAfterExecuteActions` |
| SOP / 流程步骤 | SOP 描述流程的执行顺序和条件。每一步明确输入、动作、等待点和下游。 | `flow_skeleton`、`sop_mapping.blocks`、`sop_mapping.relations` |
| 节点类别 | 承载步骤的 Chatflow 节点类型，例如多轮交互用 `AGENT`，外部调用用 `TOOL`。 | 建议类别 `candidate_nodes`、确认类别 `selected_nodes` |
| 迁移计划 | 记录步骤映射、依赖和迁移决定，作为生成目标配置的依据。 | `migration_plan.json` |
| 覆盖记录 | 按源配置项 ID 记录处理决定、理由和目标步骤，用于检查遗漏。 | `coverage`、`mapped_to` |
| 提示词中的动作 | 由提示词规定的模板回复、工具调用、固定话术或等待等行为，按原文顺序记录。 | `prompt_reviews[].discovered_blocks` |
| 待确认项 / 变更项 | 待确认项记录源配置无法唯一确定且影响执行的选择；变更项记录相对源行为的变化。 | `open_questions`、`changed_items` |

## 阶段与职责边界

1. **还原与选型。** 仅有源 ID 时用 `node "$cli" agent get --context "$context" --id <agent_id> --pretty` 读取[源配置](../graph-spec.md)。结合工具动作梳理 SOP，填写各步骤的 `selected_nodes`。可直接理解的流程走[小图迁移](small.md)，需要分批时走[大图迁移](large.md)。主 agent 汇总各批次的条件、等待、交接和行为差异。新建任务在分析期间查重。
2. **展示方案。** 实现 source 前，主 agent 在对话中展示从左到右的全局 Mermaid。大图可按阶段折叠，仍要让用户看清决定退款、履约等业务结果的分支、客户等待和转人工出口；详细图可附在同一条消息中。把目标项目、草稿名称、写入范围和拟采用的行为变更写入计划的 `review_scope`，与流程图一起展示。剩余业务选择给出推荐走向及影响，集中请用户确认一次。仅要求分析时交付至此。
3. **记录确认。** 展示前运行 `emit-mapping-mermaid`，保留回执的 `mapping_version`。收到用户针对这版方案的确认后，将 `{"mapping_version":"<展示时的版本>","user_turn":"<确认消息的轮次或消息 ID>","user_reply":"<用户原话>"}` 保存到计划同目录的 `mapping_review.json`。仅同意命名、修复局部缺口或在看到全局图前要求继续，不构成方案确认。用户明确选择已展示的备选方案时，按原话落实选择，记录原图版本（`presented_version`）和落实该选项后的版本（`mapping_version`），直接续跑。涉及未展示的业务走向或写入范围时，再展示变更请用户确认。
4. **实现与续跑。** 实现前用下表的确认检查核对版本及记录。已有同版确认可直接续跑；旧任务可从当前对话中找回已展示的方案和相应确认。批次切换、技术修复和保存重试沿用已确认的业务方案。小图按[目标构建](../../chatflow/workflow.md)实现；分片实施按[大图派单与总装](large.md#实现分片与总装)生成清单、合并和校验，再保存并回读草稿，交付草稿 ID、流程图和待复核项。覆盖已有流程、发布和切换路由按用户授权范围执行。

索引中的 `risk_items` 标出不可达职责和缺少端点的连线。在对应覆盖记录写入已确认的 `resolved` 和 `resolution` 后再校验全局方案。

迁移检查使用 `node "$cli" agent-builder migration`。`$cli` 为本次插件安装目录中的 plugin-cli.mjs，`$task` 为本次迁移的持久目录。下列路径占位符替换为本次实际文件。需要完整索引而尚未生成时，对源配置运行 [inspect](../graph-spec.md)。

| 时机 | 子命令与判定 |
|---|---|
| 展示前和开始搭建前 | `validate-migration-plan --plan-file <plan> --index-file <index.full.json>` 检查覆盖、选型和证据；开始搭建前追加 `--require-confirmed-mapping` 核对已展示的方案版本与用户回复。 |
| source 写完、编译前 | `audit-migration-source --plan-file <plan> --index-file <index.full.json> --source-file <source> --out-file <source_audit.json>`。损坏结构、重复 key、展示名带批次编码或源 ID、边或显式映射引用不存在的节点会阻断。节点类别、AGENT 选择理由、next step、关系可达性或仅凭流程块 ID 推断的去向属于 warning，展示并结合业务核对。 |
| 同一阶段 | `validate-prompt-block-rendering --plan-file <plan> --index-file <index.full.json> --source-file <source>` 检查实际模板、工具、固定话术和等待点。 |
| 跨轮或跨执行者交接，或 source 可能被人工编辑 | 可用 `emit-handoff --plan-file <plan> --index-file <index.full.json> --source-file <source> --out-file <snapshot>` 记录快照；接手方用 `verify-handoff --handoff-file <snapshot> --plan-file <plan> --index-file <index.full.json> --source-file <source>` 核实。若返回 `STALE_MIGRATION_PLAN`，检查变化并更新相关校验和快照。同一执行者连续完成 source 和编译时可直接继续。 |

## 还原客服流程

从入口开始记录 `flow_skeleton`：每个阶段接收什么信息、客户是否需要再说一句、调用什么资源、依据哪个结果走哪条分支、向下游交付哪些数据，以及在哪里汇合或结束。工具和动作以结构化配置为依据，结合完整提示词解释业务意图。

| 源配置 | 应保留的行为 |
|---|---|
| `agentEdges[]` | 当前智能体可以根据对话选择交接。可保留为模型可选路由，或吸收进同一职责；改成确定性连接需要独立的动作证据或用户确认。 |
| 工具状态、分类结果与 `SWITCH_AGENT` | 命中指定结果后执行配置的动作。逐项保留状态、分类闭集和 `matchStatus == null` 的兜底出口。实现 INTENT 时按下方方式复制分类配置，逐类核对去向。 |
| 模板、人工接管和结束动作 | 保留模板 ID、话术、已有转人工原因和同组动作顺序。工具状态触发转人工且没有固定原因时，用触发状态描述接管条件，无需为缺少原因提问。区分回复后继续、回复后等待、回复后转人工、直接结束。接管时的话术按下节核对。 |
| 知识能力 | 核对启用状态、目录和标签，优先使用嵌套的 `meta.knowledgeAiReplyConfig` 配置。源知识标签和目标隔离关键词须核实对应关系，不能直接复用标签 ID。已禁用的知识配置只记审计；启用或状态未知且目录为空时，请用户提供可用目录或确认移除。 |

### 复制分类配置

从 `index.full.json` 或本批 context 的 `coverage_required.classifiers` 按 `contract_id` 取对应记录，直接组装 INTENT 的 source，避免模型重新生成分类和示例。

```python
node["classifier_contract_id"] = classifier["contract_id"]
node["intents"] = classifier["categories"]
```

仅补齐空描述。每条边用类别 `id` 作 `on`，根据源 `matchStatus` 核对去向，另接 Chatflow 的 `OTHER` 兜底。将目标节点 key 写回 `coverage.classifiers[].rendered_to`。审计会阻断分类增删和名称、描述、示例差异。经用户同意的改写，在对应记录中写 `decision=rewritten`、`resolved=true` 和具体 `resolution`，交付时列出差异。遇到 `review_classifier_route`，沿出边核对中间步骤和最终去向。

### 转人工迁移规范

- 主 agent 将当前项目的 `template options` 结果传给 `inspect`。按提示词引用或状态动作的 `handoff_reply` 选用一个转人工节点，保留触发条件和接管理由。同组标记为 `included_in_handoff` 的话术只发一次，不增加等待。独立追问和等待仍按原步骤保留。
- `TEMPLATE` 使用核实可用的 `template_id`。只有自定义原文时，复用等价模板或在授权范围内创建项目模板，保留原文、语言和变量。将 `template get` 回读的 ID、状态及正文记入对应动作或提示词块的 `handoff_template`，节点绑定实际 ID。
- `NO_REPLY` 仅转人工。`VERIFY_TEMPLATE` 先补查目录，再重新分析；已有进度时另用输出目录。按原 ID 核对，禁止取绝对值或借用上一轮模板。有 `fallbacks` 时核对各语言及变量为空时的预期回复，无法等价还原的差异提交确认。

## 设计 SOP 步骤与节点

用 `sop_mapping.blocks[]` 写每步的唯一 ID、业务职责和候选节点，用 `relations[]` 连接已声明的步骤并写清触发条件。节点数不以源智能体数量为上限或下限；例如一个智能体同时查订单、按结果分流和转人工时，目标图节点数可以多于源智能体数量。

每个流程块写 source 时按以下规则命名。内部 `key`、分支 `id` 和覆盖记录用于连线与追溯。

| 画布字段 | 迁移规范 | 示例 |
|---|---|---|
| 节点 `title` | 写该步骤的具体职责；内部 key 含批次号或源 ID 时显式填写标题。 | `Product_Troubleshooting` |
| AGENT `next_steps[].title` | 按命中条件取唯一的小写英文下划线名称。多个条件可通往同一节点，各自保留有辨识度的名称。提示词内的分支工具名同步更新。 | `knowledge_unavailable` |
| AGENT `next_steps[].prompt` | 写模型可判断的客户表述、对话状态或工具结果。描述应能区分同级分支。 | “检索当前产品的知识后，未找到能回答客户问题的内容。” |
| 转人工 `explain` | 保留源中明确的接管理由；需要拟写时，用一句简短的肯定陈述说明接管事由。模板可用性、用户确认和迁移取舍记入计划。 | “客户咨询产品召回。” |

下游需要 AGENT 已收集的参数时，在相应分支声明 `params`，再用 `{"agent":"collect_order","param":"order_no"}` 直接引用。遇到引用错误先核对节点 key、参数名和连线路径，避免让模型从对话重新提取已有数据。

迁移流程图默认从左到右（`flowchart LR`），对话中的简图和脚本导出的文件使用同一方向。简图按业务阶段分组，框内写具体动作，例如“追问订单号并等待回复”，箭头标明“已提供订单号”“两次追问后仍缺失”等分支条件。避免用“交互”“安全判断”等泛称代替动作。详细映射图按计划标明候选或已选的 Chatflow 节点类型及合并来源。

- **按决策选节点。** 结合用户要求和[节点选择指南](../../chatflow/node-selection.md)确定节点类型。 需要根据对话追问、自主选择工具或解释结果时，可保留多轮 `AGENT`，在 `selection_reason` 写明依据。明确的工具调用、工具状态、条件判断、意图分类、模板、人工接管和终止可分别由专用节点承接。内部总结或抽取可用 `LLM`。选型时核实下游能读到的上下文，以及客户何时需要回复。
- **有证据才合并。** 在 `merge_groups` 说明输入、客户轮次、工具和参数、分支集合、下游语义都一致。不同地区或产品的规则、重试、模板、升级原因、知识范围，以及客户要求单独可见的步骤分别保留。纯跳转可记为 `edge_only`。
- **单独核对终端。** `handoff_groups` 按业务职责和升级原因区分人工接管；`terminal_action_groups` 区分前置话术、是否等待以及结束方式。例如两个相同的无回复结束可以复用，退款前置回复与物流前置回复须分别保留。
- **保留决定的适用范围。** 在 `node_decision` 和 `changed_items` 记录拆分、合并或改写的理由。若每个智能体都保留为一个 AGENT，逐个记录其独立职责和依据。涉及客服承诺、拒答边界、工具结果解释或调用时机的变化应向用户确认。一个分支确认的决定只适用于有相同依据的分支。

## 审阅提示词中的可执行行为

逐份阅读非空提示词的完整原文，结合工具、动作和上下游判断含义。`coverage_required.prompt_reviews` 保存原文、稳定 ID、和 SHA-256。先从展示占位符提取 `tool_references` 并与实际绑定核对，再清理 HTML、重复指令和编辑器标记。仅展示的引用记审计；明确可执行却缺少绑定的调用记为待确认问题。

实现 AGENT 时，逐处把可执行的跳转和工具指令改写为当前节点实际绑定的工具或 next step，并核实出边。动作对照表只放在计划里，避免在原提示词末尾追加别名说明。保留客户确认条件、操作顺序、固定话术和等待轮次。分片交付前检查正文和分支描述里的调用。主 agent 合并后复核 `review_legacy_prompt_call` 指向的原句，区分执行指令与客户原话。

例如，单独出现 `{{lookup_order}}` 只说明编辑器展示了工具名；“客户提供订单号后查询订单”结合已绑定的查询工具，才支持记录一次有条件的调用。模型应结合上下文识别固定话术、动作和等待点，不能用短语或正则匹配代替全文审阅。

审阅结果在 `coverage.prompt_reviews[]` 回写相同的 `source_prompt_sha256`、`reviewed_full_prompt=true`、决定、理由和映射去向。工具状态、流程内跳转和结束写入 `control_semantics`；以下动作按源顺序写入 `discovered_blocks`：

| 动作 | 要保留的证据与承载方式 |
|---|---|
| 发模板或调工具 | 记录整数 `template_id` 或已绑定的 `tool_id` 和名称。需要留在多轮 AGENT 的调用使用派生的 `AGENT_LIBRARY_BLOCK`，独立步骤可选 `REPLY_TEMPLATE` 或 `TOOL_NODE`。模板插件由目标项目按类型解析。 |
| 转人工 | 保留触发条件。源提示词明确给出原因时，逐字写入 `transfer_reason` 和 `TRANSFER_NODE` 的 `explain`。运行时生成原因时省略 `transfer_reason`，目标 `explain` 可概括触发条件。转人工调用中的 `template_id` 仅引用接管前的回复模板。由 AGENT 判断时，通过 handoff 的 `next_steps` 连接转人工节点。 |
| 知识回复 | 用 `KNOWLEDGE_AI_REPLY`。AGENT 内显式调用选 `AGENT_LIBRARY_BLOCK`，仅开启知识能力选 `AGENT_KNOWLEDGE`，独立检索回复选 `RAG_REPLY`。将 `kb_dirs` 与目标项目的 `directory list` 核对。引用失效时列出具体目录，确认替换或移除后更新计划和 source。AGENT 开启 `enable_kb`，builder 自动挂载 `KB_Reply`（-3）。 |
| 固定话术 | 计划中为 `FIXED_WORDING` 保留完整 `content`，用 `mapped_to` 指向业务步骤，指定 `target_type=NODE_PROMPT_FIELD`。实现 source 时依据实际承载节点填写非空字段路径数组 `render_path`（如 `["prompt"]`），在渲染校验时逐字核对。 |
| 等客户回复 | `WAIT_FOR_USER` 按承载节点选 `AGENT_WAIT`、`REPLY_WAIT` 或 `QUESTION_WAIT`，记录等待位置及回复后的去向；AGENT 内承载时写明确的 `rendered_instruction`。例如“先发模板，再等订单号”，两项都要覆盖。 |

每个块记录 `block_id`、`kind`、`sequence`、精确原文 `source_span` / `source_quote`、`decision`、`target_type`、`mapped_to` 和 `reason`。每个 `protected_refs` 须有相同位置、类型及具体绑定的块，或有已确认的删减记录。固定话术和等待点还要结合全文识别。按目标节点文档选择承载方式；脚本对照 source 中的 LibraryBlock、工具或节点字段核验。

## 覆盖与业务疑问

计划的 `coverage` 逐项解释源行为在目标流程的去向。智能体、工具绑定、动作、显式边、资源及适用合同使用各自的稳定 ID（`old_id`、`old_tool_key`、`action_id`、`edge_id`、`resource_id`、`contract_id`）。同一个工具可被多个智能体绑定，保留各自的绑定记录。

- 每项记录 `decision`、`reason`、源证据和 `mapped_to`。保留、合并、拆分、改写分别用 `preserved`、`merged`、`split`、`rewritten`。只有流转职责时，说明由哪段路由承载。
- 将依据或已采用的可逆默认值写入相应 coverage 的决定和理由。分批提交时，需随草稿复核的偏好可记为 `blocking=false`，合并后保留在计划中。仍需搭建者决定且会改变执行结果的缺口进入 `open_questions`，例如不可达的服务分支、缺失模板或不明确的转人工触发条件。给出 2–3 个可执行选项、推荐项和影响。用户决定写回适用分支，设置 `resolved=true`、非空 `resolution` 和最终映射。明确确认删减后才用 `dropped`，此时可留空 `mapped_to`；已有计划的 `dropped_with_reason` 同义。
- `mapped_to` 指向业务步骤。实际 source 节点 key 不同时补 `rendered_to`；多步骤对应多节点时在各 `sop_mapping.blocks[]` 的 `source_nodes` 中填写目标 source 的节点 key。源 Multi ID 保留在覆盖记录中。

例如，两条路径都直接结束且没有前置回复，可以复用一个结束节点。两条路径即使最终都转人工，若一条先发退款模板、另一条直接接管，也须分别保留前置动作和接管原因。确实复用流程步骤时，在 `merge_groups` 记录 `target`、`merged_from` 和具体 `evidence`；共同的目标名称本身不足以证明等价。

## 交付与回放记录

报告给出与实际交付版本一致的全局 Mermaid、各类覆盖数量、拆分或合并原因、经确认的删减和仍有影响的缺口。区分计划完成、草稿保存、校验、回读、回放和发布的实际状态。明细保存在计划中，发现缺口或用户需要时在对话中展开。

对每个含提示词可执行块的源智能体，保留模板 ID、转人工原因、工具 ID、固定话术和等待点到实际节点、插件绑定及回读结果的对应记录；无对应项记为 `none`。准备替换生产流程时，至少留一条合成冒烟用例，有历史会话时再回放一条真实对话。比较客户看到的回复、等待轮次、工具及分支、人工接管和结束状态；无法回放时说明缺少哪项条件。

回读明细每个动作一行：`源智能体/动作 ID | 预期模板、工具、话术或等待条件 | 目标节点及字段 | 环境回读值 | 核对结果`。单独报告 source 校验、环境回读、会话回放和发布状态；只完成计划或本地校验时，后续项标为“未执行”。
