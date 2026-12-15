import { z } from "zod";

const id = z.string().min(1);
const category = z.enum([
  "TRANSFER_TO_HUMAN_BY_CHATFLOW",
  "RISK_CONTROL",
  "LACK_OF_KNOWLEDGE",
  "CUSTOM_INSPECTION",
  "SYSTEM_INSPECTION",
]);
const refs = z.array(z.string()).min(1);
const handoff = z.strictObject({
  category,
  reasonKey: z.string(),
  displayReason: z.string().nullable().default(null),
  graphAnalysis: id.max(800),
  analysis: id.max(800),
  suggestion: id.max(800),
  count: z.number().int().nonnegative().nullable().default(null),
  share: z.number().min(0).max(100).nullable().default(null),
  nodeId: z.string().nullable().default(null),
  parentNode: z.string().nullable().default(null),
  parentNodeId: z.string().nullable().default(null),
  sampleChatIds: z.array(z.string()).max(10).default([]),
});
export const diagnosisSchema = z.strictObject({
  findings: z.array(
    z.strictObject({
      id: id.max(64),
      section: z.enum(["NO_REPLY", "LOW_REPLY_INTENT", "LOW_REPLY_AGENT"]),
      reason: id.max(2000),
      intentId: z.string().nullable().default(null),
      channel: z.string().nullable().default(null),
      agentId: z.string().nullable().default(null),
      suggestion: id.max(1200).nullable().default(null),
      evidenceIds: refs,
      handoffAnalysis: z.array(handoff).default([]),
    }),
  ),
  improvements: z.array(
    z.strictObject({
      priority: z.enum(["P0", "P1"]),
      findingIds: z.array(z.string()).min(1).max(10),
      kind: z.enum([
        "CONFIGURE_STRATEGY",
        "BUILD_AGENT",
        "TEMPLATE_REPLY",
        "ADD_KNOWLEDGE",
        "COMPLETE_AFTERSALES",
        "SECOND_ROUND_TROUBLESHOOTING",
        "HANDLE_HANDOFF_REASON",
      ]),
      opportunityId: z.string().nullable(),
      action: id.max(1200),
      evidenceIds: refs,
    }),
  ),
  limitations: z.array(z.string()).max(15),
});
export type Diagnosis = z.infer<typeof diagnosisSchema>;
export function diagnosisFormat() {
  return z.toJSONSchema(diagnosisSchema);
}
