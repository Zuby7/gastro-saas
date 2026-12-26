import { describe, expect, it } from "vitest";
import { buildAccountPrefill, toStatementDescriptor } from "./prefill";

describe("toStatementDescriptor", () => {
  it.each([
    ["Bäckerei Müller", "Baeckerei Mueller"],
    ['Café "L\'Étoile" *1*', "Cafe LEtoile 1"],
    ["Ristorante Da Giuseppe e Figli", "Ristorante Da Giuseppe"],
  ])("sanitizes %s", (name, expected) => {
    expect(toStatementDescriptor(name)).toBe(expected);
  });

  it.each(["Zum", "12345 678", "北京饭店", ""])("omits the unusable name %s", (name) => {
    expect(toStatementDescriptor(name)).toBeUndefined();
  });
});

describe("buildAccountPrefill", () => {
  it("uses the restaurant's data and normalizes a German phone number", () => {
    expect(
      buildAccountPrefill({
        tenantName: "Mario GmbH",
        displayName: "Da Mario",
        slug: "da-mario",
        contactEmail: " info@example.com ",
        phone: "030 / 123 45-67",
        appUrl: "https://app.example.com",
      }),
    ).toEqual({
      business_profile: {
        mcc: "5812",
        product_description: "Online-Bestellungen von Speisen und Getränken bei Da Mario",
        name: "Da Mario",
        url: "https://app.example.com/r/da-mario",
        support_email: "info@example.com",
        support_phone: "+49301234567",
      },
      default_currency: "eur",
      settings: { payments: { statement_descriptor: "Da Mario" } },
    });
  });

  it.each([
    "http://app.example.com",
    "https://localhost:3000",
    "https://192.168.0.2",
    "https://[::1]",
    "https://shop.local",
    "not a url",
  ])("sends no url for %s", (appUrl) => {
    const prefill = buildAccountPrefill({ tenantName: "Da Mario", slug: "da-mario", appUrl });
    expect(prefill.business_profile).not.toHaveProperty("url");
  });

  it("omits missing and invalid values", () => {
    const prefill = buildAccountPrefill({ contactEmail: "nope", phone: "abc" });
    expect(Object.keys(prefill.business_profile!)).toEqual(["mcc", "product_description"]);
    expect(prefill).not.toHaveProperty("settings");
  });
});
