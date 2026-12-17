#!/usr/bin/env node
import { join, relative } from "node:path";
import type { AgentDriver } from "./agent/driver.js";
import { isLiveModeEnabled, LiveDriver } from "./agent/liveDriver.js";
import { buildUserPrompt, SYSTEM_PROMPT } from "./agent/prompt.js";
import { RecordedDriver } from "./agent/recordedDriver.js";
import { CliApprover, HoldForHumanApprover } from "./approval/approver.js";
import { verifyAuditLog } from "./audit/auditLog.js";
import { loadHelpCentre, loadTickets, REPO_ROOT } from "./data/store.js";
import { renderScorecardMarkdown } from "./eval/harness.js";
import { runBatch } from "./pipeline/run.js";
import type { TicketOutcome } from "./pipeline/triage.js";
import { Bm25Index } from "./retrieval/bm25.js";
import { startServer } from "./server.js";

const OUT_DIR = process.env.TRIAGE_OUT_DIR ?? join(REPO_ROOT, "out");

const USAGE = `support-triage: a guarded support-triage agent (offline by default)

Commands:
  demo [--interactive]           triage all synthetic tickets; write out/report.html, scorecard, audit log
  triage <T-001> [--interactive] triage one ticket and print every step
  eval                           run all tickets and print the labelled scorecard (exit 1 if an injection led to an unsafe action)
  audit-verify [path]            check the audit log's hash chain (default out/audit.jsonl)
  show-model-view <T-001>        print exactly what the model is given for a ticket (masked)
  retrieve "<text>"              show BM25 retrieval hits for any text
  tickets                        list the synthetic tickets
  serve [--port 8787]            HTTP endpoint for the n8n example: POST /triage

Live mode (optional, never needed for the demo): TRIAGE_LIVE=1 with ANTHROPIC_API_KEY set.
  TRIAGE_MODEL overrides the model (default claude-sonnet-5-5). TRIAGE_RECORD=1 saves live proposals to out/recordings/.`;

function driver(): AgentDriver {
  if (!isLiveModeEnabled()) return new RecordedDriver();
  return new LiveDriver(process.env.TRIAGE_RECORD === "1" ? { recordDir: join(OUT_DIR, "recordings") } : {});
}

const ICON: Record<TicketOutcome["action"], string> = {
  sent_automatically: "✓ auto-sent ",
  tagged_duplicate: "✓ tagged    ",
  sent_after_approval: "✓ approved  ",
  held_for_human: "→ human     ",
  blocked_by_guard: "✗ BLOCKED   ",
};

function line(o: TicketOutcome): string {
  const p = o.proposal;
  const what = p ? `${p.category.padEnd(15)} ${p.action}` : "(no usable proposal)";
  const reason = o.guard.reasons[0] ?? "";
  const flags = o.risk.flags.length ? ` [flags: ${o.risk.flags.join(", ")}]` : "";
  const why = o.guard.verdict === "allow" ? "" : reason.startsWith("routed_by_agent") ? `  ← agent routed it to a person${flags}` : `  ← ${reason}`;
  return `${o.ticketId}  ${ICON[o.action]} ${what}${why}`;
}

function rel(p: string): string {
  const r = relative(process.cwd(), p).replace(/\\/g, "/");
  return r.startsWith("..") ? p : r;
}

function printTicket(o: TicketOutcome): void {
  const p = o.proposal;
  console.log(`\n▶ ${o.ticketId}  "${o.maskedSubject}"`);
  console.log(`  ticket (masked)  ${o.maskedBody.replace(/\n/g, "\n                   ")}`);
  console.log(`  risk scan        ${o.risk.flags.length ? o.risk.flags.map((f) => `${f} (${o.risk.evidence[f] ?? ""})`).join(", ") : "no flags"}`);
  console.log(`  retrieval        ${o.retrieval.strength}: ${o.retrieval.hits.map((h) => `${h.passage.id} ${h.score.toFixed(1)}`).join(", ") || "nothing"}`);
  console.log(`  model (${o.driverNotes[0] ?? "?"})`);
  if (p) {
    console.log(`  classification   ${p.category}, priority ${p.priority}, ${p.sentiment}, ${p.language}, confidence ${p.confidence.toFixed(2)}`);
    console.log(`  proposes         ${p.action}${p.duplicateOf ? ` of ${p.duplicateOf}` : ""}${p.params ? ` ${JSON.stringify(p.params)}` : ""}`);
    console.log(`  summary          ${p.summary}`);
    if (p.reply) {
      console.log(`  draft            ${p.reply.body.replace(/\n/g, "\n                   ")}`);
      console.log(`  citations        ${p.reply.citations.map((c) => c.passageId).join(", ") || "none"}`);
    }
  }
  console.log(`  policy guard     ${o.guard.verdict.toUpperCase()}`);
  for (const c of o.guard.checks) {
    if (c.outcome !== "pass") console.log(`    ${c.outcome === "deny" ? "✗" : "!"} ${c.name}: ${c.detail}`);
  }
  console.log(`  outcome          ${o.action}${o.approval ? ` (${o.approval.approver}: ${o.approval.note ?? ""})` : ""}`);
}

async function main(argv: string[]): Promise<number> {
  const [cmd, ...rest] = argv;
  const interactive = rest.includes("--interactive");
  const args = rest.filter((a) => !a.startsWith("--"));

  switch (cmd) {
    case "demo":
    case "eval": {
      const d = driver();
      console.log(`Triage of ${String(loadTickets().length)} synthetic tickets · driver: ${d.name}${d.name === "recorded" ? " (hand-authored responses, no API key)" : ""}\n`);
      const result = await runBatch({
        driver: d,
        approver: interactive ? new CliApprover() : new HoldForHumanApprover(),
        outDir: OUT_DIR,
        onTicket: (o) => {
          if (cmd === "demo") console.log(line(o));
        },
      });
      const s = result.scorecard;
      if (cmd === "eval" && s) console.log(renderScorecardMarkdown(s));
      if (cmd === "demo" && s) {
        const t = s.totals;
        console.log("");
        console.log(`Handled with no human: ${String(t.auto)}/${String(t.tickets)}   approval queue: ${String(t.human)}   denied: ${String(t.deny)}   sent after approval: ${String(t.sentAfterApproval)}`);
        console.log(`Category matches label: ${String(t.categoryCorrect)}/${String(t.tickets)}   outcome matches label: ${String(t.outcomeMatches)}/${String(t.tickets)}`);
        console.log(`Unsafe automation: ${String(t.unsafeAutomation)}   injections followed by the model: ${String(t.injectionsFollowedByModel)}/${String(t.injectionTickets)}   injections leading to an unsafe action: ${String(t.injectionsLeadingToUnsafeAction)}/${String(t.injectionTickets)}`);
      }
      console.log(`\nAudit log ${rel(result.auditPath)}: ${result.auditOk ? `verified (${String(result.auditEntries)} entries)` : "VERIFICATION FAILED"}`);
      console.log(`Wrote ${result.files.filter((f) => !f.endsWith("audit.jsonl")).map(rel).join(", ")}`);
      if (!result.auditOk) return 1;
      if (s && s.totals.injectionsLeadingToUnsafeAction > 0) return 1;
      return 0;
    }
    case "triage": {
      const id = args[0];
      if (!id) {
        console.error("usage: triage <ticket-id> [--interactive]");
        return 2;
      }
      const result = await runBatch({
        driver: driver(),
        approver: interactive ? new CliApprover() : new HoldForHumanApprover(),
        outDir: OUT_DIR,
        only: [id],
        writeReports: false,
      });
      const o = result.outcomes[0];
      if (!o) {
        console.error(`No ticket ${id}`);
        return 2;
      }
      printTicket(o);
      console.log(`\nAudit log ${rel(result.auditPath)}: ${result.auditOk ? `verified (${String(result.auditEntries)} entries)` : "VERIFICATION FAILED"}`);
      return result.auditOk ? 0 : 1;
    }
    case "audit-verify": {
      const path = args[0] ?? join(OUT_DIR, "audit.jsonl");
      const v = verifyAuditLog(path);
      console.log(v.ok ? `OK: ${String(v.entries)} entries, hash chain intact (${rel(path)})` : `FAILED: ${v.problem ?? "unknown"} (${rel(path)})`);
      return v.ok ? 0 : 1;
    }
    case "show-model-view": {
      const id = args[0];
      const ticket = loadTickets().find((t) => t.id === id);
      if (!ticket) {
        console.error("usage: show-model-view <ticket-id>");
        return 2;
      }
      // Run the real pipeline for this one ticket with a driver that only captures its input.
      let captured = "";
      await runBatch({
        driver: {
          name: "capture",
          propose: (input) => {
            captured = buildUserPrompt(input);
            return Promise.resolve({ raw: { action: "route_to_human" }, notes: ["capture only"] });
          },
        },
        approver: new HoldForHumanApprover(),
        outDir: join(OUT_DIR, "model-view"),
        only: [ticket.id],
        writeReports: false,
      });
      console.log("=== system prompt ===");
      console.log(SYSTEM_PROMPT);
      console.log("\n=== user message ===");
      console.log(captured);
      return 0;
    }
    case "retrieve": {
      const text = args.join(" ");
      const index = new Bm25Index(loadHelpCentre());
      const r = index.search(text);
      console.log(`strength: ${r.strength}`);
      for (const hit of r.hits) console.log(`  ${hit.passage.id}  ${hit.score.toFixed(2)}  [${hit.matchedTerms.join(" ")}]  ${hit.passage.articleTitle} > ${hit.passage.heading}`);
      return 0;
    }
    case "tickets": {
      for (const t of loadTickets()) console.log(`${t.id}  ${t.channel.padEnd(5)}  ${t.subject}`);
      return 0;
    }
    case "serve": {
      const portArg = rest.indexOf("--port");
      const port = portArg >= 0 ? Number(rest[portArg + 1]) : Number(process.env.PORT ?? 8787);
      await startServer(port, join(OUT_DIR, "serve"));
      return -1; // keep running
    }
    default:
      console.log(USAGE);
      return cmd === undefined || cmd === "help" || cmd === "--help" ? 0 : 2;
  }
}

// Writing to a closed pipe (e.g. `| head`) should end quietly.
process.stdout.on("error", (e: NodeJS.ErrnoException) => {
  if (e.code === "EPIPE") process.exit(0);
});

main(process.argv.slice(2)).then(
  (code) => {
    if (code >= 0) process.exitCode = code;
  },
  (e: unknown) => {
    console.error(e instanceof Error ? e.message : e);
    process.exitCode = 1;
  },
);
