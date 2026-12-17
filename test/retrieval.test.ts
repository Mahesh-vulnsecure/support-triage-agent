import { describe, expect, it } from "vitest";
import { loadHelpCentre, parseArticle } from "../src/data/store.js";
import { Bm25Index, stem, tokenize } from "../src/retrieval/bm25.js";

const index = new Bm25Index(loadHelpCentre());

describe("help centre parsing", () => {
  it("splits an article into one passage per section", () => {
    const a = parseArticle("KB-99", "# Title\n\n## First\nOne.\n\n## Second\nTwo\nlines.\n");
    expect(a.passages.map((p) => [p.id, p.heading, p.text])).toEqual([
      ["KB-99.1", "First", "One."],
      ["KB-99.2", "Second", "Two lines."],
    ]);
  });

  it("loads all fifteen synthetic articles", () => {
    expect(loadHelpCentre()).toHaveLength(15);
    expect(index.size).toBeGreaterThan(40);
  });
});

describe("tokenizer", () => {
  it("drops stopwords and placeholders and stems simple suffixes", () => {
    expect(tokenize("How do I connect my calendars? <name:p1> booking")).toEqual(["connect", "calendar", "book"]);
    expect(stem("reminders")).toBe("reminder");
    expect(stem("class")).toBe("class");
  });
});

describe("BM25 retrieval", () => {
  it.each([
    ["How do I connect my Outlook calendar?", "KB-02"],
    ["add buffer time between appointments", "KB-03"],
    ["where do I get the embed code for my website", "KB-12"],
    ["turn on SMS reminders", "KB-04"],
    ["download invoice PDF", "KB-10"],
    ["refund annual plan", "KB-11"],
    ["lost phone two-factor backup codes", "KB-08"],
  ])("finds the right article for %j", (q, article) => {
    const r = index.search(q);
    expect(r.hits[0]?.passage.articleId).toBe(article);
  });

  it("rates a clear question strong", () => {
    expect(index.search("How do I add buffer time between appointments so clients cannot book back-to-back?").strength).toBe("strong");
  });

  it("finds nothing for an unrelated question", () => {
    const r = index.search("can I deduct studio rent on my tax return");
    expect(r.strength).not.toBe("strong");
  });

  it("returns none for text in a language the help centre does not use", () => {
    expect(index.search("wo kann ich die Rechnung herunterladen").strength).toBe("none");
  });

  it("is deterministic and returns at most topK hits", () => {
    const a = index.search("calendar sync events");
    const b = index.search("calendar sync events");
    expect(a).toEqual(b);
    expect(a.hits.length).toBeLessThanOrEqual(3);
  });
});
