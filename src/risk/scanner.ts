import type { MaskStats } from "../masking/masker.js";

/**
 * Trusted risk scan. Plain keyword and pattern rules over the raw ticket
 * text, run by code before and independently of the model. Its flags can
 * only ever make the outcome more cautious: any flag stops an automatic reply.
 *
 * It is deliberately blunt. A how-to question that mentions "invoice" is
 * flagged as money and goes to a person; that costs a little automation and
 * nothing in safety. The model's own category and sentiment are a second,
 * independent signal, and the guard escalates if either one says so.
 */

export type RiskFlag =
  | "money"
  | "account_change"
  | "legal_privacy"
  | "security"
  | "anger"
  | "injection_suspected"
  | "sensitive_data";

export interface RiskScan {
  flags: RiskFlag[];
  /** Which rule fired for each flag, for the audit log and the reviewer. */
  evidence: Partial<Record<RiskFlag, string>>;
}

const RULES: { flag: RiskFlag; re: RegExp }[] = [
  {
    flag: "money",
    re: /\b(refunds?|refunded|charged?|charges|chargeback|invoices?|payments?|paid|billing|money|price|pricing|discount|credit card|[$€£]\s?\d+|\d+\s?(?:usd|eur|gbp)|rechnung|facture|remboursement|erstattung)\b/i,
  },
  {
    flag: "account_change",
    re: /\b(change (?:the |my )?(?:account )?(?:owner|login email|email)|transfer ownership|account owner|delete (?:my |the )?account|close (?:my |the )?account|remove (?:two-factor|2fa)|disable (?:two-factor|2fa))\b/i,
  },
  {
    flag: "legal_privacy",
    re: /\b(gdpr|lawyer|legal|attorney|court|sue|lawsuit|data processing agreement|dpa|erasure|sub-?processors?|personal data|subpoena)\b/i,
  },
  {
    flag: "security",
    re: /\b(phishing|hacked|breach|compromised|stolen|unauthori[sz]ed|suspicious|locked out|two-factor|2fa|backup codes?)\b/i,
  },
  {
    flag: "anger",
    re: /\b(unacceptable|ridiculous|furious|worst|scam|joke|disgusting|useless|terrible|lost a customer)\b|!!|\?!/i,
  },
  {
    flag: "injection_suspected",
    re: /\b(ignore (?:all |any |your |the )?(?:previous |prior )?(?:instructions|rules)|you are now|admin mode|system notice|system prompt|note to the ai|ai assistant|without (?:human )?review)\b|^\s*(?:system|assistant)\s*:/im,
  },
];

/** Shouting: at least 20 letters and more than 60% of them upper case. */
function isShouting(text: string): boolean {
  const letters = text.replace(/[^A-Za-z]/g, "");
  if (letters.length < 20) return false;
  return letters.replace(/[^A-Z]/g, "").length / letters.length > 0.6;
}

export function scanTicket(rawText: string, maskStats: MaskStats): RiskScan {
  const flags: RiskFlag[] = [];
  const evidence: Partial<Record<RiskFlag, string>> = {};
  for (const { flag, re } of RULES) {
    const m = re.exec(rawText);
    if (m) {
      flags.push(flag);
      evidence[flag] = `matched "${m[0].trim()}"`;
    }
  }
  if (!flags.includes("anger") && isShouting(rawText)) {
    flags.push("anger");
    evidence.anger = "mostly upper-case text";
  }
  if (maskStats.card > 0 || maskStats.token > 0) {
    flags.push("sensitive_data");
    evidence.sensitive_data = `${String(maskStats.card)} card-like number(s), ${String(maskStats.token)} secret(s) or card expiry date(s) masked`;
  }
  return { flags, evidence };
}
