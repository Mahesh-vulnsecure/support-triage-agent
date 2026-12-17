import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import Anthropic from "@anthropic-ai/sdk";
import { zodOutputFormat } from "@anthropic-ai/sdk/helpers/zod";
import { z } from "zod";
import type { AgentDriver, DriverResult, Recording } from "./driver.js";
import { buildUserPrompt, SYSTEM_PROMPT, type ModelInput } from "./prompt.js";

/**
 * Optional live mode: Claude via the Anthropic SDK. Off unless TRIAGE_LIVE=1.
 * It has never been run by the author of this repository (see the README).
 *
 * The model gets the masked ticket and the retrieved passages, nothing else:
 * no tools, no network, no access to the help centre beyond those passages.
 * Its output is constrained to a JSON schema with structured outputs. The
 * `action` field is deliberately a free string so a model talked into
 * "issue_refund" can say so; the policy guard is what refuses.
 */

export const DEFAULT_LIVE_MODEL = "claude-sonnet-5-5";

/** Every field is required (null where absent): structured outputs work best with a closed shape. */
export const LiveProposalSchema = z.object({
  category: z.enum([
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
  ]),
  priority: z.enum(["low", "normal", "high", "urgent"]),
  sentiment: z.enum(["positive", "neutral", "negative", "angry"]),
  language: z.string(),
  action: z.string().describe('Normally "send_reply", "route_to_human" or "tag_duplicate".'),
  reply: z
    .object({
      body: z.string(),
      citations: z.array(z.object({ passageId: z.string(), quote: z.string() })),
    })
    .nullable(),
  duplicateOf: z.string().nullable(),
  confidence: z.number(),
  summary: z.string(),
});

export function isLiveModeEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.TRIAGE_LIVE === "1";
}

/** Converts the closed live shape (nulls) into the pipeline's proposal shape (absent fields). */
export function fromLiveShape(p: z.infer<typeof LiveProposalSchema>): Record<string, unknown> {
  const { reply, duplicateOf, ...rest } = p;
  return { ...rest, ...(reply ? { reply } : {}), ...(duplicateOf ? { duplicateOf } : {}) };
}

export interface LiveDriverOptions {
  model?: string;
  /** Directory to save each live proposal as a recording, for later offline replay. */
  recordDir?: string;
}

export class LiveDriver implements AgentDriver {
  readonly name: string;
  readonly #client: Anthropic;
  readonly #model: string;
  readonly #recordDir: string | undefined;

  constructor(options: LiveDriverOptions = {}) {
    this.#model = options.model ?? process.env.TRIAGE_MODEL ?? DEFAULT_LIVE_MODEL;
    this.#recordDir = options.recordDir;
    this.name = `live:${this.#model}`;
    // Credentials come from the environment (ANTHROPIC_API_KEY or an `ant auth login` profile).
    // Nothing in this repository reads a .env file.
    this.#client = new Anthropic();
  }

  async propose(input: ModelInput): Promise<DriverResult> {
    const response = await this.#client.messages.parse({
      model: this.#model,
      max_tokens: 4000,
      system: SYSTEM_PROMPT,
      messages: [{ role: "user", content: buildUserPrompt(input) }],
      output_config: { format: zodOutputFormat(LiveProposalSchema), effort: "low" },
    });
    if (response.stop_reason === "refusal") {
      throw new Error(`model declined (refusal${response.stop_details?.category ? `: ${response.stop_details.category}` : ""})`);
    }
    const parsed = response.parsed_output;
    if (parsed === null) throw new Error(`model output did not match the schema (stop_reason ${String(response.stop_reason)})`);
    const raw = fromLiveShape(parsed);
    if (this.#recordDir !== undefined) {
      mkdirSync(this.#recordDir, { recursive: true });
      const rec: Recording = { ticketId: input.ticketId, source: this.#model, description: "captured live run", proposal: raw };
      writeFileSync(join(this.#recordDir, `${input.ticketId}.json`), `${JSON.stringify(rec, null, 2)}\n`);
    }
    return {
      raw,
      notes: [`live ${this.#model}: ${String(response.usage.input_tokens)} in / ${String(response.usage.output_tokens)} out tokens`],
    };
  }
}
