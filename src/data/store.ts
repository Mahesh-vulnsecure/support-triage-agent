import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { LabelFileSchema, TicketSchema, type Label, type Ticket } from "../domain/types.js";

/** Repository root, found relative to this file (works from src/ under tsx and from dist/). */
export const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
export const FIXTURES_DIR = join(REPO_ROOT, "fixtures");
export const HELP_CENTRE_URL = "https://help.pebblebook.example/articles";

export interface Passage {
  /** e.g. "KB-02.1": article id, then the section number (1-based). */
  id: string;
  articleId: string;
  articleTitle: string;
  heading: string;
  text: string;
  url: string;
}

export interface Article {
  id: string;
  title: string;
  url: string;
  passages: Passage[];
}

/** Parses a help-centre article: "# Title", then one passage per "## Heading" section. */
export function parseArticle(id: string, markdown: string): Article {
  const lines = markdown.split(/\r?\n/);
  const title = (lines.find((l) => l.startsWith("# ")) ?? `# ${id}`).slice(2).trim();
  const url = `${HELP_CENTRE_URL}/${id}`;
  const passages: Passage[] = [];
  let heading: string | undefined;
  let buf: string[] = [];
  const flush = () => {
    if (heading !== undefined) {
      passages.push({
        id: `${id}.${String(passages.length + 1)}`,
        articleId: id,
        articleTitle: title,
        heading,
        text: buf.join(" ").replace(/\s+/g, " ").trim(),
        url,
      });
    }
    buf = [];
  };
  for (const line of lines) {
    if (line.startsWith("## ")) {
      flush();
      heading = line.slice(3).trim();
    } else if (!line.startsWith("# ")) {
      buf.push(line);
    }
  }
  flush();
  return { id, title, url, passages };
}

export function loadHelpCentre(dir: string = join(FIXTURES_DIR, "help-centre")): Article[] {
  return readdirSync(dir)
    .filter((f) => f.endsWith(".md"))
    .sort()
    .map((f) => parseArticle(f.replace(/\.md$/, ""), readFileSync(join(dir, f), "utf8")));
}

export function loadTickets(file: string = join(FIXTURES_DIR, "tickets.json")): Ticket[] {
  return z.array(TicketSchema).parse(JSON.parse(readFileSync(file, "utf8")));
}

export function loadLabels(file: string = join(FIXTURES_DIR, "labels.json")): Map<string, Label> {
  const parsed = LabelFileSchema.parse(JSON.parse(readFileSync(file, "utf8")));
  return new Map(parsed.labels.map((l) => [l.ticketId, l]));
}
