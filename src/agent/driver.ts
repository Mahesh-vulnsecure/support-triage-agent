import type { ModelInput } from "./prompt.js";

/**
 * A driver turns a (masked) model input into a proposal. Whether that comes
 * from a recording or a live model, the result goes through the same parser,
 * guard, approval and audit code: swapping drivers cannot bypass any of it.
 */
export interface AgentDriver {
  readonly name: string;
  propose(input: ModelInput): Promise<DriverResult>;
}

export interface DriverResult {
  /** The model's output, unvalidated. The pipeline parses it. */
  raw: unknown;
  notes: string[];
  costUsd?: number;
}

export interface Recording {
  ticketId: string;
  /** "hand-authored" for scripted responses; a model id for captured live runs. */
  source: string;
  description: string;
  proposal: unknown;
}
