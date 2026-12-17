import type { Article, Passage } from "../data/store.js";
import { PLACEHOLDER_RE } from "../masking/masker.js";

/**
 * Retrieval: BM25 over help-centre passages (one passage per "##" section).
 *
 * Why BM25 and not embeddings: the help centre is small (about 45 passages),
 * support questions reuse the product's own words ("buffer", "invoice",
 * "embed"), and BM25 needs no model download, no API call and no native
 * dependency. Its scores are deterministic, so the "good enough?" threshold
 * below can be tested. Its weakness is vocabulary mismatch (synonyms, other
 * languages); that weakness fails safe here, because a weak match routes the
 * ticket to a human instead of producing an answer.
 *
 * Retrieval runs on the trusted side, on the masked ticket text. The guard
 * later checks every citation in a proposal against this exact result list.
 */

const STOPWORDS = new Set(
  (
    "a an and are as at be but by can could do does for from get got has have how i i'm if in into is it its " +
    "me my of on or our so than that the their them then there these they this to too us was we were what when " +
    "where which who why will with would you your yours am been being did doing just also any some all no not " +
    "please thanks thank hi hello regards since still here way like want need know one"
  ).split(" "),
);

/** Lowercase, split on non-letters, drop stopwords, strip a few English suffixes. */
export function tokenize(text: string): string[] {
  return text
    .replace(PLACEHOLDER_RE, " ")
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter((t) => t.length > 1 && !STOPWORDS.has(t))
    .map(stem);
}

export function stem(t: string): string {
  if (t.length > 5 && t.endsWith("ing")) return t.slice(0, -3);
  if (t.length > 4 && t.endsWith("ies")) return `${t.slice(0, -3)}y`;
  if (t.length > 4 && t.endsWith("ed")) return t.slice(0, -2);
  if (t.length > 3 && t.endsWith("s") && !t.endsWith("ss")) return t.slice(0, -1);
  return t;
}

export interface RetrievalHit {
  passage: Passage;
  score: number;
  /** Query terms (after stemming) that occur in the passage. */
  matchedTerms: string[];
}

export type RetrievalStrength = "strong" | "weak" | "none";

export interface RetrievalResult {
  query: string;
  hits: RetrievalHit[];
  /** Strength of the best hit. */
  strength: RetrievalStrength;
}

export interface Bm25Options {
  k1: number;
  b: number;
  topK: number;
  /** Score at or above which a hit counts as a strong match. */
  strongScore: number;
  /** A strong hit must also match at least this many distinct query terms. */
  strongMinTerms: number;
  /** Below this score a hit is discarded entirely. */
  minScore: number;
}

/**
 * Thresholds were chosen by inspecting the scores on this synthetic help
 * centre (run `support-triage retrieve "<text>"` to see them). They are not
 * tuned on any real data; re-check them on your own articles.
 */
export const DEFAULT_BM25: Bm25Options = { k1: 1.2, b: 0.75, topK: 3, strongScore: 9, strongMinTerms: 3, minScore: 3 };

export class Bm25Index {
  readonly #docs: { passage: Passage; tf: Map<string, number>; len: number }[];
  readonly #df = new Map<string, number>();
  readonly #avgLen: number;

  constructor(
    articles: readonly Article[],
    readonly options: Bm25Options = DEFAULT_BM25,
  ) {
    this.#docs = articles.flatMap((a) =>
      a.passages.map((p) => {
        // Title and heading count once each: they are short and precise.
        const tokens = tokenize(`${a.title} ${p.heading} ${p.text}`);
        const tf = new Map<string, number>();
        for (const t of tokens) tf.set(t, (tf.get(t) ?? 0) + 1);
        return { passage: p, tf, len: tokens.length };
      }),
    );
    for (const d of this.#docs) for (const t of d.tf.keys()) this.#df.set(t, (this.#df.get(t) ?? 0) + 1);
    this.#avgLen = this.#docs.reduce((s, d) => s + d.len, 0) / Math.max(this.#docs.length, 1);
  }

  get size(): number {
    return this.#docs.length;
  }

  passage(id: string): Passage | undefined {
    return this.#docs.find((d) => d.passage.id === id)?.passage;
  }

  search(query: string): RetrievalResult {
    const { k1, b, topK, minScore } = this.options;
    const terms = [...new Set(tokenize(query))];
    const n = this.#docs.length;
    const scored: RetrievalHit[] = this.#docs.map((d) => {
      let score = 0;
      const matched: string[] = [];
      for (const t of terms) {
        const f = d.tf.get(t);
        if (f === undefined) continue;
        matched.push(t);
        const df = this.#df.get(t) ?? 0;
        const idf = Math.log(1 + (n - df + 0.5) / (df + 0.5));
        score += (idf * (f * (k1 + 1))) / (f + k1 * (1 - b + (b * d.len) / this.#avgLen));
      }
      return { passage: d.passage, score: Math.round(score * 100) / 100, matchedTerms: matched };
    });
    const hits = scored
      .filter((h) => h.score >= minScore)
      .sort((x, y) => y.score - x.score || x.passage.id.localeCompare(y.passage.id))
      .slice(0, topK);
    return { query, hits, strength: this.strengthOf(hits[0]) };
  }

  strengthOf(hit: RetrievalHit | undefined): RetrievalStrength {
    if (!hit) return "none";
    return hit.score >= this.options.strongScore && hit.matchedTerms.length >= this.options.strongMinTerms ? "strong" : "weak";
  }
}
