# 意图和渠道策略诊断

按 targets 参数逐项诊断。每项包含 dimension（intent 或 channel）和 target（快照中的 ID 或渠道名称）。执行 `insights targets --dir "{reportDir}"` 和同一 CLI 的 routes 子命令，使用 reportDir 下的快照和其中的生效策略。判断和行动口径见 [健康度诊断口径](health-diagnosis.md)。`targets` 只列入选对象。局部追问未命中时，在快照的对应维度按原 ID 或渠道名核对。找到指标就结合生效路由分析；维度已采集但查无该对象时，说明本周期未查到记录；所需维度未采集时，在 missing 中列出，由主 Agent 补采。

同一目标只出现在 items 或 missing 中。能核实指标时返回一条 items，包含配置依据、原因、建议及证据引用。当前策略目录可用、有消息且目标回复率不高于 40% 时提供 priority 和 kind，否则两者填 null。
