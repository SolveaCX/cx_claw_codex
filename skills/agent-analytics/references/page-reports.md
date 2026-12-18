# 页面报表与下钻

## 策略使用情况

`node "<PLUGIN_ROOT>/plugin-cli.mjs" analytics strategy-top --start-date YYYY-MM-DD --end-date YYYY-MM-DD --context <contextId>` 对应智能报表首页，默认 `topN=4`。按会话首次命中策略统计，不是执行次数。用 `rows[].strategyName`、`totalTicketCount` 和 `rate`（已经是百分数，直接加 %）；“共 N 个”取 `totalCount`，不可用四行合计重算占比。分母是同筛选范围内所有首次策略分组的工单量之和，包含未命中分组。排行不传策略 ID。

“查看详情”改用 `analytics strategies`，相同起止日期（含首尾，最多 31 天），两者都固定 `MESSAGE_CREATED_AT`。保留 `--bot-id`、`--channel`；单策略下钻加 `--strategy-id`，0 表示未命中，不是全部。按日期和 strategyId 汇总工单及消息计数；周趋势先加总分子、分母再算比率。不用策略配置列表替代。

## 客服满意度、语音、VOC 和 AI 标签

命令入口：`node "<PLUGIN_ROOT>/plugin-cli.mjs" report <action> --context <contextId> --data '<JSON 对象>'`，也可用 `--data-file`；无参数查询省略数据。以下标记「确认」的操作只有用户明确授权该操作及范围后才加 `--confirm-report`。不得把提交成功说成任务完成，超时不要重复提交。

- 项目级查询填当前页面 `projectId`，不能猜项目。客服满意度和语音都传 `beginTimestamp`、`endTimestamp`（页面时区日始、日末毫秒）和 `timeOffset`（浏览器 UTC 偏移小时，0 有效）；时区不明先问，不默认东八区。
- `customer-satisfaction` 查询客服满意度概览；`customer-satisfaction-list` 查专页 `satisfactions`，`page/size` 默认 1/10，`satisfied` 为布尔值（false 差评，省略为全部），合计取 total、satisfiedCount/unsatisfiedCount（兼容 likeCount/dislikeCount）。`customer-satisfaction-export`（确认）传同一筛选，不带分页。不要混用普通满意度或工单问卷。
- `voice-overview` 查 AI 接听量、平均通话时长、平均轮次和首轮延迟、网页与电话通话量；分别读取 `value` 和 `dailyData`。不是客服 Voice 看板。
- `voc-distribution` 传 projectId、startTime、endTime（页面本地 `YYYY-MM-DD HH:mm:ss`）；按层保留 l1TagId 至 l4TagId，使用返回的 chatIds 下钻 Inbox，不用旧标签分布代替。`voc-reports` 传 projectId、page/size（默认 1/10），从 records 取 id，`voc-detail` 只传 id。
- `voc-config` 传 projectId；先读配置再用 `voc-config-save`（确认）传 projectId、useNewTag、generateReport 两个明确布尔开关，和页面编辑一样会设 autoGenerate=false、sampleCount=1000、batchSize=50。`voc-build`（确认）传 projectId 和同分类分布格式的 startTime/endTime。不要触发页面未开放的批量分类或手动生成报告。
- 旧 AI 标签：`tag-monitor` 查每日监控；`tag-monitor-set`（确认）传 projectId、isMonitor 布尔值。`tag-test`（确认）传 projectId、可选 treeId、type=INBOX 和 startDate/endDate（YYYY-MM-DD），或 type=FILE 和已上传文件的 path（不是本机路径）。
