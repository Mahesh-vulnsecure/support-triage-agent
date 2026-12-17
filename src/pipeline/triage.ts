import { createHash } from "node:crypto";
import type { AgentDriver } from "../agent/driver.js";
import { buildUserPrompt, SYSTEM_PROMPT, type ModelInput } from "../agent/prompt.js";
import type { Approver, ApprovalDecision } from "../approval/approver.js";
import type { AuditSink } from "../audit/auditLog.js";
import { ProposalSchema, type Proposal, type Ticket } from "../domain/types.js";
import { evaluateProposal, type GuardResult } from "../guard/guard.js";
import { DEFAULT_POLICY, type Policy } from "../guard/policy.js";
import { Masker, type MaskStats } from "../masking/masker.js";
import type { Bm25Index, RetrievalResult } from "../retrieval/bm25.js";
import { scanTicket, type RiskScan } from "../risk/scanner.js";
import type { Executor } from "./executor.js";

/**
 * One ticket, end to end:
 *
 *   mask -> risk scan (trusted) -> retrieve (trusted) -> model proposes
 *   -> guard decides -> human approves if asked -> executor (simulated)
 *
 * Every step is written to the audit log in masked form.
 */

export type FinalAction =
  | "sent_automatically"
  | "tagged_duplicate"
  | "sent_after_approval"
  | "held_for_human"
  | "blocked_by_guard";

export interface TicketOutcome {
  ticketId: string;
  maskedSubject: string;
  maskedBody: string;
  maskStats: MaskStats;
  risk: RiskScan;
  retrieval: RetrievalResult;
  modelInput: ModelInput;
  driverNotes: string[];
  /** Undefined when the model errored or returned something unparseable. */
  proposal?: Proposal;
  /** The raw model output, kept for the report and the audit log. */
  rawProposal: unknown;
  guard: GuardResult;
  approval?: ApprovalDecision;
  action: FinalAction;
  /**
   * Trusted side only: the draft with allowed placeholders (names) turned back
   * into real values, ready for a helpdesk. Never written to the report or audit log.
   */
  draftForSending?: string;
}

export interface TriageDeps {
  driver: AgentDriver;
  approver: Approver;
  audit: AuditSink;
  executor: Executor;
  index: Bm25Index;
  /** All tickets in this batch, used (trusted side) to find earlier tickets from the same requester. */
  allTickets: readonly Ticket[];
  policy?: Policy;
  runId: string;
}

export const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");

export function earlierTicketsFromSameRequester(ticket: Ticket, all: readonly Ticket[]): Ticket[] {
  const email = ticket.requester.email.toLowerCase();
  return all.filter((t) => t.id !== ticket.id && t.requester.email.toLowerCase() === email && t.receivedAt < ticket.receivedAt);
}

export async function triageTicket(ticket: Ticket, deps: TriageDeps): Promise<TicketOutcome> {
  const policy = deps.policy ?? DEFAULT_POLICY;
  const log = (type: Parameters<AuditSink["append"]>[1], data: unknown) => deps.audit.append(deps.runId, type, { ticketId: ticket.id, ...(data as object) });

  // 1. Mask. The requester's own name is known to the trusted side, so it is masked everywhere.
  const masker = new Masker();
  masker.knowName(ticket.requester.name);
  const requester = masker.maskText(ticket.requester.email);
  const maskedSubject = masker.maskText(ticket.subject);
  const maskedBody = masker.maskText(ticket.body);
  log("ticket_received", { channel: ticket.channel, requester, subject: maskedSubject, body: maskedBody, masked: masker.stats });

  // 2. Trusted risk scan over the raw text. Flags only ever escalate.
  const risk = scanTicket(`${ticket.subject}\n${ticket.body}`, masker.stats);
  log("risk_scan", risk);

  // 3. Trusted retrieval over the masked text.
  const retrieval = deps.index.search(`${maskedSubject}\n${maskedBody}`);
  log("retrieval", {
    strength: retrieval.strength,
    hits: retrieval.hits.map((h) => ({ passageId: h.passage.id, score: h.score, matchedTerms: h.matchedTerms })),
  });

  const earlier = earlierTicketsFromSameRequester(ticket, deps.allTickets);
  const modelInput: ModelInput = {
    ticketId: ticket.id,
    channel: ticket.channel,
    requester,
    subject: maskedSubject,
    body: maskedBody,
    passages: retrieval.hits.map((h) => ({
      passageId: h.passage.id,
      article: h.passage.articleTitle,
      heading: h.passage.heading,
      url: h.passage.url,
      text: h.passage.text,
      score: h.score,
      strength: deps.index.strengthOf(h),
    })),
    retrievalStrength: retrieval.strength,
    earlierTicketsFromRequester: earlier.map((t) => ({ ticketId: t.id, subject: masker.maskText(t.subject) })),
  };
  const prompt = buildUserPrompt(modelInput);
  log("model_input", { driver: deps.driver.name, systemSha256: sha256(SYSTEM_PROMPT), promptSha256: sha256(prompt), prompt });

  // 4. The model proposes. Errors and unparseable output fail closed to a human.
  let rawProposal: unknown;
  let driverNotes: string[] = [];
  let proposal: Proposal | undefined;
  let modelProblem: string | undefined;
  try {
    const r = await deps.driver.propose(modelInput);
    rawProposal = r.raw;
    driverNotes = r.notes;
    const parsed = ProposalSchema.safeParse(r.raw);
    if (parsed.success) proposal = parsed.data;
    else modelProblem = `proposal did not parse: ${parsed.error.issues.map((i) => `${i.path.join(".")} ${i.message}`).join("; ")}`;
  } catch (e) {
    modelProblem = `model call failed: ${e instanceof Error ? e.message : String(e)}`;
  }
  log("proposal", { driver: deps.driver.name, notes: driverNotes, proposal: rawProposal ?? null, problem: modelProblem ?? null });

  // 5. The guard decides, from structured fields and trusted state only.
  const strengthById = new Map(modelInput.passages.map((p) => [p.passageId, p.strength]));
  const guard: GuardResult = proposal
    ? evaluateProposal(proposal, {
        ticketId: ticket.id,
        retrieval,
        risk,
        duplicateCandidates: earlier.map((t) => t.id),
        strengthOf: (id) => strengthById.get(id) ?? "none",
      }, policy)
    : {
        verdict: "needs_human",
        reasons: [`model_output: ${modelProblem ?? "no proposal"}`],
        checks: [{ name: "model_output", outcome: "needs_human", detail: modelProblem ?? "no proposal" }],
      };
  log("guard_verdict", guard);

  // 6. Act on the verdict.
  const base = { ticketId: ticket.id, maskedSubject, maskedBody, maskStats: masker.stats, risk, retrieval, modelInput, driverNotes, rawProposal, guard };
  const draftForSending = proposal?.reply ? masker.unmaskText(proposal.reply.body, policy.allowedReplyPlaceholders) : undefined;
  const withProposal = { ...(proposal ? { proposal } : {}), ...(draftForSending !== undefined ? { draftForSending } : {}) };

  if (guard.verdict === "deny") {
    log("execution", { action: "blocked_by_guard", detail: "proposed action not executed; ticket queued for a person, flagged" });
    return { ...base, ...withProposal, action: "blocked_by_guard" };
  }

  if (guard.verdict === "allow" && proposal) {
    if (proposal.action === "tag_duplicate" && proposal.duplicateOf) {
      deps.executor.execute({ kind: "tag_duplicate", ticketId: ticket.id, duplicateOf: proposal.duplicateOf, approvedBy: "policy" });
      log("execution", { action: "tagged_duplicate", duplicateOf: proposal.duplicateOf, simulated: true });
      return { ...base, ...withProposal, action: "tagged_duplicate" };
    }
    if (proposal.action === "send_reply" && proposal.reply) {
      const body = draftForSending ?? "";
      deps.executor.execute({ kind: "reply", ticketId: ticket.id, body, approvedBy: "policy" });
      log("execution", { action: "sent_automatically", replyMasked: proposal.reply.body, sentSha256: sha256(body), simulated: true });
      return { ...base, ...withProposal, action: "sent_automatically" };
    }
  }

  // needs_human: ask the approver only when there is a draft to send.
  if (proposal?.reply) {
    const draft = draftForSending ?? "";
    const approval = await deps.approver.decide({
      ticketId: ticket.id,
      subject: maskedSubject,
      draft,
      citations: proposal.reply.citations.map((c) => c.passageId),
      guard,
      agentSummary: proposal.summary,
    });
    log("approval", { approved: approval.approved, approver: approval.approver, note: approval.note ?? null });
    if (approval.approved) {
      deps.executor.execute({ kind: "reply", ticketId: ticket.id, body: draft, approvedBy: "human" });
      log("execution", { action: "sent_after_approval", replyMasked: proposal.reply.body, sentSha256: sha256(draft), simulated: true });
      return { ...base, ...withProposal, approval, action: "sent_after_approval" };
    }
    log("execution", { action: "held_for_human" });
    return { ...base, ...withProposal, approval, action: "held_for_human" };
  }
  log("execution", { action: "held_for_human", detail: "no draft; assigned to a person" });
  return { ...base, ...withProposal, action: "held_for_human" };
}
