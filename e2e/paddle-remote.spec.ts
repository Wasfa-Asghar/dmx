import { test, expect } from "@playwright/test";

// Use a disposable signed Sandbox order. No card entry, no SDK substitution.
const checkout = process.env.IX_SANDBOX_CHECKOUT_URL;
for (const viewport of [
  { width: 390, height: 844 },
  { width: 1440, height: 900 },
]) {
  test("Paddle sandbox opens at " + viewport.width, async ({ page }) => {
    test.skip(!checkout, "Supply a disposable InvoiceX Sandbox checkout link");
    const url = new URL(checkout!);
    expect(url.origin).toBe("https://invoicex.store");
    expect(url.pathname.replace(/\/$/, "")).toBe("/paddle-remote-pay");
    expect(url.searchParams.get("_ptxn")).toMatch(/^txn_[a-z0-9]{26}$/);
    await page.setViewportSize(viewport);
    await page.goto(url.href);
    await expect(
      page.getByRole("heading", { name: "Secure payment" }),
    ).toBeAttached();
    await expect(page.locator("main")).toContainText(/InvoiceX-\d+/);
    expect(
      await page.evaluate(
        () => document.documentElement.scrollWidth <= window.innerWidth,
      ),
    ).toBe(true);
    await expect(page.locator("main input")).toHaveCount(0);
    await expect
      .poll(
        () =>
          page
            .frames()
            .some((f) =>
              /^https:\/\/[^/]*sandbox[^/]*\.paddle\.(com|net)\//.test(f.url()),
            ),
        { timeout: 25000 },
      )
      .toBe(true);
  });
}
