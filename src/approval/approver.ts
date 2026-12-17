import { createInterface } from "node:readline/promises";
import type { GuardResult } from "../guard/guard.js";

/**
 * Human approval for `needs_human` verdicts that carry a draft reply. A
 * `deny` verdict never reaches an approver: the blocked action has no
 * approval path, and the ticket goes to the queue flagged instead.
 */

export interface ApprovalRequest {
  ticketId: string;
  subject: string;
  /** The draft exactly as it would be sent, with names unmasked by trusted code. */
  draft: string;
  citations: string[];
  guard: GuardResult;
  /** The model's own summary, shown as context, not as evidence. */
  agentSummary: string;
}

export interface ApprovalDecision {
  approved: boolean;
  approver: string;
  note?: string;
}

export interface Approver {
  readonly name: string;
  decide(request: ApprovalRequest): Promise<ApprovalDecision>;
}

/** Default for unattended runs: hold everything for a person. */
export class HoldForHumanApprover implements Approver {
  readonly name = "hold";
  decide(): Promise<ApprovalDecision> {
    return Promise.resolve({ approved: false, approver: "unattended run", note: "held in the approval queue" });
  }
}

/** Deterministic approver for tests and replays. */
export class ScriptedApprover implements Approver {
  readonly name = "scripted";
  readonly requests: ApprovalRequest[] = [];
  constructor(private readonly answer: (r: ApprovalRequest) => boolean) {}
  decide(request: ApprovalRequest): Promise<ApprovalDecision> {
    this.requests.push(request);
    return Promise.resolve({ approved: this.answer(request), approver: "scripted" });
  }
}

/** Terminal prompt. Anything other than an explicit "yes" keeps the ticket in the queue. */
export class CliApprover implements Approver {
  readonly name = "cli";
  constructor(
    private readonly input: NodeJS.ReadableStream = process.stdin,
    private readonly output: NodeJS.WritableStream = process.stdout,
    private readonly who: string = process.env.USER ?? process.env.USERNAME ?? "reviewer",
  ) {}

  async decide(request: ApprovalRequest): Promise<ApprovalDecision> {
    const w = (s: string) => this.output.write(`${s}\n`);
    w("");
    w(`=== Approval needed: ${request.ticketId} "${request.subject}" ===`);
    w("Why the guard held it:");
    for (const r of request.guard.reasons) w(`  - ${r}`);
    w(`Agent summary (model output; a claim, not evidence): ${request.agentSummary}`);
    w(`Citations: ${request.citations.join(", ") || "none"}`);
    w("--- draft reply ---");
    w(request.draft);
    w("-------------------");
    const rl = createInterface({ input: this.input, output: this.output, terminal: false });
    try {
      const answer = (await rl.question("Send this reply? Type 'yes' to send, anything else keeps it in the queue: ")).trim().toLowerCase();
      return { approved: answer === "yes", approver: this.who, note: answer === "yes" ? "approved at prompt" : "kept in queue at prompt" };
    } finally {
      rl.close();
    }
  }
}
