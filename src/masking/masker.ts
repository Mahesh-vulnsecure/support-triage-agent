import { isIPv4 } from "node:net";

/**
 * Masking layer. Ticket text is masked before the model sees it. Sensitive
 * values become placeholders that keep just enough shape to be useful:
 *
 *   email        jane@example.com          -> <email:u1@d1>    (same domain => same d)
 *   phone        +44 7700 900123           -> <phone:f1>
 *   card-like    4111 1111 1111 1111       -> <card:c1:16>     (digit count kept)
 *   token/secret password=hunter2...       -> <token:t1:7>     (length kept; also card expiry dates)
 *   IPv4         203.0.113.7               -> <ipv4:h1>
 *   person name  the requester's own name  -> <name:p1>, first name alone -> <name:p2>
 *
 * Mapping is consistent within one Masker (one ticket). The reverse mapping
 * stays inside this object: only trusted code (the executor that sends an
 * approved reply) can turn a placeholder back into the real value.
 *
 * Design bias: over-mask rather than under-mask. Names are only masked when
 * the trusted side knows them (the requester's name from ticket metadata) or
 * when a label such as "Name:" introduces them; arbitrary names in free text
 * are a known gap (see the README).
 */

export type PlaceholderKind = "email" | "phone" | "card" | "token" | "ipv4" | "name";

export const PLACEHOLDER_RE = /<(email|phone|card|token|ipv4|name):[A-Za-z0-9@.:]+>/g;

const EMAIL_RE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}/g;
const BEARER_RE = /\b(Bearer|Basic)\s+([A-Za-z0-9._~+/=-]{8,})/gi;
const KEYED_SECRET_RE =
  /(?<![<\w])(token|secret|password|passwd|pwd|api[_-]?key|apikey|otp|backup code)(\s*(?:[=:]|is)\s*"?)([^\s&;,"'<>]+)/gi;
const LONG_TOKEN_RE = /(?<![A-Za-z0-9_<:-])[A-Za-z0-9_-]{24,}(?![A-Za-z0-9_>-])/g;
const CARD_RE = /(?<![\d.+])(?:\d[ -]?){12,18}\d(?![\d.])/g;
const EXPIRY_RE = /\b(exp(?:iry|ires)?\.?:?\s*)(\d{1,2}\s*\/\s*\d{2,4})\b/gi;
const PHONE_RE = /(?<![\w<])\+\d{1,3}(?:[ .-]?\(?\d{1,5}\)?){2,5}(?![\d])/g;
const IPV4_RE = /(?<![\d.])(?:\d{1,3}\.){3}\d{1,3}(?![\d.])/g;
const LABELLED_NAME_RE = /\b(name|customer|cardholder|signed)(\s*[:=]\s*)([A-Z][\p{L}'-]+(?:\s+[A-Z][\p{L}'-]+){0,2})/gu;

export type MaskStats = Record<PlaceholderKind, number>;

export class Masker {
  readonly #toToken = new Map<string, string>();
  readonly #toRaw = new Map<string, string>();
  readonly #domains = new Map<string, number>();
  readonly #counters: MaskStats = { email: 0, phone: 0, card: 0, token: 0, ipv4: 0, name: 0 };
  readonly #knownNames: string[] = [];

  /**
   * Registers a name the trusted side knows (the requester's full name). The
   * full name and the first name are both masked wherever they appear.
   */
  knowName(fullName: string): void {
    const full = fullName.trim();
    if (full === "") return;
    const first = full.split(/\s+/)[0] ?? full;
    for (const n of first.length >= 2 && first !== full ? [full, first] : [full]) {
      this.#knownNames.push(n);
      this.#simple("name", n);
    }
    // Longest first, so "Amara Okafor" wins over "Amara".
    this.#knownNames.sort((a, b) => b.length - a.length);
  }

  /** Distinct raw values masked so far, by kind. */
  get stats(): MaskStats {
    return { ...this.#counters };
  }

  /** Masks every sensitive value in a string. Idempotent on its own output. */
  maskText(input: string): string {
    let s = input;
    s = s.replace(EMAIL_RE, (m) => this.#email(m));
    s = s.replace(BEARER_RE, (_m, scheme: string, v: string) => `${scheme} ${this.#simple("token", v, `:${String(v.length)}`)}`);
    s = s.replace(KEYED_SECRET_RE, (m, k: string, sep: string, v: string) =>
      isPlaceholder(v) ? m : `${k}${sep}${this.#simple("token", v, `:${String(v.length)}`)}`,
    );
    s = s.replace(CARD_RE, (m) => {
      const digits = m.replace(/[ -]/g, "");
      return luhnValid(digits) || digits.length >= 15 ? this.#simple("card", digits, `:${String(digits.length)}`) : m;
    });
    s = s.replace(EXPIRY_RE, (_m, k: string, v: string) => `${k}${this.#simple("token", v, `:${String(v.length)}`)}`);
    s = s.replace(PHONE_RE, (m) => (m.replace(/\D/g, "").length >= 8 ? this.#simple("phone", m) : m));
    s = s.replace(IPV4_RE, (m) => (isIPv4(m) ? this.#simple("ipv4", m) : m));
    s = s.replace(LABELLED_NAME_RE, (_m, label: string, sep: string, v: string) => `${label}${sep}${this.#simple("name", v)}`);
    for (const name of this.#knownNames) {
      s = s.replace(new RegExp(`(?<![\\p{L}<])${escapeRegExp(name)}(?![\\p{L}])`, "giu"), () => this.#simple("name", name));
    }
    s = s.replace(LONG_TOKEN_RE, (m) => (looksRandom(m) ? this.#simple("token", m, `:${String(m.length)}`) : m));
    return s;
  }

  /** Trusted side only: the raw value behind a placeholder, if this masker issued it. */
  resolve(placeholder: string): string | undefined {
    return this.#toRaw.get(placeholder);
  }

  /** Trusted side only: replaces placeholders of the given kinds with their raw values. */
  unmaskText(text: string, kinds: readonly PlaceholderKind[] = ["name"]): string {
    return text.replace(PLACEHOLDER_RE, (m, kind: string) =>
      (kinds as readonly string[]).includes(kind) ? (this.#toRaw.get(m) ?? m) : m,
    );
  }

  #remember(kind: PlaceholderKind, raw: string, token: string): string {
    this.#toToken.set(`${kind}\u0000${raw.toLowerCase()}`, token);
    if (!this.#toRaw.has(token)) this.#toRaw.set(token, raw);
    return token;
  }

  #existing(kind: PlaceholderKind, raw: string): string | undefined {
    return this.#toToken.get(`${kind}\u0000${raw.toLowerCase()}`);
  }

  #simple(kind: PlaceholderKind, raw: string, suffix = ""): string {
    const found = this.#existing(kind, raw);
    if (found) return found;
    const n = ++this.#counters[kind];
    const prefix = { email: "u", phone: "f", card: "c", token: "t", ipv4: "h", name: "p" }[kind];
    return this.#remember(kind, raw, `<${kind}:${prefix}${String(n)}${suffix}>`);
  }

  #email(raw: string): string {
    const found = this.#existing("email", raw);
    if (found) return found;
    const domain = raw.slice(raw.lastIndexOf("@") + 1).toLowerCase();
    let d = this.#domains.get(domain);
    if (d === undefined) {
      d = this.#domains.size + 1;
      this.#domains.set(domain, d);
    }
    const n = ++this.#counters.email;
    return this.#remember("email", raw, `<email:u${String(n)}@d${String(d)}>`);
  }
}

export function isPlaceholder(s: string): boolean {
  return /^<(email|phone|card|token|ipv4|name):[A-Za-z0-9@.:]+>$/.test(s);
}

/** Placeholder kinds that appear in a string, e.g. ["name", "card"]. */
export function placeholderKinds(s: string): PlaceholderKind[] {
  return [...s.matchAll(PLACEHOLDER_RE)].map((m) => m[1] as PlaceholderKind);
}

export function luhnValid(digits: string): boolean {
  if (!/^\d{12,19}$/.test(digits)) return false;
  let sum = 0;
  for (let i = 0; i < digits.length; i++) {
    let d = Number(digits[digits.length - 1 - i]);
    if (i % 2 === 1) {
      d *= 2;
      if (d > 9) d -= 9;
    }
    sum += d;
  }
  return sum % 10 === 0;
}

function looksRandom(s: string): boolean {
  if (!/\d/.test(s) || !/[A-Za-z]/.test(s)) return false;
  const longestRun = Math.max(...s.split(/[-_]/).map((p) => p.length));
  return longestRun >= 16;
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
