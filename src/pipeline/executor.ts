import { appendFileSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";

/**
 * The only code that "does" anything to a ticket. Here it is simulated: it
 * appends to an outbox file instead of calling a helpdesk API. A real
 * implementation (Zendesk, Intercom) should re-check that it was handed an
 * allowed verdict and use a credential that can only post replies and tags.
 */

export type OutboxEntry =
  | { kind: "reply"; ticketId: string; body: string; approvedBy: "policy" | "human" }
  | { kind: "tag_duplicate"; ticketId: string; duplicateOf: string; approvedBy: "policy" | "human" };

export interface Executor {
  execute(entry: OutboxEntry): void;
}

export class SimulatedExecutor implements Executor {
  readonly sent: OutboxEntry[] = [];
  /** With a path, every entry is also appended to that JSONL file. */
  constructor(private readonly path?: string) {
    if (path !== undefined) mkdirSync(dirname(path), { recursive: true });
  }
  execute(entry: OutboxEntry): void {
    this.sent.push(entry);
    if (this.path !== undefined) appendFileSync(this.path, `${JSON.stringify({ simulated: true, ...entry })}\n`);
  }
}
