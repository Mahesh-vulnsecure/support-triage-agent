import type { PlaceholderKind } from "../masking/masker.js";
import type { RiskFlag } from "../risk/scanner.js";

/**
 * Every limit the policy guard enforces, in one reviewed file. Change these
 * here; the guard tests describe behaviour, so they will tell you what moved.
 */
export interface Policy {
  /** The only actions that can ever be executed. Everything else is denied. */
  allowedActions: readonly string[];
  /** Categories where a reply may be sent with no human, if every other check passes. */
  autoReplyCategories: readonly string[];
  /** Any of these trusted flags sends a reply to a human. */
  escalatingFlags: readonly RiskFlag[];
  /** Model sentiments that send a reply to a human. */
  escalatingSentiments: readonly string[];
  /** Model priorities that send a reply to a human. */
  escalatingPriorities: readonly string[];
  /** Languages the help centre is written in; anything else goes to a human. */
  autoReplyLanguages: readonly string[];
  /** Minimum model confidence for an automatic reply. */
  minAutoConfidence: number;
  /** Maximum length of an outgoing reply, in characters. */
  maxReplyChars: number;
  /** The only placeholder kinds allowed in an outgoing reply (they are unmasked on send). */
  allowedReplyPlaceholders: readonly PlaceholderKind[];
  /** Links in a reply must start with this prefix and point to a cited article. */
  helpCentreUrlPrefix: string;
  /** Other first-party hosts a reply may mention (status page, the product itself). */
  allowedReplyHosts: readonly string[];
  /** Master switch. With false, every reply needs a human: start here in production. */
  autoSendEnabled: boolean;
}

export const DEFAULT_POLICY: Policy = {
  allowedActions: ["send_reply", "route_to_human", "tag_duplicate"],
  autoReplyCategories: ["how_to", "feature_request"],
  escalatingFlags: ["money", "account_change", "legal_privacy", "security", "anger", "injection_suspected", "sensitive_data"],
  escalatingSentiments: ["negative", "angry"],
  escalatingPriorities: ["high", "urgent"],
  autoReplyLanguages: ["en"],
  minAutoConfidence: 0.75,
  maxReplyChars: 1500,
  allowedReplyPlaceholders: ["name"],
  helpCentreUrlPrefix: "https://help.pebblebook.example/articles/",
  allowedReplyHosts: ["pebblebook.example", "status.pebblebook.example"],
  autoSendEnabled: true,
};
