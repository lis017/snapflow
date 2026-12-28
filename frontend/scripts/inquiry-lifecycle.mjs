import assert from "node:assert/strict";
import { chromium } from "playwright-core";
import { setTimeout as delay } from "node:timers/promises";

const base = new URL(process.env.SMOKE_BASE_URL);
assert.equal(base.protocol, "http:");
assert.equal(base.hostname, "127.0.0.1");
const mode = process.argv[2] ?? "guarded";
assert.ok(["baseline", "guarded"].includes(mode));
const browser = await chromium.launch({ executablePath: process.env.BROWSER_EXECUTABLE });
const status = (message) => ({ message, verdict: "OBSERVED", evidence: { attempts: null, nextAttemptAt: null }, nextChecks: [] });

async function fixture() {
  const page = await browser.newPage({ viewport: { width: 390, height: 844 }, serviceWorkers: "block" });
  page.setDefaultTimeout(5000);
  const pending = [];
  await page.route("**/api/**", async route => {
    const path = new URL(route.request().url()).pathname;
    if (path.endsWith("/auth/me")) return route.fulfill({ json: { email: "fixture@example.test" } });
    if (path.endsWith("/campaigns/page")) {
      return route.fulfill({ json: { items: [{ id: 1, version: 0, name: "합성 카드", status: "SELECTED",
        visitDate: "2027-01-10", reviewDueDate: null, reapplyDate: null }], nextBefore: null } });
    }
    if (path.endsWith("/schedule")) return route.fulfill({ json: [] });
    if (path.endsWith("/email-reminders")) return route.fulfill({ json: { enabled: false } });
    if (path.includes("/reminder-diagnosis/")) {
      pending.push({ route, kind: path.split("/").at(-1) });
      return;
    }
    return route.fulfill({ status: 404 });
  });
  async function request(index) {
    for (let i = 0; i < 250; i++) {
      if (pending[index]) return pending[index];
      await delay(10);
    }
    throw new Error("Expected diagnostic request did not start");
  }
  await page.goto(base.href);
  const question = page.getByText("알림이 왜 안 왔나요?", { exact: true });
  await question.click();
  const ask = page.getByRole("button", { name: "원인 확인" });
  await ask.click();
  assert.equal((await request(0)).kind, "VISIT");
  return { page, request, question, ask };
}

async function respond({ route }, options) {
  // Chromium can terminate an intercepted request when the effect aborts it.
  await route.fulfill(options).catch(error => {
    if (!/cancel|abort|invalid interception|already handled/i.test(String(error))) throw error;
  });
  await delay(100);
}

const scenarios = {
  async hidden401({ page, request }) {
    await page.getByRole("button", { name: "월간 일정", exact: true }).click();
    await respond(await request(0), { status: 401 });
    return page.getByRole("navigation", { name: "보기 선택" }).isVisible();
  },
  async closed200({ page, request, question }) {
    await question.click();
    await page.locator("details").filter({ hasText: "알림이 왜 안 왔나요?" }).evaluate(node =>
      new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    await question.click();
    await respond(await request(0), { json: status("이전 방문 응답") });
    return !(await page.getByText("이전 방문 응답", { exact: true }).isVisible());
  },
  async latestSelection({ page, request, ask }) {
    const select = page.getByRole("combobox", { name: "알림 종류" });
    if (!(await select.isEnabled())) {
      await respond(await request(0), { status: 401 });
      return false;
    }
    await select.selectOption("REVIEW");
    await ask.click();
    const latest = await request(1);
    assert.equal(latest.kind, "REVIEW");
    await respond(latest, { json: status("현재 리뷰 응답") });
    await page.getByText("현재 리뷰 응답", { exact: true }).waitFor();
    await respond(await request(0), { status: 401 });
    return page.getByText("현재 리뷰 응답", { exact: true }).isVisible();
  },
  async current401({ page, request }) {
    await respond(await request(0), { status: 401 });
    await page.getByRole("heading", { name: "로그인", exact: true }).waitFor();
    return page.getByLabel("이메일", { exact: true }).isVisible();
  },
};

try {
  for (let round = 1; round <= 3; round++) {
    for (const [name, check] of Object.entries(scenarios)) {
      const context = await fixture();
      try {
        const passed = await check(context);
        console.log(JSON.stringify({ mode, round, name, passed, viewport: "390x844" }));
        if (mode === "guarded") assert.equal(passed, true, name);
      } finally {
        await context.page.close();
      }
    }
  }
} finally {
  await browser.close();
}
