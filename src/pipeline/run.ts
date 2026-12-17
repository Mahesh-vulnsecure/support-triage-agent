import { mkdirSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import type { AgentDriver } from "../agent/driver.js";
import type { Approver } from "../approval/approver.js";
import { AuditLog, verifyAuditLog, type AuditSink } from "../audit/auditLog.js";
import { loadHelpCentre, loadLabels, loadTickets, REPO_ROOT } from "../data/store.js";
import type { Ticket } from "../domain/types.js";
import { buildScorecard, renderScorecardMarkdown, type Scorecard } from "../eval/harness.js";
import type { Policy } from "../guard/policy.js";
import { renderReportHtml, renderReportMarkdown } from "../report/report.js";
import { Bm25Index } from "../retrieval/bm25.js";
import { SimulatedExecutor } from "./executor.js";
import { triageTicket, type TicketOutcome } from "./triage.js";

export interface BatchOptions {
  driver: AgentDriver;
  approver: Approver;
  outDir: string;
  tickets?: readonly Ticket[];
  /** Only these ticket ids (all tickets are still used for duplicate detection). */
  only?: readonly string[];
  policy?: Policy;
  now?: () => Date;
  onTicket?: (o: TicketOutcome) => void;
  /** Write report.md, report.html and the scorecard (default true). Single-ticket commands turn it off. */
  writeReports?: boolean;
}

export interface BatchResult {
  runId: string;
  outcomes: TicketOutcome[];
  scorecard?: Scorecard;
  auditPath: string;
  auditOk: boolean;
  auditEntries: number;
  files: string[];
}

/** Runs a batch of tickets and writes the report, scorecard, outbox and audit log under outDir. */
export async function runBatch(o: BatchOptions): Promise<BatchResult> {
  const now = o.now ?? (() => new Date());
  mkdirSync(o.outDir, { recursive: true });
  const all = o.tickets ?? loadTickets();
  const selected = o.only ? all.filter((t) => o.only?.includes(t.id)) : all;
  const auditPath = join(o.outDir, "audit.jsonl");
  const audit: AuditSink = new AuditLog(auditPath, now);
  // The outbox is per run; the audit log is append-only across runs.
  const outboxPath = join(o.outDir, "outbox.jsonl");
  if (o.writeReports !== false) writeFileSync(outboxPath, "");
  const executor = new SimulatedExecutor(outboxPath);
  const index = new Bm25Index(loadHelpCentre());
  const runId = `run-${now().toISOString().replace(/[:.]/g, "-")}`;

  audit.append(runId, "run_start", { driver: o.driver.name, approver: o.approver.name, tickets: selected.map((t) => t.id) });
  const outcomes: TicketOutcome[] = [];
  for (const t of selected) {
    const outcome = await triageTicket(t, { driver: o.driver, approver: o.approver, audit, executor, index, allTickets: all, runId, ...(o.policy ? { policy: o.policy } : {}) });
    outcomes.push(outcome);
    o.onTicket?.(outcome);
  }

  const labels = loadLabels();
  const labelled = outcomes.every((x) => labels.has(x.ticketId));
  const scorecard = labelled ? buildScorecard(outcomes, labels, o.driver.name, now()) : undefined;
  audit.append(runId, "run_end", { tickets: outcomes.length, totals: scorecard?.totals ?? null });

  const verify = verifyAuditLog(auditPath);
  const auditVerified = verify.ok ? `verified, ${String(verify.entries)} entries` : `FAILED: ${verify.problem ?? "unknown"}`;
  const shownAuditPath = relative(REPO_ROOT, auditPath).replace(/\\/g, "/") || auditPath;
  const reportInput = {
    title: "Support triage run report",
    driver: o.driver.name,
    generatedAt: now().toISOString(),
    auditPath: shownAuditPath.startsWith("..") ? auditPath : shownAuditPath,
    auditVerified,
    outcomes,
    ...(scorecard ? { scorecard } : {}),
  };
  if (o.writeReports === false) {
    return { runId, outcomes, ...(scorecard ? { scorecard } : {}), auditPath, auditOk: verify.ok, auditEntries: verify.entries, files: [auditPath] };
  }
  const reportMd = join(o.outDir, "report.md");
  const reportHtml = join(o.outDir, "report.html");
  writeFileSync(reportMd, renderReportMarkdown(reportInput));
  writeFileSync(reportHtml, renderReportHtml(reportInput));
  const files = [reportMd, reportHtml];
  if (scorecard) {
    const md = join(o.outDir, `scorecard-${o.driver.name.replace(/[^a-z0-9-]/gi, "-")}.md`);
    const json = md.replace(/\.md$/, ".json");
    writeFileSync(md, renderScorecardMarkdown(scorecard));
    writeFileSync(json, `${JSON.stringify(scorecard, null, 2)}\n`);
    files.push(md, json);
  }
  files.push(join(o.outDir, "outbox.jsonl"), auditPath);
  return { runId, outcomes, ...(scorecard ? { scorecard } : {}), auditPath, auditOk: verify.ok, auditEntries: verify.entries, files };
}
