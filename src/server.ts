import { createServer, type IncomingMessage, type Server } from "node:http";
import { join } from "node:path";
import type { AgentDriver } from "./agent/driver.js";
import { isLiveModeEnabled, LiveDriver } from "./agent/liveDriver.js";
import { hasRecording, NoModelDriver, RecordedDriver } from "./agent/recordedDriver.js";
import { HoldForHumanApprover } from "./approval/approver.js";
import { AuditLog } from "./audit/auditLog.js";
import { loadHelpCentre, loadTickets } from "./data/store.js";
import { TicketSchema, type Ticket } from "./domain/types.js";
import { SimulatedExecutor } from "./pipeline/executor.js";
import { triageTicket } from "./pipeline/triage.js";
import { Bm25Index } from "./retrieval/bm25.js";

/**
 * A thin HTTP endpoint so a workflow tool (the n8n example in docs/) can call
 * the triage pipeline: POST /triage with a ticket, get back the guard's
 * decision and the masked draft. It never contacts a helpdesk itself; the
 * caller decides what to do with an `allow`, and must queue everything else.
 *
 * Model choice per request: live mode if TRIAGE_LIVE=1; otherwise the
 * recorded response if the ticket id has one; otherwise no model (route to
 * a human with the retrieved passages). Binds to 127.0.0.1 unless HOST is set.
 */

const MAX_BODY = 64 * 1024;

async function readJson(req: IncomingMessage): Promise<unknown> {
  let size = 0;
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    const b = chunk as Buffer;
    size += b.length;
    if (size > MAX_BODY) throw new Error("body too large");
    chunks.push(b);
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown;
}

export function createTriageServer(outDir: string): Server {
  const index = new Bm25Index(loadHelpCentre());
  const audit = new AuditLog(join(outDir, "audit.jsonl"));
  const executor = new SimulatedExecutor(join(outDir, "outbox.jsonl"));
  const fixtures = loadTickets();
  const seen: Ticket[] = [...fixtures];
  const live = isLiveModeEnabled() ? new LiveDriver() : undefined;

  return createServer((req, res) => {
    const send = (status: number, body: unknown) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(`${JSON.stringify(body, null, 2)}\n`);
    };
    if (req.method === "GET" && req.url === "/health") {
      send(200, { ok: true, mode: live ? live.name : "offline" });
      return;
    }
    if (req.method !== "POST" || req.url !== "/triage") {
      send(404, { error: "POST /triage or GET /health" });
      return;
    }
    readJson(req)
      .then(async (body) => {
        const parsed = TicketSchema.safeParse((body as { ticket?: unknown } | null)?.ticket ?? body);
        if (!parsed.success) {
          send(400, { error: "invalid ticket", issues: parsed.error.issues.map((i) => `${i.path.join(".")} ${i.message}`) });
          return;
        }
        const ticket = parsed.data;
        const fixture = fixtures.find((t) => t.id === ticket.id);
        const isFixture = fixture?.body === ticket.body;
        const driver: AgentDriver = live ?? (isFixture && hasRecording(ticket.id) ? new RecordedDriver() : new NoModelDriver());
        if (!seen.some((t) => t.id === ticket.id)) seen.push(ticket);
        const o = await triageTicket(ticket, {
          driver,
          approver: new HoldForHumanApprover(),
          audit,
          executor,
          index,
          allTickets: seen,
          runId: `serve-${new Date().toISOString().replace(/[:.]/g, "-")}`,
        });
        send(200, {
          ticketId: o.ticketId,
          driver: driver.name,
          verdict: o.guard.verdict,
          reasons: o.guard.reasons,
          /** allow: the caller may post the reply or tag. Anything else: queue for a person. */
          approvalRequired: o.guard.verdict !== "allow",
          category: o.proposal?.category ?? null,
          priority: o.proposal?.priority ?? null,
          action: o.proposal?.action ?? null,
          duplicateOf: o.proposal?.duplicateOf ?? null,
          draftMasked: o.proposal?.reply?.body ?? null,
          /** The draft with the customer's name filled in: what a helpdesk would post. */
          draft: o.draftForSending ?? null,
          citations: (o.proposal?.reply?.citations ?? []).map((c) => {
            const p = index.passage(c.passageId);
            return { passageId: c.passageId, url: p?.url ?? null, heading: p?.heading ?? null };
          }),
          summaryForReviewer: o.proposal?.summary ?? null,
          riskFlags: o.risk.flags,
        });
      })
      .catch((e: unknown) => {
        send(400, { error: e instanceof Error ? e.message : String(e) });
      });
  });
}

export function startServer(port: number, outDir: string): Promise<Server> {
  const host = process.env.HOST ?? "127.0.0.1";
  const server = createTriageServer(outDir);
  return new Promise((resolve) => {
    server.listen(port, host, () => {
      console.log(`support-triage listening on http://${host}:${String(port)}  (POST /triage, GET /health)`);
      resolve(server);
    });
  });
}
