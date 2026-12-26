import { test, expect, type Page, type TestInfo } from "@playwright/test";

// These tests use the documented local fixtures in supabase/seed.sql only.
test.skip(process.env.GASTRO_LOCAL_DEMO !== "1", "Requires the local Supabase demo");
test.use({
  channel: process.env.PLAYWRIGHT_CHANNEL,
  trace: "off",
  deviceScaleFactor: process.env.GASTRO_SCREENSHOTS ? 2 : 1,
});
test.beforeEach(({ baseURL }) => {
  expect(new URL(baseURL!).hostname).toMatch(/^(127\.0\.0\.1|localhost)$/);
});
test.setTimeout(180000);

async function checkWidths(page: Page, info: TestInfo, widths = [320, 390, 768, 1041, 1440]) {
  const path = new URL(page.url()).pathname;
  await expect(page.locator("main")).toBeVisible();
  await page.evaluate(() => document.fonts.ready);
  for (const width of widths) {
    await page.setViewportSize({ width, height: 900 });
    const result = await page.evaluate(() => {
      const issues: string[] = [];
      if (document.documentElement.scrollWidth > innerWidth + 1)
        issues.push("page " + document.documentElement.scrollWidth);
      for (const el of document.querySelectorAll<HTMLElement>(
        "button, h1, h2, h3, input, select, textarea, .kitchen li, .kitchen section, main img, main a, main svg",
      )) {
        if (!el.offsetWidth || el.closest(".sr-only, .overflow-x-auto, [hidden]")) continue;
        const rect = el.getBoundingClientRect();
        if (
          rect.right > innerWidth + 1 ||
          rect.left < -1 ||
          (el.scrollWidth > el.clientWidth + 1 &&
            el.clientWidth > 0 &&
            !el.matches("input,textarea,select,svg"))
        ) {
          issues.push(
            el.tagName +
              " " +
              el.textContent?.trim().slice(0, 35) +
              " " +
              Math.round(rect.right) +
              " " +
              el.scrollWidth +
              "/" +
              el.clientWidth,
          );
        }
      }
      for (const el of document.querySelectorAll<HTMLElement>(
        ".kitchen-grid button, .kitchen-payment b",
      )) {
        if (el.clientHeight > 52) issues.push("wrapped " + el.textContent);
      }
      for (const el of document.querySelectorAll<HTMLElement>("main button,main a")) {
        if (el.textContent?.trim().match(/^(Zurück|Umbenennen|Abmelden)$/) && el.offsetHeight > 54)
          issues.push("wrapped " + el.textContent);
      }
      return issues.slice(0, 6);
    });
    expect.soft(result, path + " @ " + width).toEqual([]);
    if (process.env.GASTRO_SCREENSHOTS && [320, 1440].includes(width)) {
      const name =
        path.replaceAll("/", "_") +
        ((await page.locator("[data-layout=history]").count()) ? "-history" : "") +
        "-" +
        width +
        ".png";
      const board = page.locator(".kitchen");
      if (path === "/") await board.scrollIntoViewIfNeeded();
      await page.screenshot({
        path: info.outputPath(name),
        scale: "css",
        style: "nextjs-portal {display:none!important}",
      });
    }
  }
}

test("public demo, menu and checkout fit without charging", async ({ page }, info) => {
  await page.goto("/");
  await checkWidths(page, info);
  const demo = page.locator(".kitchen");
  await page.emulateMedia({ colorScheme: "dark" });
  await checkWidths(page, info, [360, 1280]);
  await page.emulateMedia({ colorScheme: "light" });
  await demo.getByRole("button", { name: /Mia Hoffmann: Annehmen/ }).click();
  await expect(
    demo.getByRole("button", { name: /Mia Hoffmann: Zubereitung starten/ }),
  ).toBeVisible();
  await demo.getByRole("button", { name: "Demo zurücksetzen" }).click();
  await expect(demo.getByRole("button", { name: /Mia Hoffmann: Annehmen/ })).toBeVisible();
  for (const path of ["/login", "/register", "/datenschutz", "/r/trattoria-da-mario"]) {
    await page.goto(path);
    await checkWidths(page, info);
  }
  await page.setViewportSize({ width: 390, height: 850 });
  await page.getByRole("button", { name: "Alle ablehnen" }).click();
  if (process.env.GASTRO_SCREENSHOTS) {
    const dish = page.getByRole("article").first();
    await dish.scrollIntoViewIfNeeded();
    await dish.locator("img").evaluate((image: HTMLImageElement) => image.decode());
    await dish.screenshot({
      path: info.outputPath("dish.png"),
      style: "nextjs-portal {display:none!important}",
    });
  }
  await page.getByRole("button", { name: /Bruschetta.*hinzufügen/ }).click();
  await page.getByRole("link", { name: "Warenkorb ansehen" }).click();
  await page.waitForURL("**/cart");
  await page.getByRole("button", { name: /Menge für Bruschetta.*erhöhen/ }).click();
  await expect(page.getByText(/13,00/).first()).toBeVisible();
  if (process.env.GASTRO_SCREENSHOTS) {
    await page.locator("main > div").screenshot({ path: info.outputPath("basket.png") });
  }
  await checkWidths(page, info);
  await page.getByRole("link", { name: "Zur Kasse" }).click();
  await page.waitForURL("**/checkout");
  await expect(page.getByText(/13,00/).first()).toBeVisible();
  if (process.env.GASTRO_SCREENSHOTS) {
    await page.setViewportSize({ width: 390, height: 900 });
    const last = (await page.locator("form textarea").first().boundingBox())!;
    await page.screenshot({
      path: info.outputPath("checkout.png"),
      clip: { x: 0, y: 0, width: 390, height: last.y + last.height + 24 },
    });
  }
  await checkWidths(page, info);
  await expect(page.getByText(/Bruschetta/).first()).toBeVisible();
});

test("staff pages fit with the desktop rail and the mobile menu", async ({ page }, info) => {
  await page.goto("/login");
  await page.getByLabel("E-Mail-Adresse").fill("owner@trattoria-demo.test");
  await page.getByLabel("Passwort").fill("DemoPasswort1234!");
  await page.getByRole("button", { name: "Anmelden" }).click();
  await page.waitForURL("**/account");
  await checkWidths(page, info);
  await page.goto("/account/orders");
  await expect(page.locator(".kitchen li").first()).toBeVisible();
  await checkWidths(page, info, [320, 390, 568, 768, 1024, 1041, 1280, 1366, 1440, 1920]);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.getByRole("button", { name: "Menü öffnen" }).click();
  await expect(page.getByRole("navigation", { name: "Konto-Navigation" })).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("navigation", { name: "Konto-Navigation" })).toBeHidden();
  await page.getByLabel("Bestellstatus").selectOption("preparing");
  await expect(page.locator(".kitchen-grid section")).toHaveCount(1);
  await page.getByRole("button", { name: /Verlauf/ }).click();
  await expect(page.getByRole("heading", { name: /Storniert/ })).toBeVisible();
  await checkWidths(page, info);
  await page
    .getByRole("link", { name: /Details und Erstattung/ })
    .first()
    .click();
  await page.waitForURL("**/orders/*");
  await checkWidths(page, info);
  for (const segment of [
    "menu",
    "menu/import",
    "payments",
    "analytics",
    "analytics/dishes",
    "analytics/trends",
    "reviews",
    "integrations",
    "privacy",
    "profile",
    "qr",
  ]) {
    await page.goto("/account/" + segment);
    await expect(page.locator("main h1")).toBeVisible();
    await checkWidths(page, info);
    if (segment === "menu") {
      await page.locator('a[href*="/menu/dishes/"]').first().click();
      await page.waitForURL("**/dishes/*");
      await checkWidths(page, info);
    }
  }
});
