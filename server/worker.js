import { DurableObject } from "cloudflare:workers";
import { editFrom, examples, maximumRevision, revisionsFrom, sameEdit, uuid } from "./protocol.js";

const cookieName = "work_orders_demo";
const privateHeaders = { "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" };
const json = (body, status = 200, headers = {}) => Response.json(body, { status, headers: { ...privateHeaders, ...headers } });
const retired = { error: "session", reason: "retired" };

async function readJson(request, validate) {
  if (!request.headers.get("Content-Type")?.toLowerCase().startsWith("application/json") || !request.body) return null;
  const reader = request.body.getReader();
  const bytes = new Uint8Array(4096);
  let end = 0;
  try {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) break;
      if (end + chunk.value.length > bytes.length) {
        await reader.cancel();
        return null;
      }
      bytes.set(chunk.value, end);
      end += chunk.value.length;
    }
    return validate(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, end))));
  } catch {
    return null;
  } finally {
    reader.releaseLock();
  }
}

function sessionOf(request) {
  const cookie = (request.headers.get("Cookie") ?? "").split(";").map(value => value.trim())
    .find(value => value.startsWith(cookieName + "="))?.slice(cookieName.length + 1);
  return typeof cookie === "string" && uuid.test(cookie) ? cookie : null;
}

async function markerOf(session) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(session));
  return [...new Uint8Array(digest)].map(byte => byte.toString(16).padStart(2, "0")).join("");
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (!url.pathname.startsWith("/api/") && url.pathname !== "/api") return env.ASSETS.fetch(request);
    const session = sessionOf(request);
    if (request.method === "POST" && request.headers.get("Origin") !== url.origin) return json({ error: "origin" }, 403);
    try {
      if (url.pathname === "/api/session" && request.method === "POST") {
        const id = session ?? crypto.randomUUID();
        const workspace = await markerOf(id);
        const orders = await env.WORKSPACES.getByName(id).listOrders();
        if (!orders) return json({ ...retired, workspace }, 401);
        const secure = url.protocol === "https:" ? "; Secure" : "";
        return json({ workspace, orders }, 200, { "Set-Cookie": `${cookieName}=${id}; Path=/api; HttpOnly; SameSite=Strict; Max-Age=2592000${secure}` });
      }
      if (url.pathname === "/api/orders" && request.method === "GET") {
        if (!session) return json({ error: "session" }, 401);
        const workspace = await markerOf(session);
        const orders = await env.WORKSPACES.getByName(session).listOrders();
        return orders ? json({ workspace, orders }) : json({ ...retired, workspace }, 401);
      }
      if (request.method === "POST" && ["/api/edits", "/api/retire"].includes(url.pathname)) {
        if (!session) return json({ error: "session" }, 401);
        const clearing = url.pathname === "/api/retire";
        const payload = await readJson(request, clearing ? revisionsFrom : editFrom);
        if (!payload) return json({ error: "invalid" }, 400);
        const workspace = await markerOf(session);
        if (workspace !== request.headers.get("X-Work-Orders-Workspace")) return json({ error: "session" }, 409);
        const object = env.WORKSPACES.getByName(session);
        const result = clearing ? await object.retire(payload) : await object.applyEdit(payload);
        return json({ ...result, workspace }, result.error ? 409 : 200);
      }
      return json({ error: "not_found" }, 404);
    } catch {
      return json({ error: "unavailable" }, 503);
    }
  },
};

export class Workspace extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    ctx.storage.transactionSync(() => {
      if (ctx.storage.kv.get("retired")) return;
      this.sql.exec("CREATE TABLE IF NOT EXISTS orders (id TEXT PRIMARY KEY, status TEXT NOT NULL, note TEXT NOT NULL, revision INTEGER NOT NULL)");
      this.sql.exec(`CREATE TABLE IF NOT EXISTS receipts (
        key TEXT PRIMARY KEY, id TEXT NOT NULL, base INTEGER NOT NULL, status TEXT NOT NULL, note TEXT NOT NULL
      )`);
      for (const { id } of examples) this.sql.exec("INSERT OR IGNORE INTO orders VALUES (?, 'Assigned', '', 0)", id);
    });
  }

  listOrders() {
    if (this.ctx.storage.kv.get("retired")) return null;
    const rows = this.sql.exec("SELECT id, status, note, revision FROM orders ORDER BY id").toArray();
    return examples.map(order => ({ ...order, ...rows.find(row => row.id === order.id) }));
  }

  applyEdit(input) {
    const edit = editFrom(input);
    if (!edit) return { error: "invalid" };
    return this.ctx.storage.transactionSync(() => {
      if (this.ctx.storage.kv.get("retired")) return retired;
      const previous = this.sql.exec("SELECT id, base, status, note FROM receipts WHERE key = ?", edit.key).toArray()[0];
      if (previous) {
        if (!sameEdit(previous, edit)) return { error: "key_reused" };
        const { id, status, note, base } = previous;
        return { order: { id, status, note, revision: base + 1 }, replayed: true };
      }
      const current = this.sql.exec("SELECT id, status, note, revision FROM orders WHERE id = ?", edit.id).one();
      if (current.revision !== edit.base) return { error: "conflict", order: current };
      if (edit.base >= maximumRevision) return { error: "limit" };
      const revision = edit.base + 1;
      this.sql.exec("INSERT INTO receipts VALUES (?, ?, ?, ?, ?)", edit.key, edit.id, edit.base, edit.status, edit.note);
      this.sql.exec("UPDATE orders SET status = ?, note = ?, revision = ? WHERE id = ?", edit.status, edit.note, revision, edit.id);
      return { order: { id: edit.id, status: edit.status, note: edit.note, revision }, replayed: false };
    });
  }

  retire(revisions) {
    return this.ctx.storage.transactionSync(() => {
      const orders = this.listOrders();
      if (orders && orders.some((order, index) => order.revision !== revisions[index])) return { error: "changed" };
      if (orders) {
        this.sql.exec("DELETE FROM receipts");
        this.sql.exec("DELETE FROM orders");
        this.ctx.storage.kv.put("retired", true);
      }
      return { retired: true };
    });
  }
}
