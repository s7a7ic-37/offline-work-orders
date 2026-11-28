import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { expect, test } from "@playwright/test";

const files = {
  "/": ["index.html", "text/html"],
  "/app.js": ["app.js", "text/javascript"],
  "/store.js": ["store.js", "text/javascript"],
  "/style.css": ["style.css", "text/css"],
  "/sw.js": ["sw.js", "text/javascript"],
  "/manifest.webmanifest": ["manifest.webmanifest", "application/manifest+json"],
  "/icon.svg": ["icon.svg", "image/svg+xml"],
};

test("a new offline shell replaces cached app assets without losing a pending edit", async ({ page, context, baseURL }) => {
  test.skip(baseURL !== "http://127.0.0.1:4220", "The upgrade fixture needs a disposable local backend.");
  const assets = Object.fromEntries(await Promise.all(Object.entries(files).map(async ([path, [name]]) =>
    [path, await readFile(new URL("../web/" + name, import.meta.url), "utf8")])));
  const cacheName = assets["/sw.js"].match(/"offline-work-orders-v\d+"/)[0].slice(1, -1);
  let release = "old";
  const server = createServer(async (request, response) => {
    const { pathname } = new URL(request.url, baseURL);
    if (Object.hasOwn(assets, pathname)) {
      let body = assets[pathname];
      if (pathname === "/sw.js") body = body.replace(cacheName, cacheName + "-" + release);
      if (pathname === "/app.js" && release === "new")
        body += '\n document.querySelector("h1").textContent = "Offline Work Orders updated";\n';
      response.writeHead(200, {
        "Content-Type": files[pathname][1],
        "Cache-Control": pathname === "/app.js" ? "public, max-age=3600" : "no-store",
      }).end(body);
      return;
    }
    if (!["/api/session", "/api/orders", "/api/edits"].includes(pathname)) return response.writeHead(404).end();
    try {
      const headers = { Origin: baseURL };
      for (const name of ["cookie", "content-type", "x-work-orders-workspace"])
        if (request.headers[name]) headers[name] = request.headers[name];
      const chunks = [];
      for await (const chunk of request) chunks.push(chunk);
      const result = await fetch(baseURL + pathname, {
        method: request.method, headers, body: request.method === "POST" ? Buffer.concat(chunks) : undefined,
      });
      const cookies = result.headers.getSetCookie();
      if (cookies.length) response.setHeader("Set-Cookie", cookies);
      response.writeHead(result.status, { "Content-Type": "application/json", "Cache-Control": "no-store" })
        .end(Buffer.from(await result.arrayBuffer()));
    } catch { response.writeHead(502).end(); }
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const origin = "http://127.0.0.1:" + server.address().port;
  try {
    await page.goto(origin);
    await expect(page.getByText("Ready offline on this browser.")).toBeVisible();
    await context.setOffline(true);
    await expect(page.getByText("Offline", { exact: true })).toBeVisible();
    await page.getByLabel("Visit note").fill("Note saved before upgrading.");
    await page.getByRole("button", { name: "Save change" }).click();
    await expect(page.getByText(/^Pending sync/)).toBeVisible();
    await page.evaluate(() => {
      const send = window.fetch.bind(window);
      window.fetch = (path, options) => path === "/api/edits" ? new Promise(() => {}) : send(path, options);
    });

    release = "new";
    await context.setOffline(false);
    await page.evaluate(async () => (await navigator.serviceWorker.getRegistration()).update());
    await page.waitForFunction(async name => {
      const keys = await caches.keys();
      return keys.length === 1 && keys[0] === name;
    }, cacheName + "-new");
    await context.setOffline(true);
    await page.reload({ waitUntil: "domcontentloaded" });
    await expect(page.getByRole("heading", { name: "Offline Work Orders updated" })).toBeVisible();
    await expect(page.getByLabel("Visit note")).toHaveValue("Note saved before upgrading.");
    await expect(page.getByText(/^Pending sync/)).toBeVisible();
    await context.setOffline(false);
    await expect(page.getByText("Synced · revision 1", { exact: true })).toBeVisible();
    const orders = await (await page.request.get(origin + "/api/orders")).json();
    expect(orders.orders[0]).toMatchObject({ note: "Note saved before upgrading.", revision: 1 });
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
});
