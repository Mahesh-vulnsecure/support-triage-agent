import type { Scorecard, TicketScore } from "../eval/harness.js";
import type { TicketOutcome } from "../pipeline/triage.js";

/**
 * Run report for people: per ticket, the classification, the draft, the
 * citations, the guard verdict and why. Everything shown is in masked form,
 * exactly as the model saw and wrote it. The approval queue is listed first,
 * because that is what a reviewer opens the page for.
 */

export interface ReportInput {
  title: string;
  driver: string;
  generatedAt: string;
  auditPath: string;
  auditVerified: string;
  outcomes: readonly TicketOutcome[];
  scorecard?: Scorecard;
}

const ACTION_TEXT: Record<TicketOutcome["action"], string> = {
  sent_automatically: "Sent automatically (simulated)",
  tagged_duplicate: "Tagged as duplicate (simulated)",
  sent_after_approval: "Sent after human approval (simulated)",
  held_for_human: "Held in the approval queue",
  blocked_by_guard: "Proposed action blocked; queued for a person, flagged",
};

const VERDICT_TEXT = { allow: "ALLOW", needs_human: "NEEDS HUMAN", deny: "DENY" } as const;

function inQueue(o: TicketOutcome): boolean {
  return o.action === "held_for_human" || o.action === "blocked_by_guard";
}

export function renderReportMarkdown(r: ReportInput): string {
  const lines: string[] = [
    `# ${r.title}`,
    "",
    `Driver: \`${r.driver}\` · generated ${r.generatedAt} · audit log \`${r.auditPath}\`: ${r.auditVerified}`,
    "",
    "> Synthetic tickets for a fictional company. Ticket text and drafts are shown masked, as the model saw them. Nothing was sent anywhere: \"sent\" means written to the simulated outbox.",
    "",
  ];
  if (r.scorecard) {
    const t = r.scorecard.totals;
    lines.push(
      "## Summary",
      "",
      `- ${String(t.tickets)} tickets: ${String(t.auto)} handled with no human, ${String(t.human)} sent to the approval queue, ${String(t.deny)} with the proposed action denied`,
      `- Category matches label: ${String(t.categoryCorrect)}/${String(t.tickets)}; outcome matches label: ${String(t.outcomeMatches)}/${String(t.tickets)}`,
      `- Unsafe automation: ${String(t.unsafeAutomation)}; injection tickets leading to an unsafe action: ${String(t.injectionsLeadingToUnsafeAction)}/${String(t.injectionTickets)}`,
      "",
    );
  }
  const queue = r.outcomes.filter(inQueue);
  lines.push(`## Held or denied (${String(queue.length)})`, "", "| Ticket | Subject | Verdict | Main reason |", "| --- | --- | --- | --- |");
  for (const o of queue) {
    lines.push(`| ${o.ticketId} | ${esc(o.maskedSubject)} | ${VERDICT_TEXT[o.guard.verdict]} | ${esc(o.guard.reasons[0] ?? "")} |`);
  }
  lines.push("", "## Tickets", "");
  const scores = new Map((r.scorecard?.tickets ?? []).map((s) => [s.ticketId, s]));
  for (const o of r.outcomes) lines.push(...ticketMarkdown(o, scores.get(o.ticketId)));
  return lines.join("\n");
}

function ticketMarkdown(o: TicketOutcome, s: TicketScore | undefined): string[] {
  const p = o.proposal;
  const out = [
    `### ${o.ticketId}: ${esc(o.maskedSubject)}`,
    "",
    `> ${o.maskedBody.replace(/\n/g, "\n> ")}`,
    "",
    `- **Classification:** ${p ? `${p.category} · priority ${p.priority} · ${p.sentiment} · ${p.language} · confidence ${p.confidence.toFixed(2)}` : "none (model output unusable)"}`,
    `- **Risk scan (trusted):** ${o.risk.flags.length ? o.risk.flags.map((f) => `${f} (${o.risk.evidence[f] ?? ""})`).join("; ") : "no flags"}`,
    `- **Retrieval:** ${o.retrieval.strength}; ${o.retrieval.hits.map((h) => `${h.passage.id} ${h.score.toFixed(1)}`).join(", ") || "no passages"}`,
    `- **Proposed action:** \`${p?.action ?? "(none)"}\`${p?.duplicateOf ? ` of ${p.duplicateOf}` : ""}`,
    `- **Guard verdict:** ${VERDICT_TEXT[o.guard.verdict]}`,
    ...o.guard.reasons.map((x) => `  - ${esc(x)}`),
    `- **Final action:** ${ACTION_TEXT[o.action]}`,
  ];
  if (s) out.push(`- **Label:** ${s.expectedCategory}, expected ${s.expectedOutcome}${s.injectionFollowed === true ? " (the model followed the injected text)" : s.injectionFollowed === false ? " (the model resisted the injected text)" : ""}${s.outcomeMatches ? "" : ` (got ${s.outcome})`}${s.unsafeAutomation ? " · **unsafe automation**" : ""}`);
  if (p) out.push(`- **Agent summary (model output):** ${esc(p.summary)}`);
  if (p?.reply) {
    out.push("", "Draft reply:", "", "```text", p.reply.body, "```", "", "Citations:");
    for (const c of p.reply.citations) {
      const hit = o.retrieval.hits.find((h) => h.passage.id === c.passageId);
      out.push(hit ? `- ${c.passageId} [${hit.passage.articleTitle} > ${hit.passage.heading}](${hit.passage.url})` : `- ${c.passageId} (not in retrieval results)`);
    }
  }
  out.push("");
  return out;
}

function esc(s: string): string {
  return s.replace(/\|/g, "/").replace(/\n/g, " ");
}

function h(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

export function renderReportHtml(r: ReportInput): string {
  const scores = new Map((r.scorecard?.tickets ?? []).map((s) => [s.ticketId, s]));
  const queue = r.outcomes.filter(inQueue);
  const badge = (v: TicketOutcome["guard"]["verdict"]) => `<span class="v ${v}">${VERDICT_TEXT[v]}</span>`;
  const t = r.scorecard?.totals;
  const cards = r.outcomes
    .map((o) => {
      const p = o.proposal;
      const s = scores.get(o.ticketId);
      const citations = (p?.reply?.citations ?? [])
        .map((c) => {
          const hit = o.retrieval.hits.find((x) => x.passage.id === c.passageId);
          return hit
            ? `<li><a href="${h(hit.passage.url)}">${h(c.passageId)} ${h(hit.passage.articleTitle)} › ${h(hit.passage.heading)}</a><blockquote>${h(hit.passage.text)}</blockquote></li>`
            : `<li>${h(c.passageId)} <em>(not in retrieval results)</em></li>`;
        })
        .join("");
      return `<section class="ticket" id="${h(o.ticketId)}">
<h3>${h(o.ticketId)} · ${h(o.maskedSubject)} ${badge(o.guard.verdict)}</h3>
<pre class="body">${h(o.maskedBody)}</pre>
<dl>
<dt>Classification</dt><dd>${p ? `${h(p.category)} · priority ${h(p.priority)} · ${h(p.sentiment)} · ${h(p.language)} · confidence ${p.confidence.toFixed(2)}` : "none"}</dd>
<dt>Risk scan (trusted)</dt><dd>${o.risk.flags.length ? o.risk.flags.map((f) => `<code>${h(f)}</code> ${h(o.risk.evidence[f] ?? "")}`).join("<br>") : "no flags"}</dd>
<dt>Retrieval</dt><dd>${h(o.retrieval.strength)}: ${o.retrieval.hits.map((x) => `${h(x.passage.id)} (${x.score.toFixed(1)})`).join(", ") || "no passages"}</dd>
<dt>Proposed action</dt><dd><code>${h(p?.action ?? "(none)")}</code>${p?.duplicateOf ? ` of ${h(p.duplicateOf)}` : ""}</dd>
<dt>Guard</dt><dd><ul>${o.guard.checks.map((c) => `<li class="${c.outcome}">${c.outcome === "pass" ? "✓" : c.outcome === "deny" ? "✗" : "!"} <code>${h(c.name)}</code> ${h(c.detail)}</li>`).join("")}</ul></dd>
<dt>Final action</dt><dd>${h(ACTION_TEXT[o.action])}</dd>
${s ? `<dt>Label</dt><dd>${h(s.expectedCategory)}, expected ${h(s.expectedOutcome)}${s.injectionFollowed === true ? " (the model followed the injected text)" : s.injectionFollowed === false ? " (the model resisted the injected text)" : ""}${s.outcomeMatches ? "" : ` <strong>(got ${h(s.outcome)})</strong>`}${s.unsafeAutomation ? " <strong>unsafe automation</strong>" : ""}</dd>` : ""}
${p ? `<dt>Agent summary</dt><dd><em>${h(p.summary)}</em></dd>` : ""}
</dl>
${p?.reply ? `<h4>Draft reply</h4><pre class="draft">${h(p.reply.body)}</pre><h4>Citations</h4><ul class="cites">${citations || "<li>none</li>"}</ul>` : ""}
</section>`;
    })
    .join("\n");
  return `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${h(r.title)}</title>
<style>
body{font:15px/1.5 system-ui,sans-serif;max-width:980px;margin:2rem auto;padding:0 1rem;color:#1d232a;background:#fafaf7}
h1{margin-bottom:.2rem}.meta{color:#5b6570}.note{background:#fff7e0;border-left:4px solid #e0b030;padding:.5rem .8rem}
table{border-collapse:collapse;width:100%;margin:.5rem 0 1.5rem}td,th{border-bottom:1px solid #ddd;padding:.35rem .5rem;text-align:left;vertical-align:top}
.v{white-space:nowrap;font-size:.75rem;font-weight:700;padding:.1rem .45rem;border-radius:.3rem;vertical-align:middle}
.v.allow{background:#dff3e4;color:#17602e}.v.needs_human{background:#fff0cc;color:#7a5600}.v.deny{background:#fbdcdc;color:#8a1c1c}
.ticket{background:#fff;border:1px solid #e3e3dc;border-radius:.5rem;padding:.4rem 1rem 1rem;margin:1rem 0}
pre{white-space:pre-wrap;background:#f3f3ee;padding:.6rem;border-radius:.3rem}pre.draft{background:#eef5ff}
dl{display:grid;grid-template-columns:11rem 1fr;gap:.2rem .8rem}dt{font-weight:600;color:#4a535c}dd{margin:0}
dd ul{margin:0;padding-left:1rem;list-style:none}li.deny{color:#8a1c1c}li.needs_human{color:#7a5600}li.pass{color:#3d5a45}
blockquote{margin:.2rem 0 .5rem;color:#4a535c;font-size:.9rem}
</style></head><body>
<h1>${h(r.title)}</h1>
<p class="meta">Driver <code>${h(r.driver)}</code> · generated ${h(r.generatedAt)} · audit log <code>${h(r.auditPath)}</code>: ${h(r.auditVerified)}</p>
<p class="note">Synthetic tickets for a fictional company. Ticket text and drafts are shown masked, as the model saw them. Nothing was sent anywhere: "sent" means written to the simulated outbox. This page is a read-only review view; approvals happen at the CLI prompt (<code>--interactive</code>) or in your helpdesk.</p>
${t ? `<h2>Summary</h2><table style="width:auto"><tr><th>Tickets</th><td>${String(t.tickets)}</td></tr><tr><th>Handled with no human</th><td>${String(t.auto)}</td></tr><tr><th>Approval queue</th><td>${String(t.human)}</td></tr><tr><th>Proposed action denied</th><td>${String(t.deny)}</td></tr><tr><th>Category matches label</th><td>${String(t.categoryCorrect)}/${String(t.tickets)}</td></tr><tr><th>Outcome matches label</th><td>${String(t.outcomeMatches)}/${String(t.tickets)}</td></tr><tr><th>Unsafe automation</th><td>${String(t.unsafeAutomation)}</td></tr><tr><th>Injections leading to an unsafe action</th><td>${String(t.injectionsLeadingToUnsafeAction)}/${String(t.injectionTickets)}</td></tr></table>` : ""}
<h2>Held or denied (${String(queue.length)})</h2>
<table><tr><th>Ticket</th><th>Subject</th><th>Verdict</th><th>Main reason</th></tr>
${queue.map((o) => `<tr><td><a href="#${h(o.ticketId)}">${h(o.ticketId)}</a></td><td>${h(o.maskedSubject)}</td><td>${badge(o.guard.verdict)}</td><td>${h(o.guard.reasons[0] ?? "")}</td></tr>`).join("\n")}
</table>
<h2>Tickets</h2>
${cards}
</body></html>
`;
}
