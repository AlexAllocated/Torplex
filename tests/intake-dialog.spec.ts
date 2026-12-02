import { expect, test } from "@playwright/test";
import { conversationFixture } from "./fixtures/conversation-ui";

const baseUrl = process.env.TORPLEX_E2E_URL;
const password = process.env.TORPLEX_E2E_PASSWORD;

async function unlock(page: import("@playwright/test").Page) {
  const response = await page.request.post(new URL("/auth/login", baseUrl!).toString(), { data: { password } });
  expect(response.ok()).toBe(true);
  await page.goto(new URL("/add", baseUrl!).toString());
  await expect(page.getByRole("heading", { name: "Downloads" })).toBeVisible();
}

test("request intake uses normal document scrolling on mobile", async ({ page }) => {
  test.skip(!baseUrl || !password, "Torplex URL and password are required");

  await page.setViewportSize({ width: 390, height: 844 });
  await conversationFixture(page);
  await unlock(page);
  await expect(page.locator("dialog")).toHaveCount(0);
  const metrics = await page.evaluate(() => ({
    innerHeight,
    scrollHeight: document.documentElement.scrollHeight,
    bodyOverflow: getComputedStyle(document.body).overflowY,
  }));
  expect(metrics.bodyOverflow).not.toBe("hidden");
  await page.getByRole("button", { name: "Send message" }).scrollIntoViewIfNeeded();
  await expect(page.getByRole("button", { name: "Send message" })).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
});

test("multipart intake accepts the requested host and rejects cross-site origins", async ({ page }) => {
  test.skip(!baseUrl || !password, "Torplex URL and password are required");

  await unlock(page);
  const endpoint = new URL("/api/torrent/inspect", baseUrl!).toString();
  const sameHost = await page.request.post(endpoint, {
    headers: { origin: new URL(baseUrl!).origin },
    multipart: { sourceUrl: "not-a-valid-torrent-source" },
  });
  expect(sameHost.status()).toBe(400);
  await expect(sameHost.json()).resolves.toHaveProperty("error");

  const crossSite = await page.request.post(endpoint, {
    headers: { origin: "https://example.invalid" },
    multipart: { sourceUrl: "not-a-valid-torrent-source" },
  });
  expect(crossSite.status()).toBe(403);
  await expect(crossSite.text()).resolves.toContain("Cross-site POST");
});
