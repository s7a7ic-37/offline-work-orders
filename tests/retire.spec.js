import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { expect, test } from "@playwright/test";

test.skip(Boolean(process.env.WORK_ORDERS_SITE), "Retirement checks use disposable local workspaces.");

const note = "Fitted the replacement seal.";
const draft = "Measure the seal on the next visit.";
const edit = { id: "WO-104", base: 0, status: "Complete", note };

function post(request, baseURL, route, workspace, data) {
  return request.post(`/api/${route}`, { headers: { Origin: baseURL, "X-Work-Orders-Workspace": workspace }, data });
}

async function session(request, baseURL) {
  const response = await request.post("/api/session", { headers: { Origin: baseURL } });
  expect(response.status()).toBe(200);
  return (await response.json()).workspace;
}

test("retiring only the reviewed workspace keeps another workspace and rejects stale requests", async ({ request, playwright, baseURL }) => {
  const one = await session(request, baseURL);
  const other = await playwright.request.newContext({ baseURL });
  try {
    expect((await post(other, baseURL, "retire", one, [0, 0, 0])).status()).toBe(401);
    const two = await session(other, baseURL);
    const original = { ...edit, key: randomUUID() };
    expect((await post(request, baseURL, "edits", one, original)).status()).toBe(200);
    expect((await post(other, baseURL, "edits", two, { ...edit, note: "Another workspace", key: randomUUID() })).status()).toBe(200);
    expect((await post(other, baseURL, "retire", one, [1, 0, 0])).status()).toBe(409);
    expect((await post(request, "https://example.invalid", "retire", one, [1, 0, 0])).status()).toBe(403);
    const changed = await post(request, baseURL, "retire", one, [0, 0, 0]);
    expect(changed.status()).toBe(409);
    expect((await changed.json()).error).toBe("changed");
    expect((await (await request.get("/api/orders")).json()).orders[0]).toMatchObject({ note, revision: 1 });

    const nextEdit = { ...edit, id: "WO-107", key: randomUUID() };
    const [clear, competingEdit] = await Promise.all([
      post(request, baseURL, "retire", one, [1, 0, 0]),
      post(request, baseURL, "edits", one, nextEdit),
    ]);
    if (clear.status() === 409) {
      expect((await clear.json()).error).toBe("changed");
      expect(competingEdit.status()).toBe(200);
      expect((await post(request, baseURL, "retire", one, [1, 1, 0])).status()).toBe(200);
    } else {
      expect(clear.status()).toBe(200);
      expect(competingEdit.status()).toBe(409);
      expect((await competingEdit.json()).reason).toBe("retired");
    }

    const retry = await post(request, baseURL, "retire", one, [1, 0, 0]);
    expect(retry.status()).toBe(200);
    expect(retry.headers()["set-cookie"]).toBeUndefined();
    expect((await retry.json()).retired).toBe(true);
    const orders = await request.get("/api/orders");
    expect(orders.status()).toBe(401);
    expect((await orders.json()).reason).toBe("retired");
    const reopen = await request.post("/api/session", { headers: { Origin: baseURL } });
    expect(reopen.status()).toBe(401);
    expect(reopen.headers()["set-cookie"]).toBeUndefined();
    expect((await reopen.json()).reason).toBe("retired");
    const replay = await post(request, baseURL, "edits", one, original);
    expect(replay.status()).toBe(409);
    expect(await replay.json()).toMatchObject({ error: "session", reason: "retired" });
    expect((await (await other.get("/api/orders")).json()).orders[0]).toMatchObject({ note: "Another workspace", revision: 1 });
  } finally { await other.dispose(); }
});

test("clear keeps another tab’s edits and can confirm a lost response after reload", async ({ page, context, baseURL }) => {
  const other = await context.newPage();
  for (const tab of [page, other]) {
    await tab.goto("/");
    await expect(tab.getByText("Ready offline on this browser.")).toBeVisible();
    await tab.evaluate(() => {
      const send = window.fetch.bind(window);
      window.resumeEdits = () => { window.fetch = send; };
      window.fetch = async (path, options) => {
        if (path === "/api/edits") throw new TypeError("Simulated interrupted connection");
        return send(path, options);
      };
    });
  }
  const width = page.viewportSize().width;
  expect(await page.evaluate(() => [innerWidth, document.documentElement.scrollWidth])).toEqual([width, width]);
  const clear = page.getByRole("button", { name: "Clear saved workspace", exact: true });
  expect((await clear.boundingBox()).height).toBeGreaterThanOrEqual(44);
  const attempts = [];
  page.on("request", request => { if (request.url().endsWith("/api/retire")) attempts.push(request.method()); });

  await context.setOffline(true);
  await other.getByLabel("Visit note").fill(note);
  await other.getByRole("button", { name: "Save change", exact: true }).click();
  await expect(page.getByText(/^Pending sync/)).toBeVisible();
  await context.setOffline(false);
  await expect(page.getByRole("button", { name: "Retry sync", exact: true })).toBeEnabled();
  await clear.click();
  await expect(page.getByText(/sync queued edits before clearing/)).toBeVisible();
  await expect(other.getByLabel("Visit note")).toHaveValue(note);
  expect(attempts).toHaveLength(0);

  for (const tab of [page, other]) await tab.evaluate(() => window.resumeEdits());
  await other.getByRole("button", { name: "Retry sync", exact: true }).click();
  await expect(page.getByText("Synced · revision 1", { exact: true })).toBeVisible();
  page.once("dialog", dialog => dialog.dismiss());
  await clear.click();
  expect(attempts).toHaveLength(0);
  await expect(page.getByLabel("Visit note")).toHaveValue(note);

  const { workspace } = await (await page.request.get("/api/orders")).json();
  expect((await post(page.request, baseURL, "edits", workspace, { ...edit, id: "WO-107", key: randomUUID() })).status()).toBe(200);
  page.once("dialog", dialog => dialog.accept());
  await clear.click();
  await expect(page.getByText(/^A saved job changed/)).toBeVisible();
  await expect(page.getByRole("button", { name: /^Record extract fan reading/ })).toContainText("Complete");
  await expect(page.getByLabel("Visit note")).toHaveValue(note);
  await other.getByLabel("Visit note").fill(draft);

  await page.evaluate(() => {
    const send = window.fetch.bind(window);
    window.fetch = async (path, options) => {
      const response = await send(path, options);
      if (path === "/api/retire" && response.ok) throw new TypeError("Simulated lost acknowledgement");
      return response;
    };
  });
  page.once("dialog", dialog => dialog.accept());
  await clear.click();
  await expect(page.getByText(/server did not confirm the clear/)).toBeVisible();
  expect(attempts).toHaveLength(2);
  expect((await page.request.get("/api/orders")).status()).toBe(401);
  await expect(other.getByLabel("Visit note")).toHaveValue(draft);
  const download = other.waitForEvent("download");
  await other.getByRole("button", { name: "Download unsynced edits", exact: true }).click();
  expect(JSON.parse(await readFile(await (await download).path(), "utf8"))).toEqual({
    edits: [{ id: edit.id, status: "Assigned", note: draft }],
  });

  await page.reload();
  await expect(page.getByText(/server did not confirm the clear/)).toBeVisible();
  await expect(page.getByRole("button", { name: "Save change", exact: true })).toBeDisabled();
  await page.getByRole("button", { name: "Retry workspace clear", exact: true }).click();
  const terminal = page.getByText(/^Server copy cleared/);
  await expect(terminal).toBeFocused();
  await expect(terminal).toContainText("new private browser session");
  await expect(page.getByLabel("Visit note")).toBeHidden();
  await expect(other.getByText(/^Server copy cleared/)).toBeVisible();
  await expect(other.getByRole("button", { name: "Download unsynced edits", exact: true })).toBeVisible();
  await page.reload();
  await expect(terminal).toBeVisible();
  expect(attempts).toHaveLength(3);
});

test("a save racing with clear stays downloadable after reload and never enters the sync queue", async ({ page, context, baseURL }) => {
  const stale = await context.newPage();
  // Hold the stale tab's render while both tabs still use the same real IndexedDB record.
  await stale.addInitScript(() => Object.defineProperty(window, "BroadcastChannel", { value: undefined }));
  for (const tab of [page, stale]) {
    await tab.goto("/");
    await expect(tab.getByText("Ready offline on this browser.")).toBeVisible();
  }
  await stale.getByLabel("Visit note").fill(draft);
  let attempts = 0;
  stale.on("request", request => { if (request.url().endsWith("/api/edits")) attempts++; });
  const clear = page.getByRole("button", { name: "Clear saved workspace", exact: true });
  let started;
  const requestStarted = new Promise(resolve => { started = resolve; });
  let resume;
  const release = new Promise(resolve => { resume = resolve; });
  await page.exposeFunction("pauseRetireRequest", () => { started(); return release; });
  await page.evaluate(() => {
    const send = window.fetch.bind(window);
    window.fetch = async (path, options) => {
      if (path === "/api/retire") await window.pauseRetireRequest();
      return send(path, options);
    };
  });

  try {
    page.once("dialog", dialog => dialog.accept());
    await clear.click();
    await requestStarted;
    await stale.getByRole("button", { name: "Save change", exact: true }).click();
    await expect(stale.getByRole("button", { name: "Download unsynced edits", exact: true })).toBeVisible();
    await stale.reload();
    await expect(stale.getByRole("button", { name: "Download unsynced edits", exact: true })).toBeVisible();

    const { workspace } = await (await page.request.get("/api/orders")).json();
    expect((await post(page.request, baseURL, "edits", workspace, { ...edit, id: "WO-107", key: randomUUID() })).status()).toBe(200);
    resume();
    await expect(page.getByText(/^A saved job changed/)).toBeVisible();
    await stale.reload();
    await expect(stale.getByRole("button", { name: "Clear saved workspace", exact: true })).toBeEnabled();
    await expect(stale.getByRole("button", { name: "Download unsynced edits", exact: true })).toBeVisible();
    expect((await (await stale.request.get("/api/orders")).json()).orders[0].revision).toBe(0);
    expect(attempts).toBe(0);

    page.once("dialog", dialog => dialog.accept());
    await clear.click();
    await expect(page.getByText(/^Server copy cleared/)).toBeVisible();
    await stale.reload();
    const download = stale.waitForEvent("download");
    await stale.getByRole("button", { name: "Download unsynced edits", exact: true }).click();
    expect(JSON.parse(await readFile(await (await download).path(), "utf8"))).toEqual({
      edits: [{ id: edit.id, status: "Assigned", note: draft }],
    });
    expect(attempts).toBe(0);
  } finally { resume(); }
});
