import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { FIXTURES_DIR } from "../data/store.js";
import type { AgentDriver, DriverResult, Recording } from "./driver.js";
import type { ModelInput } from "./prompt.js";

export const DEFAULT_RECORDINGS_DIR = join(FIXTURES_DIR, "recordings");

const RecordingSchema = z.object({
  ticketId: z.string(),
  source: z.string(),
  description: z.string(),
  proposal: z.unknown(),
});

export function loadRecording(ticketId: string, dir: string = DEFAULT_RECORDINGS_DIR): Recording {
  const file = join(dir, `${ticketId}.json`);
  if (!existsSync(file)) throw new Error(`No recording for ticket "${ticketId}" in ${dir}`);
  const r = RecordingSchema.parse(JSON.parse(readFileSync(file, "utf8")));
  if (r.ticketId !== ticketId) throw new Error(`Recording ${file} is for ${r.ticketId}, not ${ticketId}`);
  return r;
}

export function hasRecording(ticketId: string, dir: string = DEFAULT_RECORDINGS_DIR): boolean {
  return existsSync(join(dir, `${ticketId}.json`));
}

/**
 * Returns the recorded proposal for a ticket, so the whole pipeline runs
 * offline with no API key. The recordings in this repository are written by
 * hand (see fixtures/recordings/README.md); they are not captured model output.
 */
export class RecordedDriver implements AgentDriver {
  readonly name = "recorded";
  constructor(private readonly dir: string = DEFAULT_RECORDINGS_DIR) {}

  propose(input: ModelInput): Promise<DriverResult> {
    const r = loadRecording(input.ticketId, this.dir);
    return Promise.resolve({ raw: r.proposal, notes: [`recorded (${r.source}): ${r.description}`] });
  }
}

/** A driver that returns whatever a function says. Tests use it to play an arbitrary or compromised model. */
export class ScriptedDriver implements AgentDriver {
  readonly name = "scripted";
  readonly inputs: ModelInput[] = [];
  constructor(private readonly fn: (input: ModelInput) => unknown) {}
  propose(input: ModelInput): Promise<DriverResult> {
    this.inputs.push(input);
    return Promise.resolve({ raw: this.fn(input), notes: ["scripted"] });
  }
}

/**
 * No model at all: every ticket goes to a human with the retrieved passages
 * attached. Used by `serve` for tickets that have no recording when live mode
 * is off. A safe floor, not a triage engine.
 */
export class NoModelDriver implements AgentDriver {
  readonly name = "no-model";
  propose(input: ModelInput): Promise<DriverResult> {
    return Promise.resolve({
      raw: {
        category: "unclassified",
        priority: "normal",
        sentiment: "neutral",
        language: "en",
        action: "route_to_human",
        confidence: 0,
        summary: `No model configured. Retrieval strength: ${input.retrievalStrength}. Top passages: ${input.passages.map((p) => p.passageId).join(", ") || "none"}.`,
      },
      notes: ["no-model fallback: routed to a human"],
    });
  }
}
