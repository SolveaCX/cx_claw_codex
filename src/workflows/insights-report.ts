import { readFileSync } from "node:fs";
import { pct, totals, type prepareReport } from "./insights/prepare-report.js";
import { intentsById, type Metric } from "./insights/metrics.js";
const REPORT_TEMPLATE = readFileSync(
  new URL("./assets/insights-report.html", import.meta.url),
  "utf8",
);
function esc(value: unknown) {
  return String(value ?? "").replace(
    /[&<>"']/g,
    (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!,
  );
}
function table(headers: string[], rows: unknown[][], lowReply?: boolean[]) {
  return (
    '<div class="table-wrap"><table><thead><tr>' +
    headers.map((h) => "<th>" + esc(h) + "</th>").join("") +
    "</tr></thead><tbody>" +
    rows
      .map(
        (row, i) =>
          (lowReply?.[i] ? '<tr class="low-reply">' : "<tr>") +
          row.map((v) => "<td>" + esc(v) + "</td>").join("") +
          "</tr>",
      )
      .join("") +
    "</tbody></table></div>"
  );
}
function actionTable(rows: string[][]) {
  const headers = [
    "优先级",
    "智能体／业务场景",
    "详情",
    "接下来采取的行动",
    "当前→目标回复率",
    "整体回复率提升",
  ];
  let body = "";
  for (let start = 0; start < rows.length;) {
    const first = rows[start];
    let end = start + 1;
    while (end < rows.length && [0, 1, 4, 5].every((i) => rows[end][i] === first[i])) end++;
    for (let index = start; index < end; index++) {
      body +=
        "<tr>" +
        rows[index]
          .map((v, i) =>
            [2, 3].includes(i)
              ? "<td>" + esc(v) + "</td>"
              : index === start
                ? '<td rowspan="' + (end - start) + '">' + esc(v) + "</td>"
                : "",
          )
          .join("") +
        "</tr>";
    }
    start = end;
  }
  return table(headers, []).replace("<tbody></tbody>", () => "<tbody>" + body + "</tbody>");
}
function metrics(entries: Metric[], limit?: number) {
  const sum = totals(entries, "");
  const sorted = [...entries]
    .sort((a, b) => b.tickets - a.tickets)
    .slice(0, limit)
    .filter((m) => m.tickets > 0);
  return table(
    ["名称", "工单量", "工单占比", "消息量", "消息占比", "回复率", "解决率"],
    sorted.map((m) => [
      m.name,
      m.tickets,
      pct(m.tickets, sum.tickets),
      m.messages,
      pct(m.messages, sum.messages),
      pct(m.replies, m.messages),
      pct(m.resolved, m.tickets),
    ]),
    sorted.map((m) => m.messages > 0 && m.replies * 5 < m.messages * 2),
  );
}
export function render(
  { s, diagnosis, groups, chosen, actions, agentOnly }: ReturnType<typeof prepareReport>,
  score: unknown = "未提供",
) {
  const total = s.reports.tickets[0]?.tickets ?? 0,
    m = s.reports.messages[0];
  const named = new Map<string, Metric[]>();
  for (const intent of s.reports.intents) {
    const name = intent.name === "0" ? "无意图" : intent.name;
    const group = named.get(name) ?? [];
    group.push(intent);
    named.set(name, group);
  }
  const sections = (section: string, empty: string) => {
    const rows = diagnosis.findings
      .filter((f) => f.section === section)
      .map((f) => ({ f, m: chosen.get(f.id)! }))
      .sort((a, b) => b.m.tickets - a.m.tickets);
    return rows.length
      ? table(
          [
            "意图/渠道",
            "工单量",
            "工单占比",
            "消息量",
            "回复率",
            section === "NO_REPLY" ? "策略分析" : "分析",
            "建议",
          ],
          rows.map(({ f, m }) => [
            m.name,
            m.tickets,
            pct(m.tickets, total),
            m.messages,
            pct(m.replies, m.messages),
            f.reason,
            f.suggestion,
          ]),
        )
      : "<p>" + empty + "</p>";
  };
  const articles = groups.map(({ category, rep, members, handoffs }) => {
    const labels: Record<string, string> = {
      RISK_CONTROL: "质检转人工",
      LACK_OF_KNOWLEDGE: "知识缺失",
      TRANSFER_TO_HUMAN_BY_CHATFLOW: "流程转人工",
    };
    const reasons = [...handoffs]
      .sort((a, b) => (b.share ?? 0) - (a.share ?? 0))
      .map((r) => [
        labels[r.category],
        r.reasonKey,
        r.displayReason,
        (r.share ?? 0).toFixed(2) + "%",
        r.graphAnalysis,
        r.sampleChatIds.join("、") || "—",
        r.category === "LACK_OF_KNOWLEDGE" ? "补充知识" : r.suggestion,
      ]);
    if (!reasons.length) reasons.push(["", "暂无符合分析条件的转人工原因", "", "", "", "", ""]);
    return (
      "<article><h4>" +
      esc(category) +
      "</h4>" +
      metrics(members) +
      "<h4>代表agent：" +
      esc(rep.name) +
      "</h4><p>工单量：" +
      rep.tickets +
      "；消息量：" +
      rep.messages +
      "；回复率：" +
      pct(rep.replies, rep.messages) +
      "；解决率：" +
      pct(rep.resolved, rep.tickets) +
      "。</p>" +
      table(
        ["转人工原因分类", "原名称", "原因详情", "转人工率", "Chatflow图分析", "工单样本", "建议"],
        reasons,
      ) +
      "</article>"
    );
  });
  const low = intentsById(s.reports.intents).filter(
    (m) => m.replies > 0 && m.replies * 10 < m.messages,
  );
  const emptyLow =
    low.length && low.every((m) => agentOnly.includes(m.id))
      ? "低回复意图均已接入智能体"
      : "本周期没有需要在本节列出的低回复意图或渠道。";
  const sectionsHtml: Record<string, string> = {
    tenant: esc(s.tenantId),
    period: esc(s.start) + " 至 " + esc(s.end) + "（不含）",
    score: esc(score),
    tickets: String(total),
    messages: String(m?.messages ?? 0),
    replies: String(m?.replies ?? 0),
    rate: pct(m?.replies ?? 0, m?.messages ?? 0),
    channels: metrics(s.reports.channels),
    intents: metrics(
      [...named].map(([name, rows]) => totals(rows, name)),
      20,
    ),
    groups: metrics(groups.map((g) => g.metric)),
    zero: sections("NO_REPLY", "本周期没有需要在本节列出的无策略或零回复场景。"),
    low: sections("LOW_REPLY_INTENT", emptyLow),
    articles: articles.join("") || "<p>暂无需要深度分析的智能体。</p>",
    actions: actionTable(actions),
  };
  return REPORT_TEMPLATE.replace(/@@(\w+)@@/g, (_, key: string) => sectionsHtml[key]);
}
