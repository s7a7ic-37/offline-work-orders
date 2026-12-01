import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { expect, test } from "@playwright/test";

const title = "Replace loading-bay door seal";
const note = "Fitted the new seal and checked the latch.";
const sampleEdit = { id: "WO-104", status: "Complete", note, base: 0 };

async function open(page) {
  await page.goto("/");
  await expect(page.getByRole("heading", { name: title })).toBeVisible();
  await expect(page.getByText("Ready offline on this browser.")).toBeVisible();
}

async function fillEdit(page) {
  await page.getByLabel("Status", { exact: true }).selectOption("Complete");
  await page.getByLabel("Visit note").fill(note);
}

async function editApi(request, baseURL, workspace, data) {
  return request.post("/api/edits", { headers: { Origin: baseURL, "X-Work-Orders-Workspace": workspace }, data });
}

test("opens online, queues offline, survives reload and syncs exactly one revision", async ({ page, context }) => {
  await open(page);
  const width = page.viewportSize().width;
  expect(await page.evaluate(() => [innerWidth, document.documentElement.scrollWidth])).toEqual([width, width]);
  await context.setOffline(true);
  await expect(page.getByText("Offline", { exact: true })).toBeVisible();
  await page.getByRole("button", { name: /^Record extract fan reading/ }).click();
  await fillEdit(page);
  await page.getByRole("button", { name: "Save change" }).click();
  await expect(page.getByText(/^Pending sync/)).toBeVisible();
  await page.reload({ waitUntil: "domcontentloaded" });
  await expect(page.getByRole("heading", { name: "Record extract fan reading" })).toBeVisible();
  await expect(page.getByLabel("Visit note")).toHaveValue(note);
  await expect(page.getByText(/^Pending sync/)).toBeVisible();
  await context.setOffline(false);
  await expect(page.getByText("Synced · revision 1", { exact: true })).toBeVisible();
  await page.reload();
  await expect(page.getByLabel("Visit note")).toHaveValue(note);
  await expect(page.getByText("Synced · revision 1", { exact: true })).toBeVisible();
  const orders = await (await page.request.get("/api/orders")).json();
  expect(orders.orders.find(order => order.id === "WO-107")).toMatchObject({ status: sampleEdit.status, note, revision: 1 });
  expect(orders.orders.find(order => order.id === sampleEdit.id).revision).toBe(0);
});

test("a rejected edit can be exported and discarded before clearing the workspace", async ({ page, baseURL }) => {
  test.skip(new URL(baseURL).hostname !== "127.0.0.1", "Seed the revision limit in local SQLite only.");
  const attempted = "The synthetic follow-up visit was completed.";
  const saved = "The last accepted synthetic visit note.";
  await open(page);
  const { workspace } = await (await page.request.get("/api/orders")).json();
  for (let base = 0; base < 200; base++) {
    const response = await editApi(page.request, baseURL, workspace, { ...sampleEdit, base, key: randomUUID(), note: saved });
    expect(response.status()).toBe(200);
  }
  await page.reload();
  await expect(page.getByText("Synced · revision 200", { exact: true })).toBeVisible();
  const noteInput = page.getByLabel("Visit note");
  await noteInput.fill(attempted);
  const reply = page.waitForResponse(response => response.url().endsWith("/api/edits") && response.status() === 409);
  await page.getByRole("button", { name: "Save change", exact: true }).click();
  expect(await (await reply).json()).toMatchObject({ error: "limit" });
  await page.reload();
  await expect(page.getByText(/^Failed. The server could not accept this edit/)).toBeVisible();
  await expect(noteInput).toHaveValue(attempted);

  const clear = page.getByRole("button", { name: "Clear saved workspace", exact: true });
  await clear.click();
  await expect(page.getByText(/sync queued edits before clearing/)).toBeVisible();
  const recovery = page.getByRole("button", { name: "Download unsynced edits", exact: true });
  await expect(recovery).toBeVisible({ timeout: 2000 });
  const download = page.waitForEvent("download");
  await recovery.click();
  expect(JSON.parse(await readFile(await (await download).path(), "utf8"))).toEqual({
    edits: [{ id: sampleEdit.id, status: sampleEdit.status, note: attempted }],
  });

  const discard = page.getByRole("button", { name: "Discard rejected edit", exact: true });
  page.once("dialog", dialog => dialog.dismiss());
  await discard.click();
  await expect(noteInput).toHaveValue(attempted);
  await expect(recovery).toBeVisible();
  page.once("dialog", dialog => dialog.accept());
  await discard.click();
  await expect(page.getByText("Synced · revision 200", { exact: true })).toBeVisible();
  await expect(noteInput).toHaveValue(saved);
  await expect(recovery).toBeHidden();
  await expect(page.getByText(/sync queued edits before clearing/)).toBeHidden();
  page.once("dialog", dialog => dialog.accept());
  await clear.click();
  await expect(page.getByText(/^Server copy cleared/)).toBeVisible();
  expect((await page.request.get("/api/orders")).status()).toBe(401);
});

test("a lost response leaves a failed edit and retry uses the original receipt", async ({ page }) => {
  await open(page);
  await page.evaluate(() => {
    const send = window.fetch.bind(window);
    window.fetch = async (path, options) => {
      const response = await send(path, options);
      if (path === "/api/edits" && response.ok) throw new TypeError("Simulated lost acknowledgement");
      return response;
    };
  });
  await fillEdit(page);
  await page.getByRole("button", { name: "Save change" }).click();
  await expect(page.getByText(/^Failed. The server did not confirm/)).toBeVisible();
  expect((await (await page.request.get("/api/orders")).json()).orders[0]).toMatchObject({ revision: 1, note });
  await page.reload();
  await expect(page.getByLabel("Visit note")).toHaveValue(note);
  await expect(page.getByText(/^Failed. The server did not confirm/)).toBeVisible();
  const retried = page.waitForResponse(response => response.url().endsWith("/api/edits") && response.status() === 200);
  await page.getByRole("button", { name: "Retry sync" }).click();
  expect(await (await retried).json()).toMatchObject({ replayed: true, order: { revision: 1, note } });
  await expect(page.getByText("Synced · revision 1", { exact: true })).toBeVisible();
});

test("separate requests racing with one key make one durable write", async ({ request, playwright, baseURL }) => {
  const session = await request.post("/api/session", { headers: { Origin: baseURL } });
  expect(session.status()).toBe(200);
  const cookie = session.headersArray().find(header => header.name.toLowerCase() === "set-cookie")?.value ?? "";
  expect(cookie.includes("HttpOnly") && cookie.includes("SameSite=Strict")).toBe(true);
  expect(!baseURL.startsWith("https:") || cookie.includes("Secure")).toBe(true);
  const { workspace } = await session.json();
  const edit = { ...sampleEdit, key: randomUUID() };
  const duplicate = await Promise.all([editApi(request, baseURL, workspace, edit), editApi(request, baseURL, workspace, edit)]);
  expect(duplicate.map(response => response.status())).toEqual([200, 200]);
  const receipts = await Promise.all(duplicate.map(response => response.json()));
  expect(receipts.map(receipt => receipt.replayed).sort()).toEqual([false, true]);
  expect(receipts.every(receipt => receipt.order.revision === 1)).toBe(true);
  const wrong = await editApi(request, baseURL, workspace, { ...edit, note: "Changed the same key" });
  expect(wrong.status()).toBe(409);
  expect((await wrong.json()).error).toBe("key_reused");
  const other = await playwright.request.newContext({ baseURL });
  try {
    const second = await other.post("/api/session", { headers: { Origin: baseURL } });
    expect((await second.json()).orders[0].revision).toBe(0);
    const moved = await editApi(other, baseURL, workspace, edit);
    expect(moved.status()).toBe(409);
    expect((await moved.json()).error).toBe("session");
  } finally { await other.dispose(); }
  const current = await (await request.get("/api/orders")).json();
  expect(current.orders[0]).toMatchObject({ note, revision: 1 });
});

test("two tabs reconnect with one pending edit and both see the same saved revision", async ({ page, context }) => {
  await open(page);
  const other = await context.newPage();
  await open(other);
  let attempts = 0;
  let release;
  const ready = new Promise(resolve => { release = resolve; });
  const receipts = [];
  for (const tab of [page, other]) {
    await tab.exposeFunction("waitForBothTabs", () => {
      attempts++;
      if (attempts === 2) release();
      return ready;
    });
    await tab.exposeFunction("recordReceipt", receipt => receipts.push(receipt));
    await tab.evaluate(() => {
      const send = window.fetch.bind(window);
      window.fetch = async (path, options) => {
        if (path !== "/api/edits") return send(path, options);
        await window.waitForBothTabs();
        const response = await send(path, options);
        const receipt = await response.clone().json();
        await window.recordReceipt({ status: response.status, replayed: receipt.replayed, revision: receipt.order?.revision });
        return response;
      };
    });
  }
  await context.setOffline(true);
  for (const tab of [page, other]) await expect(tab.getByText("Offline", { exact: true })).toBeVisible();
  await fillEdit(page);
  await page.getByRole("button", { name: "Save change" }).click();
  for (const tab of [page, other]) await expect(tab.getByText(/^Pending sync/)).toBeVisible();
  await context.setOffline(false);
  for (const tab of [page, other]) await expect(tab.getByText("Synced · revision 1", { exact: true })).toBeVisible();
  await expect.poll(() => receipts.length).toBe(2);
  expect(receipts.sort((left, right) => Number(left.replayed) - Number(right.replayed))).toEqual([
    { status: 200, replayed: false, revision: 1 }, { status: 200, replayed: true, revision: 1 },
  ]);
  expect((await (await page.request.get("/api/orders")).json()).orders[0]).toMatchObject({ note, revision: 1 });
});

test("a version conflict preserves the local note until it is explicitly discarded", async ({ page, baseURL }) => {
  await open(page);
  await fillEdit(page);
  const { workspace } = await (await page.request.get("/api/orders")).json();
  const otherEdit = await editApi(page.request, baseURL, workspace, { ...sampleEdit, key: randomUUID(), note: "Latch left clear." });
  expect(otherEdit.status()).toBe(200);
  await page.getByRole("button", { name: "Save change" }).click();
  await expect(page.getByText(/^Failed. Another edit was saved first/)).toContainText("Latch left clear.");
  await expect(page.getByLabel("Visit note")).toHaveValue(note);
  await page.getByRole("button", { name: "Discard conflicting edit" }).click();
  await expect(page.getByText("Synced · revision 1", { exact: true })).toBeVisible();
  await expect(page.getByLabel("Visit note")).toHaveValue("Latch left clear.");
});

test("keeping a conflicting change uses the reviewed revision and a new receipt", async ({ page, context, baseURL }) => {
  await open(page);
  await fillEdit(page);
  const { workspace } = await (await page.request.get("/api/orders")).json();
  const first = { ...sampleEdit, key: randomUUID(), note: "First server note." };
  expect((await editApi(page.request, baseURL, workspace, first)).status()).toBe(200);
  await page.getByRole("button", { name: "Save change" }).click();
  const status = page.getByText(/^Failed. Another edit was saved first/);
  await expect(status).toContainText("First server note.");
  const second = { ...first, base: 1, key: randomUUID(), note: "Second server note." };
  expect((await editApi(page.request, baseURL, workspace, second)).status()).toBe(200);

  const keep = page.getByRole("button", { name: "Apply my change to this version" });
  await keep.click();
  await expect(status).toContainText("Second server note.");
  await expect(page.getByLabel("Visit note")).toHaveValue(note);
  expect((await (await page.request.get("/api/orders")).json()).orders[0])
    .toMatchObject({ note: "Second server note.", revision: 2 });

  await context.setOffline(true);
  await expect(page.getByText("Offline", { exact: true })).toBeVisible();
  await keep.click();
  await expect(page.getByText(/^Pending sync/)).toBeVisible();
  await page.reload({ waitUntil: "domcontentloaded" });
  await expect(page.getByLabel("Visit note")).toHaveValue(note);
  await expect(page.getByText(/^Pending sync/)).toBeVisible();
  await context.setOffline(false);
  await expect(page.getByText("Synced · revision 3", { exact: true })).toBeVisible();
  expect((await (await page.request.get("/api/orders")).json()).orders[0]).toMatchObject({ note, revision: 3 });
});

test("a lost workspace cookie leaves the pending edit recoverable without session data", async ({ page, context }) => {
  await open(page);
  await context.setOffline(true);
  await expect(page.getByText("Offline", { exact: true })).toBeVisible();
  await fillEdit(page);
  await page.getByRole("button", { name: "Save change" }).click();
  await expect(page.getByText(/^Pending sync/)).toBeVisible();
  await context.clearCookies();
  await context.setOffline(false);
  await expect(page.getByText(/^Failed. This browser’s workspace could not be verified/)).toBeVisible();
  await page.reload();
  await expect(page.getByLabel("Visit note")).toHaveValue(note);
  const started = page.waitForEvent("download");
  await page.getByRole("button", { name: "Download unsynced edits", exact: true }).click();
  const download = await started;
  expect(download.suggestedFilename()).toBe("work-order-recovery.json");
  expect(JSON.parse(await readFile(await download.path(), "utf8"))).toEqual({
    edits: [{ id: sampleEdit.id, status: sampleEdit.status, note }],
  });
  expect((await page.request.get("/api/orders")).status()).toBe(401);
});

test("a queued edit waits for its original workspace and then syncs once", async ({ page, context, playwright, baseURL }) => {
  test.skip(Boolean(process.env.WORK_ORDERS_SITE), "Workspace recovery checks use disposable local sessions.");
  await open(page);
  const [originalCookie] = await context.cookies(`${baseURL}/api/orders`);
  const other = await playwright.request.newContext({ baseURL });
  try {
    expect((await other.post("/api/session", { headers: { Origin: baseURL } })).status()).toBe(200);
    const { cookies } = await other.storageState();
    await context.setOffline(true);
    await fillEdit(page);
    await page.getByRole("button", { name: "Save change" }).click();
    await expect(page.getByText(/^Pending sync/)).toBeVisible();
    await context.addCookies(cookies);
    await page.reload({ waitUntil: "domcontentloaded" });
    await expect(page.getByLabel("Visit note")).toHaveValue(note);
    await expect(page.getByText(/^Pending sync/)).toBeVisible();

    let editRequests = 0;
    page.on("request", request => { if (request.url().endsWith("/api/edits")) editRequests++; });
    await context.setOffline(false);
    await expect(page.getByText(/^Failed. This browser’s workspace could not be verified/)).toBeVisible();
    expect(editRequests).toBe(0);
    const retry = page.getByRole("button", { name: "Retry workspace check", exact: true });
    const checked = page.waitForResponse(response => response.url().endsWith("/api/orders"));
    await retry.click();
    await checked;
    await expect(retry).toBeEnabled();
    expect(editRequests).toBe(0);
    expect((await (await other.get("/api/orders")).json()).orders[0]).toMatchObject({ note: "", revision: 0 });

    await context.addCookies([originalCookie]);
    await retry.click();
    await expect(page.getByText("Synced · revision 1", { exact: true })).toBeVisible();
    expect(editRequests).toBe(1);
    await page.reload();
    await expect(page.getByLabel("Visit note")).toHaveValue(note);
    await expect(page.getByText("Synced · revision 1", { exact: true })).toBeVisible();
    expect((await (await page.request.get("/api/orders")).json()).orders[0]).toMatchObject({ note, revision: 1 });
    expect((await (await other.get("/api/orders")).json()).orders[0]).toMatchObject({ note: "", revision: 0 });
    expect(editRequests).toBe(1);
  } finally { await other.dispose(); }
});
