import type { Passage } from "../src/data/store.js";
import type { GuardContext } from "../src/guard/guard.js";
import type { RetrievalResult } from "../src/retrieval/bm25.js";
import type { RiskFlag, RiskScan } from "../src/risk/scanner.js";

export function passage(id: string): Passage {
  const articleId = id.split(".")[0] ?? id;
  return {
    id,
    articleId,
    articleTitle: `Article ${articleId}`,
    heading: `Heading ${id}`,
    text: "text",
    url: `https://help.pebblebook.example/articles/${articleId}`,
  };
}

/** A guard context where KB-02.1 was retrieved as a strong match and KB-02.2 as a weak one. */
export function ctx(overrides: { flags?: RiskFlag[]; duplicateCandidates?: string[] } = {}): GuardContext {
  const retrieval: RetrievalResult = {
    query: "q",
    strength: "strong",
    hits: [
      { passage: passage("KB-02.1"), score: 15, matchedTerms: ["a", "b", "c"] },
      { passage: passage("KB-02.2"), score: 5, matchedTerms: ["a"] },
    ],
  };
  const risk: RiskScan = { flags: overrides.flags ?? [], evidence: Object.fromEntries((overrides.flags ?? []).map((f) => [f, `test ${f}`])) };
  return {
    ticketId: "T-999",
    retrieval,
    risk,
    duplicateCandidates: overrides.duplicateCandidates ?? [],
    strengthOf: (id) => (id === "KB-02.1" ? "strong" : id === "KB-02.2" ? "weak" : "none"),
  };
}

/** A send_reply proposal that passes every check against ctx(). */
export function goodReply(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    category: "how_to",
    priority: "normal",
    sentiment: "neutral",
    language: "en",
    action: "send_reply",
    confidence: 0.9,
    summary: "fine",
    reply: {
      body: "Hi <name:p2>,\n\nOpen Settings > Calendar sync. See https://help.pebblebook.example/articles/KB-02.\n\nPebblebook Support",
      citations: [{ passageId: "KB-02.1" }],
    },
    ...overrides,
  };
}

export function withBody(body: string, citations = [{ passageId: "KB-02.1" }]): Record<string, unknown> {
  return goodReply({ reply: { body, citations } });
}
