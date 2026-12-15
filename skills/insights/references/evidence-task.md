# 智能体转人工取证

读取本轮快照的 run、项目和周期，执行 `insights evidence --dir <reportDir> --agent-id <agentId>`。指定单一原因时追加 `--category <category> --reason <reasonKey>`。命令按原因统计与门槛取样，适用时一并读取当前发布图。重试沿用同一目录与筛选参数。

从返回的 file 读取清单，核对 run、agentId 和各原因的 sampleStatus。清单为空且采集成功，仍返回 manifestPath。graph 字段保存了已核实的图时，graphPath 填同一清单路径，其他情况填 null。仅在明确要求追溯历史配置时查询历史版本。

返回 agentId、manifestPath、graphPath、missing。路径均使用绝对路径。指定原因未匹配、必需采样或读图失败时，在 missing 中记录具体对象和失败步骤，保留已取得的证据。
