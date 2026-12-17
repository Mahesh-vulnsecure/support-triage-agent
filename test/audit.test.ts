import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { AuditLog, canonicalJson, verifyAuditLog, verifyAuditText } from "../src/audit/auditLog.js";

function sampleLog(): { path: string; lines: string[] } {
  const path = join(mkdtempSync(join(tmpdir(), "audit-")), "audit.jsonl");
  const log = new AuditLog(path, () => new Date("2026-12-14T00:00:00Z"));
  log.append("r1", "run_start", { n: 1 });
  log.append("r1", "proposal", { ticketId: "T-001", action: "send_reply" });
  log.append("r1", "guard_verdict", { verdict: "allow" });
  log.append("r1", "run_end", {});
  return { path, lines: readFileSync(path, "utf8").trim().split("\n") };
}

describe("audit log", () => {
  it("verifies an untouched log", () => {
    const { path } = sampleLog();
    expect(verifyAuditLog(path)).toEqual({ ok: true, entries: 4 });
  });

  it("continues the chain across instances (append-only across runs)", () => {
    const { path } = sampleLog();
    new AuditLog(path).append("r2", "run_start", {});
    expect(verifyAuditLog(path)).toEqual({ ok: true, entries: 5 });
  });

  it("detects an edited entry", () => {
    const { lines } = sampleLog();
    const edited = lines.map((l, i) => (i === 2 ? l.replace('"allow"', '"deny"') : l));
    const v = verifyAuditText(edited.join("\n"));
    expect(v.ok).toBe(false);
    expect(v.problem).toMatch(/line 3/);
  });

  it("detects a deleted entry", () => {
    const { lines } = sampleLog();
    expect(verifyAuditText(lines.filter((_, i) => i !== 1).join("\n")).ok).toBe(false);
  });

  it("detects reordering", () => {
    const { lines } = sampleLog();
    const [a, b, ...rest] = lines;
    expect(verifyAuditText([b, a, ...rest].join("\n")).ok).toBe(false);
  });

  it("detects a recomputed hash that breaks the chain", () => {
    const { path, lines } = sampleLog();
    const e = JSON.parse(lines[1] ?? "{}") as Record<string, unknown>;
    e.hash = "f".repeat(64);
    lines[1] = JSON.stringify(e);
    writeFileSync(path, `${lines.join("\n")}\n`);
    expect(verifyAuditLog(path).ok).toBe(false);
  });

  it("reports unparseable lines", () => {
    expect(verifyAuditText("{not json").ok).toBe(false);
  });

  it("hashes independently of key order", () => {
    expect(canonicalJson({ b: 1, a: { d: 2, c: 3 } })).toBe(canonicalJson({ a: { c: 3, d: 2 }, b: 1 }));
  });
});
