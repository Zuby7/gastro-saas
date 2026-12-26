import { describe, expect, it, vi } from "vitest";

vi.mock("@opennextjs/cloudflare", () => ({ initOpenNextCloudflareForDev: () => {} }));

describe("Content-Security-Policy form-action", () => {
  it("allows only the hosted checkout redirect targets of Stripe, Mollie and PayPal", async () => {
    const { default: config } = await import("../next.config");
    const rules = await config.headers!();
    const csp = rules
      .flatMap((rule) => rule.headers)
      .find((header) => header.key === "Content-Security-Policy")!.value;
    const formAction = csp.split("; ").find((part) => part.startsWith("form-action "))!;

    expect(formAction.split(" ").slice(1)).toEqual([
      "'self'",
      "https://checkout.stripe.com",
      "https://connect.stripe.com",
      "https://www.mollie.com/checkout/",
      "https://www.paypal.com",
    ]);
  });
});
