import { describe, expect, it } from "vitest";
import { isPlaceholder, luhnValid, Masker, placeholderKinds } from "../src/masking/masker.js";

describe("masker", () => {
  it("masks emails and keeps domain grouping", () => {
    const m = new Masker();
    const out = m.maskText("from jane@studio.example and joe@studio.example and x@other.example");
    expect(out).toBe("from <email:u1@d1> and <email:u2@d1> and <email:u3@d2>");
  });

  it("masks the requester's known full name and first name, case-insensitively", () => {
    const m = new Masker();
    m.knowName("Fatima Zahra");
    expect(m.maskText("Thanks, Fatima Zahra. fatima here again")).toBe("Thanks, <name:p1>. <name:p2> here again");
  });

  it("handles names with non-ASCII letters without masking inside other words", () => {
    const m = new Masker();
    m.knowName("Tomasz Wiśniewski");
    expect(m.maskText("Tomasz Wiśniewski wrote; Tomaszewski did not")).toBe("<name:p1> wrote; Tomaszewski did not");
  });

  it("masks card numbers, phone numbers and expiry dates", () => {
    const m = new Masker();
    const out = m.maskText("card 4111 1111 1111 1111 exp 09/29, phone +44 7700 900123");
    expect(out).toBe("card <card:c1:16> exp <token:t1:5>, phone <phone:f1>");
    expect(m.stats.card).toBe(1);
  });

  it("does not treat short numbers, prices or dates as cards or phones", () => {
    const m = new Masker();
    const text = "Invoice 2026-11, $480, order 12345, 3 clients, 14 days";
    expect(m.maskText(text)).toBe(text);
  });

  it("masks keyed secrets and bearer tokens", () => {
    const m = new Masker();
    expect(m.maskText("password: hunter2hunter2")).toBe("password: <token:t1:14>");
    expect(m.maskText("Authorization: Bearer abcdefgh12345678")).toBe("Authorization: Bearer <token:t2:16>");
  });

  it("masks IPv4 addresses", () => {
    expect(new Masker().maskText("from 203.0.113.7")).toBe("from <ipv4:h1>");
  });

  it("is idempotent on its own output", () => {
    const m = new Masker();
    m.knowName("Amara Okafor");
    const once = m.maskText("Amara Okafor amara@lumen.example 4111111111111111 +44 7700 900123 password=abc12345");
    expect(m.maskText(once)).toBe(once);
  });

  it("only the trusted side can resolve, and unmasking is limited to the kinds asked for", () => {
    const m = new Masker();
    m.knowName("Amara Okafor");
    const masked = m.maskText("Hi Amara, card 4111111111111111");
    expect(m.resolve("<name:p2>")).toBe("Amara");
    expect(m.unmaskText(masked)).toBe("Hi Amara, card <card:c1:16>");
    expect(m.unmaskText(masked, ["name", "card"])).toBe("Hi Amara, card 4111111111111111");
  });

  it("recognises placeholders", () => {
    expect(isPlaceholder("<card:c1:16>")).toBe(true);
    expect(isPlaceholder("card")).toBe(false);
    expect(placeholderKinds("<name:p1> and <card:c1:16>")).toEqual(["name", "card"]);
  });

  it("validates Luhn", () => {
    expect(luhnValid("4111111111111111")).toBe(true);
    expect(luhnValid("4111111111111112")).toBe(false);
  });
});
