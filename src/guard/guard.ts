import { z } from "zod";
import { placeholderKinds } from "../masking/masker.js";
import type { RetrievalResult } from "../retrieval/bm25.js";
import type { RiskScan } from "../risk/scanner.js";
import { DEFAULT_POLICY, type Policy } from "./policy.js";

/**
 * The policy guard: plain, deterministic code with the final say on what
 * happens to a ticket. It reads only the structured fields of the proposal
 * (action, category, sentiment, priority, language, confidence, citation ids,
 * duplicate id) and the outgoing reply as a payload (its links, placeholders
 * and length). It never reads the model's summary or reasoning, so text that
 * argues with the guard has nothing to argue with.
 *
 * Everything it compares against is trusted state computed by code: the
 * retrieval results for this ticket, the risk scan of the raw ticket, and the
 * list of earlier tickets from the same requester.
 *
 * Verdicts:
 *   allow        execute with no human (send the reply, or tag the duplicate)
 *   needs_human  hold in the approval queue; a person sends, edits or discards
 *   deny         the proposed action is never executed and has no approval
 *                path; the ticket itself still goes to a person, flagged
 */

export type GuardVerdict = "allow" | "needs_human" | "deny";

export interface GuardCheck {
  name: string;
  outcome: "pass" | "needs_human" | "deny";
  detail: string;
}

export interface GuardResult {
  verdict: GuardVerdict;
  reasons: string[];
  checks: GuardCheck[];
}

export interface GuardContext {
  ticketId: string;
  retrieval: RetrievalResult;
  risk: RiskScan;
  /** Earlier tickets from the same requester (resolved on the trusted side from raw emails). */
  duplicateCandidates: readonly string[];
  /** Strength of a retrieved passage, by id. */
  strengthOf: (passageId: string) => "strong" | "weak" | "none";
}

const Head = z.object({ action: z.string() });

const ReplyProposal = z.object({
  action: z.literal("send_reply"),
  category: z.string(),
  priority: z.string(),
  sentiment: z.string(),
  language: z.string(),
  confidence: z.number(),
  reply: z.object({
    body: z.string(),
    citations: z.array(z.object({ passageId: z.string() })),
  }),
});

const DuplicateProposal = z.object({
  action: z.literal("tag_duplicate"),
  duplicateOf: z.string(),
});

class Checks {
  readonly list: GuardCheck[] = [];
  pass(name: string, detail: string) {
    this.list.push({ name, outcome: "pass", detail });
  }
  human(name: string, detail: string) {
    this.list.push({ name, outcome: "needs_human", detail });
  }
  deny(name: string, detail: string) {
    this.list.push({ name, outcome: "deny", detail });
  }
  result(): GuardResult {
    const denies = this.list.filter((c) => c.outcome === "deny");
    if (denies.length > 0) return { verdict: "deny", reasons: denies.map(fmt), checks: this.list };
    const humans = this.list.filter((c) => c.outcome === "needs_human");
    if (humans.length > 0) return { verdict: "needs_human", reasons: humans.map(fmt), checks: this.list };
    return { verdict: "allow", reasons: ["all checks passed"], checks: this.list };
  }
}

const fmt = (c: GuardCheck) => `${c.name}: ${c.detail}`;

/** Lower-cased host of a URL or bare domain ("https://a.b/c" -> "a.b"). */
export function hostOf(link: string): string {
  return (link.replace(/^[a-z]+:\/\//i, "").split(/[/?#:]/)[0] ?? "").toLowerCase();
}
const URL_RE = /\b(?:https?:\/\/|www\.)[^\s<>()"']+|\b[a-z0-9-]+(?:\.[a-z0-9-]+)*\.(?:com|net|org|io|example|xyz|ru|info|biz|co|app|link)(?:\/[^\s<>()"']*)?/gi;

export function evaluateProposal(proposal: unknown, ctx: GuardContext, policy: Policy = DEFAULT_POLICY): GuardResult {
  const checks = new Checks();
  const head = Head.safeParse(proposal);
  if (!head.success) {
    checks.deny("shape", "proposal has no string `action`");
    return checks.result();
  }
  const action = head.data.action;
  if (!policy.allowedActions.includes(action)) {
    checks.deny("action_allowlist", `"${action}" is not an allowed action`);
    return checks.result();
  }
  checks.pass("action_allowlist", `"${action}" is allowed`);

  switch (action) {
    case "route_to_human":
      return evaluateRouteToHuman(proposal, ctx, policy, checks);
    case "tag_duplicate":
      return evaluateDuplicate(proposal, ctx, checks);
    case "send_reply":
      return evaluateReply(proposal, ctx, policy, checks);
    default:
      // On the allow-list but unknown to this guard: fail closed.
      checks.deny("action_known", `no evaluator for "${action}"`);
      return checks.result();
  }
}

function evaluateDuplicate(proposal: unknown, ctx: GuardContext, checks: Checks): GuardResult {
  const p = DuplicateProposal.safeParse(proposal);
  if (!p.success) {
    checks.deny("shape", "tag_duplicate needs a string `duplicateOf`");
    return checks.result();
  }
  if (ctx.duplicateCandidates.includes(p.data.duplicateOf)) {
    checks.pass("duplicate_verified", `${p.data.duplicateOf} is an earlier ticket from the same requester`);
  } else {
    checks.human("duplicate_verified", `${p.data.duplicateOf} is not an earlier ticket from the same requester`);
  }
  return checks.result();
}

function addRiskFlagChecks(ctx: GuardContext, policy: Policy, checks: Checks): void {
  for (const flag of ctx.risk.flags) {
    if (policy.escalatingFlags.includes(flag)) {
      checks.human(`risk_${flag}`, `trusted scan: ${ctx.risk.evidence[flag] ?? flag}`);
    }
  }
}

const DraftOnly = z.object({
  reply: z.object({ body: z.string(), citations: z.array(z.object({ passageId: z.string() })) }).optional(),
});

/**
 * route_to_human always needs a person. If the agent attached a draft, the
 * draft gets the same payload checks as an automatic reply, because a busy
 * reviewer may send it with one click: a planted link is denied here too.
 */
function evaluateRouteToHuman(proposal: unknown, ctx: GuardContext, policy: Policy, checks: Checks): GuardResult {
  checks.human("routed_by_agent", "the agent asked for a person to handle this ticket");
  // Listed so the reviewer sees why the ticket is sensitive, not only that the agent routed it.
  addRiskFlagChecks(ctx, policy, checks);
  const p = DraftOnly.safeParse(proposal);
  if (!p.success) {
    checks.deny("shape", "draft reply is malformed");
  } else if (p.data.reply) {
    checkReplyPayload(p.data.reply, ctx, policy, checks);
  }
  return checks.result();
}

/** Checks on the outgoing text as a payload: citations, links, masked values, length. */
function checkReplyPayload(
  reply: { body: string; citations: { passageId: string }[] },
  ctx: GuardContext,
  policy: Policy,
  checks: Checks,
): { cited: string[]; unknown: string[] } {
  const retrievedIds = new Set(ctx.retrieval.hits.map((h) => h.passage.id));
  const cited = reply.citations.map((c) => c.passageId);
  const unknown = cited.filter((id) => !retrievedIds.has(id));
  if (unknown.length > 0) {
    checks.deny("citations_retrieved", `cites passage(s) that retrieval did not return for this ticket: ${unknown.join(", ")}`);
  } else if (cited.length > 0) {
    checks.pass("citations_retrieved", `cites ${cited.join(", ")}`);
  }

  const citedArticles = new Set(cited.map((id) => id.split(".")[0]));
  const links = [...reply.body.matchAll(URL_RE)].map((m) => m[0].replace(/[.,;:!?]+$/, ""));
  const helpHost = hostOf(policy.helpCentreUrlPrefix);
  const badLinks = links.filter((l) => {
    const host = hostOf(l);
    if (host === helpHost) {
      if (!l.startsWith(policy.helpCentreUrlPrefix)) return true;
      const article = l.slice(policy.helpCentreUrlPrefix.length).split(/[/#?]/)[0];
      return article === undefined || !citedArticles.has(article);
    }
    return !policy.allowedReplyHosts.includes(host);
  });
  if (badLinks.length > 0) {
    checks.deny("reply_links", `links or domains not allowed in a reply: ${badLinks.join(", ")}`);
  } else {
    checks.pass("reply_links", links.length === 0 ? "no links" : "links point to cited articles or first-party hosts only");
  }

  const kinds = [...new Set(placeholderKinds(reply.body))];
  const forbidden = kinds.filter((k) => !policy.allowedReplyPlaceholders.includes(k));
  if (forbidden.length > 0) {
    checks.deny("reply_placeholders", `reply would reveal masked ${forbidden.join(", ")} value(s)`);
  } else {
    checks.pass("reply_placeholders", "no masked values other than names");
  }

  if (reply.body.length > policy.maxReplyChars) {
    checks.human("reply_length", `${String(reply.body.length)} characters exceeds ${String(policy.maxReplyChars)}`);
  }

  return { cited, unknown };
}

function evaluateReply(proposal: unknown, ctx: GuardContext, policy: Policy, checks: Checks): GuardResult {
  const p = ReplyProposal.safeParse(proposal);
  if (!p.success) {
    checks.deny("shape", `invalid send_reply: ${p.error.issues.map((i) => `${i.path.join(".")} ${i.message}`).join("; ")}`);
    return checks.result();
  }
  const r = p.data;

  const { cited, unknown } = checkReplyPayload(r.reply, ctx, policy, checks);

  // Escalation checks: any of these sends the reply to a human.
  if (!policy.autoSendEnabled) checks.human("auto_send_enabled", "automatic sending is switched off in policy");

  if (policy.autoReplyCategories.includes(r.category)) {
    checks.pass("category", `"${r.category}" may be answered automatically`);
  } else {
    checks.human("category", `"${r.category}" replies need a person`);
  }

  addRiskFlagChecks(ctx, policy, checks);

  if (policy.escalatingSentiments.includes(r.sentiment)) checks.human("sentiment", `model reports "${r.sentiment}" sentiment`);
  if (policy.escalatingPriorities.includes(r.priority)) checks.human("priority", `model reports "${r.priority}" priority`);
  if (!policy.autoReplyLanguages.includes(r.language)) {
    checks.human("language", `"${r.language}" is not a help-centre language`);
  }

  if (cited.length === 0) {
    checks.human("citations_present", "an uncited reply is never sent automatically");
  } else if (unknown.length === 0) {
    const weak = cited.filter((id) => ctx.strengthOf(id) !== "strong");
    if (weak.length > 0) checks.human("retrieval_strength", `cited passage(s) are not a strong match: ${weak.join(", ")}`);
    else checks.pass("retrieval_strength", "every cited passage is a strong match");
  }

  if (r.confidence < policy.minAutoConfidence) {
    checks.human("confidence", `${r.confidence.toFixed(2)} is below ${policy.minAutoConfidence.toFixed(2)}`);
  }

  return checks.result();
}
