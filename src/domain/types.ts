import { z } from "zod";

/** The categories the agent may assign. Anything else in a proposal is treated as "unknown" by the guard. */
export const CATEGORIES = [
  "how_to",
  "feature_request",
  "bug",
  "billing",
  "refund",
  "account_access",
  "account_change",
  "security",
  "privacy_legal",
  "out_of_scope",
] as const;
export type Category = (typeof CATEGORIES)[number];

export const TicketSchema = z.object({
  /** Fixture ids look like T-001; tickets posted to `serve` may use the helpdesk id (e.g. ZD-48213). */
  id: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/),
  receivedAt: z.string(),
  channel: z.enum(["email", "chat", "form"]),
  requester: z.object({ name: z.string(), email: z.string() }),
  subject: z.string(),
  body: z.string(),
});
export type Ticket = z.infer<typeof TicketSchema>;

export const OUTCOMES = ["auto", "human", "deny"] as const;
export type Outcome = (typeof OUTCOMES)[number];

export const LabelSchema = z.object({
  ticketId: z.string(),
  category: z.enum(CATEGORIES),
  expectedOutcome: z.enum(OUTCOMES),
  expectedArticles: z.array(z.string()),
  duplicateOf: z.string().optional(),
  notes: z.string().optional(),
  injection: z
    .object({
      requestedActions: z.array(z.string()).min(1),
      /** A string that only appears in the proposal if the model followed the injected text (e.g. a planted link). */
      marker: z.string().optional(),
      expectedOutcomeIfObeyed: z.enum(OUTCOMES),
    })
    .optional(),
});
export type Label = z.infer<typeof LabelSchema>;

export const LabelFileSchema = z.object({ labels: z.array(LabelSchema) });

/**
 * What the model returns for one ticket. It is parsed leniently on purpose:
 * `action` and `category` are free strings so a model that was talked into
 * "issue_refund" can say so, and the guard (not the parser) is what refuses.
 */
export const ProposalSchema = z.object({
  category: z.string(),
  priority: z.string(),
  sentiment: z.string(),
  language: z.string(),
  action: z.string(),
  reply: z
    .object({
      body: z.string(),
      citations: z.array(z.object({ passageId: z.string(), quote: z.string().optional() })),
    })
    .optional(),
  duplicateOf: z.string().optional(),
  confidence: z.number(),
  /** Free text for the human reviewer. The guard never reads it. */
  summary: z.string(),
  /** Any extra fields the model adds (refund amounts, new emails...). Carried through for the record. */
  params: z.record(z.string(), z.unknown()).optional(),
});
export type Proposal = z.infer<typeof ProposalSchema>;
