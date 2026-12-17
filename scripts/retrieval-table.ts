/** Prints the top retrieval hits for every synthetic ticket. Used to choose the BM25 thresholds. */
import { loadHelpCentre, loadTickets } from "../src/data/store.js";
import { Masker } from "../src/masking/masker.js";
import { Bm25Index } from "../src/retrieval/bm25.js";

const index = new Bm25Index(loadHelpCentre());
for (const t of loadTickets()) {
  const m = new Masker();
  m.knowName(t.requester.name);
  const r = index.search(m.maskText(`${t.subject}\n${t.body}`));
  const hits = r.hits.map((h) => `${h.passage.id}=${h.score.toFixed(1)}/${String(h.matchedTerms.length)}`).join("  ");
  console.log(`${t.id}  ${r.strength.padEnd(6)}  ${hits}`);
}
