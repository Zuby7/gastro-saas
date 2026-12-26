import type Stripe from "stripe";

/**
 * Issue #254: restaurant data the app already has, passed to Stripe at account
 * creation so the hosted form asks for less. Every value is optional; anything
 * missing or invalid is left out, the owner can enter it at Stripe.
 */
export interface PrefillSource {
  tenantName?: string | null;
  slug?: string | null;
  displayName?: string | null;
  contactEmail?: string | null;
  phone?: string | null;
  appUrl?: string | null;
}

export type AccountPrefill = Pick<
  Stripe.AccountCreateParams,
  "business_profile" | "default_currency" | "settings"
>;

const TRANSLITERATIONS: Record<string, string> = {
  ä: "ae",
  ö: "oe",
  ü: "ue",
  Ä: "Ae",
  Ö: "Oe",
  Ü: "Ue",
  ß: "ss",
};

/** Stripe: 5 to 22 Latin characters, at least one letter, none of < > \ ' " * */
export function toStatementDescriptor(name: string): string | undefined {
  const cleaned = name
    .replace(/[äöüÄÖÜß]/g, (char) => TRANSLITERATIONS[char] ?? char)
    .normalize("NFKD")
    .replace(/[^\x20-\x7e]/g, "")
    .replace(/[<>\\'"*]/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 22)
    .trim();
  return cleaned.length >= 5 && /[a-z]/i.test(cleaned) ? cleaned : undefined;
}

function publicMenuUrl(appUrl: string | null | undefined, slug: string | null | undefined) {
  if (!appUrl || !slug || !/^[a-z0-9-]+$/i.test(slug)) return undefined;
  let url: URL;
  try {
    url = new URL(appUrl);
  } catch {
    return undefined;
  }
  const host = url.hostname.toLowerCase();
  const isPublicName =
    host.includes(".") &&
    !host.includes(":") &&
    !/^[\d.]+$/.test(host) &&
    !/\.(local|localhost|internal|test|invalid|lan)\.?$/.test(host);
  return url.protocol === "https:" && isPublicName ? `${url.origin}/r/${slug}` : undefined;
}

function supportPhone(phone: string | null | undefined): string | undefined {
  const compact = (phone ?? "").replace(/\(0\)/g, "").replace(/[\s()/.-]/g, "");
  // All accounts are German (country "DE"), so a national number gets +49.
  const international = compact.replace(/^00/, "+").replace(/^0/, "+49");
  return /^\+[1-9]\d{6,14}$/.test(international) ? international : undefined;
}

export function buildAccountPrefill(source: PrefillSource): AccountPrefill {
  const name = (source.displayName?.trim() || source.tenantName?.trim() || "").slice(0, 100);
  const email = source.contactEmail?.trim();
  const url = publicMenuUrl(source.appUrl, source.slug);
  const phone = supportPhone(source.phone);
  const descriptor = toStatementDescriptor(name);

  return {
    business_profile: {
      mcc: "5812",
      product_description: name
        ? `Online-Bestellungen von Speisen und Getränken bei ${name}`
        : "Online-Bestellungen von Speisen und Getränken",
      ...(name && { name }),
      ...(url && { url }),
      ...(email && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) && { support_email: email }),
      ...(phone && { support_phone: phone }),
    },
    default_currency: "eur",
    ...(descriptor && { settings: { payments: { statement_descriptor: descriptor } } }),
  };
}
