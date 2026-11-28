import { update } from "./store.js";

const byId = id => document.getElementById(id);
const nodes = Object.fromEntries([
  "connection", "availability", "workspace", "orders", "order-meta", "order-title", "sync-status",
  "editor", "status", "note", "save", "retry", "reapply", "discard", "recovery", "open",
].map(id => [id, byId(id)]));
const changes = typeof BroadcastChannel === "function" ? new BroadcastChannel("work-orders-update") : null;
const drafts = new Map();
const orderButtons = new Map();
const messages = {
  conflict: "Another edit was saved first. The server version is shown below your queued edit.",
  session: "This browser’s workspace could not be verified. Your edit is still saved here.",
  rejected: "The server could not accept this edit. Your edit is still saved here.",
  retry: "The server did not confirm the change. Retry with the same edit when connected.",
};
let model;
let selected = location.hash.slice(1);
let cached = false;
let starting = false;
let syncing = false;
let saving = false;
let problem = "";

function render() {
  nodes.connection.textContent = navigator.onLine ? "Online" : "Offline";
  nodes.workspace.hidden = !model;
  nodes.open.hidden = !!model || starting || !navigator.onLine;
  nodes.availability.textContent = problem || (!model
    ? (navigator.onLine ? "Opening the work orders…" : "Open this demo online once to make the sample available offline.")
    : (cached ? "Ready offline on this browser." : "Preparing the offline copy…"));
  if (!model) return;
  if (!selected || !model.orders.some(order => order.id === selected)) selected = model.orders[0].id;
  for (const order of model.orders) {
    let entry = orderButtons.get(order.id);
    if (!entry) {
      const button = document.createElement("button");
      const title = document.createElement("strong");
      const detail = document.createElement("span");
      button.type = "button";
      title.textContent = order.title;
      button.append(title, detail);
      button.addEventListener("click", () => {
        selected = order.id;
        history.replaceState(history.state, "", "#" + order.id);
        render();
      });
      nodes.orders.append(button);
      entry = { button, detail };
      orderButtons.set(order.id, entry);
    }
    const edit = model.edits.find(item => item.id === order.id);
    entry.button.setAttribute("aria-pressed", String(order.id === selected));
    entry.detail.textContent = `${order.id} · ${edit ? (edit.failure ? "Failed" : "Pending") : order.status}`;
  }
  const order = model.orders.find(item => item.id === selected);
  const edit = model.edits.find(item => item.id === selected);
  const shown = edit ?? drafts.get(selected) ?? order;
  if (nodes.status.value !== shown.status) nodes.status.value = shown.status;
  if (nodes.note.value !== shown.note) nodes.note.value = shown.note;
  nodes.status.disabled = !!edit;
  nodes.note.readOnly = !!edit;
  nodes.save.setAttribute("aria-disabled", String(!!edit || saving));
  nodes["order-meta"].textContent = `${order.id} · ${order.site} · ${order.due}`;
  nodes["order-title"].textContent = order.title;
  nodes["sync-status"].dataset.state = edit ? (edit.failure ? "failed" : "pending") : "synced";
  const serverNote = order.note || "No visit note.";
  nodes["sync-status"].textContent = edit?.failure
    ? `Failed. ${messages[edit.failure]}${edit.failure === "conflict" ? ` Server revision ${order.revision}: ${order.status}. ${serverNote}` : ""}`
    : edit ? "Pending sync. This change is saved on this browser." : `Synced · revision ${order.revision}`;
  nodes.retry.hidden = edit?.failure !== "retry";
  nodes.retry.disabled = !navigator.onLine || syncing;
  nodes.reapply.hidden = edit?.failure !== "conflict";
  nodes.discard.hidden = edit?.failure !== "conflict";
  nodes.recovery.hidden = !model.edits.some(item => item.failure === "session");
}

function storageError() {
  problem = "Browser storage is unavailable. This page cannot safely save an offline edit.";
  render();
}

async function changeState(change) {
  model = await update(change);
  changes?.postMessage(null);
  render();
}

async function api(path, options) {
  const response = await fetch(path, { signal: AbortSignal.timeout(12_000), cache: "no-store", ...options });
  const body = await response.json();
  if (!body || typeof body !== "object" || Array.isArray(body)) throw new Error("Invalid server response");
  return { status: response.status, body };
}

function mergeOrder(state, incoming) {
  const order = state.orders.find(item => item.id === incoming?.id);
  if (order && Number.isInteger(incoming.revision) && incoming.revision >= order.revision &&
      typeof incoming.status === "string" && typeof incoming.note === "string") {
    Object.assign(order, { status: incoming.status, note: incoming.note, revision: incoming.revision });
  }
}

async function sync() {
  if (syncing || !model || !navigator.onLine) return;
  syncing = true;
  render();
  try {
    while (navigator.onLine) {
      model = await update();
      const edit = model?.edits.find(item => !item.failure);
      if (!edit) break;
      const workspace = model.workspace;
      const result = await api("/api/edits", {
        method: "POST", headers: { "Content-Type": "application/json", "X-Work-Orders-Workspace": workspace },
        body: JSON.stringify(edit),
      }).catch(() => null);
      if (!result && !navigator.onLine) break;
      const correctWorkspace = result?.body.workspace === workspace;
      const accepted = result?.status === 200 && correctWorkspace && result.body.order?.id === edit.id &&
        result.body.order.revision === edit.base + 1;
      let failure = "retry";
      if (result?.status === 401 || result?.body.error === "session") failure = "session";
      else if (result?.status === 409 && correctWorkspace && result.body.error === "conflict") failure = "conflict";
      else if (result && result.status >= 400 && result.status < 500) failure = "rejected";
      await changeState(state => {
        if (state?.workspace !== workspace) return state;
        const pending = state.edits.find(item => item.key === edit.key);
        if (!pending) return state;
        if (accepted || failure === "conflict") mergeOrder(state, result.body.order);
        if (accepted) state.edits = state.edits.filter(item => item.key !== edit.key);
        else pending.failure = failure;
        return state;
      });
      if (failure === "session" || (!accepted && failure === "retry")) break;
    }
  } catch {
    storageError();
  } finally {
    syncing = false;
    render();
  }
}

async function openWorkspace() {
  model = await update();
  render();
  if (!navigator.onLine) return;
  if (!model) {
    const result = await api("/api/session", { method: "POST" });
    if (result.status !== 200 || !/^[0-9a-f]{64}$/.test(result.body.workspace) || !Array.isArray(result.body.orders) || !result.body.orders.length) throw new Error("Could not open workspace");
    await changeState(previous => previous ?? { workspace: result.body.workspace, orders: result.body.orders, edits: [] });
  }
}

async function start() {
  if (starting) return;
  starting = true;
  problem = "";
  try {
    if (navigator.locks) await navigator.locks.request("work-orders-session", openWorkspace);
    else await openWorkspace();
    if (model && navigator.onLine) {
      const result = await api("/api/orders").catch(() => null);
      if (result?.status === 200 && result.body.workspace === model.workspace && Array.isArray(result.body.orders)) {
        await changeState(state => { for (const order of result.body.orders) mergeOrder(state, order); return state; });
      } else if (result?.status === 401 || result?.status === 200) {
        problem = "The server workspace has changed. Your local copy is still available.";
      }
    }
  } catch {
    problem = model ? "Could not check the latest work orders. Your local copy is still available." : "Could not open the demo. Check your connection or browser storage and try again.";
  } finally {
    starting = false;
    render();
  }
  await sync();
}

nodes.editor.addEventListener("input", () => {
  const base = drafts.get(selected)?.base ?? model.orders.find(order => order.id === selected).revision;
  drafts.set(selected, { base, status: nodes.status.value, note: nodes.note.value });
});

nodes.editor.addEventListener("submit", async event => {
  event.preventDefault();
  if (saving || !model || model.edits.some(item => item.id === selected)) return;
  const id = selected;
  const order = model.orders.find(item => item.id === id);
  const draft = { base: drafts.get(id)?.base ?? order.revision, status: nodes.status.value, note: nodes.note.value };
  if (draft.status === order.status && draft.note === order.note) return;
  saving = true;
  try {
    await changeState(state => {
      if (!state.edits.some(item => item.id === id)) state.edits.push({ id, key: crypto.randomUUID(), ...draft });
      return state;
    });
    drafts.delete(id);
  } catch {
    storageError();
  } finally {
    saving = false;
    render();
  }
  await sync();
});

nodes.retry.addEventListener("click", async () => {
  const id = selected;
  try {
    await changeState(state => {
      const edit = state.edits.find(item => item.id === id && item.failure === "retry");
      if (edit) delete edit.failure;
      return state;
    });
    await sync();
  } catch {
    storageError();
  }
});

nodes.reapply.addEventListener("click", async () => {
  const edit = model?.edits.find(item => item.id === selected && item.failure === "conflict");
  if (!edit) return;
  const reviewed = model.orders.find(order => order.id === edit.id);
  try {
    await changeState(state => {
      const pending = state.edits.find(item => item.key === edit.key && item.failure === "conflict");
      const current = state.orders.find(order => order.id === edit.id);
      if (pending && current.revision === reviewed.revision) {
        pending.key = crypto.randomUUID();
        pending.base = reviewed.revision;
        delete pending.failure;
      }
      return state;
    });
    if (selected === edit.id && nodes.reapply.hidden) nodes["sync-status"].focus();
    await sync();
  } catch {
    storageError();
  }
});

nodes.discard.addEventListener("click", async () => {
  const id = selected;
  try {
    await changeState(state => {
      state.edits = state.edits.filter(item => item.id !== id || item.failure !== "conflict");
      return state;
    });
    nodes.status.focus();
  } catch {
    storageError();
  }
});

nodes.recovery.addEventListener("click", () => {
  const edits = model.edits.map(({ id, status, note }) => ({ id, status, note }));
  const file = new Blob([JSON.stringify({ edits }, null, 2)], { type: "application/json" });
  const url = URL.createObjectURL(file);
  const link = document.createElement("a");
  link.href = url;
  link.download = "work-order-recovery.json";
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
});

if (changes) changes.onmessage = async () => {
  try { model = await update(); render(); } catch { storageError(); }
};
window.addEventListener("offline", render);
window.addEventListener("online", start);
nodes.open.addEventListener("click", start);
if ("serviceWorker" in navigator) {
  navigator.serviceWorker.addEventListener("controllerchange", () => { cached = !!navigator.serviceWorker.controller; render(); });
  navigator.serviceWorker.register("/sw.js").then(async () => {
    await navigator.serviceWorker.ready;
    cached = !!navigator.serviceWorker.controller;
    render();
  }).catch(() => { problem = "The offline page could not be cached. Keep this page open for now."; render(); });
}
start();
