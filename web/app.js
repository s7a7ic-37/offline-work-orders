import { update } from "./store.js";

const byId = id => document.getElementById(id);
const nodes = Object.fromEntries([
  "connection", "availability", "workspace", "orders", "order-meta", "order-title", "sync-status",
  "editor", "status", "note", "save", "retry", "reapply", "discard", "recovery", "open",
].map(id => [id, byId(id)]));
const clearButton = byId("clear-workspace");
const changes = typeof BroadcastChannel === "function" ? new BroadcastChannel("work-orders-update") : null;
const drafts = new Map();
const orderButtons = new Map();
const messages = {
  conflict: "Another edit was saved first. The server version is shown below your queued edit.",
  session: "This browser’s workspace could not be verified. Your edit is still saved here.",
  rejected: "The server could not accept this edit. Your edit is still saved here.",
  retry: "The server did not confirm the change. Retry with the same edit when connected.",
};
const clearedMessage = "Server copy cleared. To start another demo, open a new private browser session.";
const unconfirmedClear = "The server did not confirm the clear. Retry to check the same workspace.";
const pendingClear = "Save or undo your draft and sync queued edits before clearing the workspace.";
const active = state => state && !state.cleared && !state.clearRevisions;
let model;
let selected = location.hash.slice(1);
let cached = false;
let starting = false;
let syncing = false;
let saving = false;
let clearing = false;
let workspaceUnverified = false;
let problem = "";

function render() {
  nodes.connection.textContent = navigator.onLine ? "Online" : "Offline";
  nodes.workspace.hidden = !model || model.cleared;
  nodes.open.hidden = !!model || starting || !navigator.onLine;
  if (clearButton) {
    clearButton.hidden = !model || model.cleared;
    clearButton.disabled = clearing || !navigator.onLine;
    clearButton.textContent = model?.clearRevisions ? "Retry workspace clear" : "Clear saved workspace";
  }
  nodes.recovery.hidden = !model || (!model.recoveryEdits?.length && (active(model)
    ? !model.edits.some(item => item.failure === "session" || item.failure === "rejected")
    : !model.edits.length && !drafts.size));
  nodes.availability.textContent = model?.cleared ? clearedMessage : problem || (!model
    ? (navigator.onLine ? "Opening the work orders…" : "Open this demo online once to make the sample available offline.")
    : model.clearRevisions ? (clearing ? "Clearing this workspace…" : unconfirmedClear)
      : (cached ? "Ready offline on this browser." : "Preparing the offline copy…"));
  if (!model || model.cleared) return;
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
  nodes.status.disabled = !!edit || !active(model);
  nodes.note.readOnly = !!edit || !active(model);
  nodes.save.setAttribute("aria-disabled", String(!!edit || saving || !active(model)));
  nodes["order-meta"].textContent = `${order.id} · ${order.site} · ${order.due}`;
  nodes["order-title"].textContent = order.title;
  nodes["sync-status"].dataset.state = edit ? (edit.failure ? "failed" : "pending") : "synced";
  const serverNote = order.note || "No visit note.";
  nodes["sync-status"].textContent = edit?.failure
    ? `Failed. ${messages[edit.failure]}${edit.failure === "conflict" ? ` Server revision ${order.revision}: ${order.status}. ${serverNote}` : ""}`
    : edit ? "Pending sync. This change is saved on this browser." : `Synced · revision ${order.revision}`;
  nodes.retry.hidden = edit?.failure !== "retry" && edit?.failure !== "session";
  nodes.retry.textContent = edit?.failure === "session" ? "Retry workspace check" : "Retry sync";
  nodes.retry.disabled = !navigator.onLine || starting || syncing || !active(model);
  nodes.reapply.hidden = edit?.failure !== "conflict";
  nodes.discard.hidden = edit?.failure !== "conflict" && edit?.failure !== "rejected";
  nodes.discard.textContent = edit?.failure === "rejected" ? "Discard rejected edit" : "Discard conflicting edit";
  nodes.reapply.disabled = nodes.discard.disabled = !active(model);
}

function storageError() {
  problem = "Browser storage is unavailable. This page cannot safely save an offline edit.";
  render();
}

async function changeState(change) {
  const next = await update(change);
  model = next;
  changes?.postMessage(null);
  render();
  return next;
}

function changeActiveWorkspace(workspace, change) {
  return changeState(state => active(state) && state.workspace === workspace ? change(state) : state);
}

function finishClear(workspace) {
  return changeState(state => {
    if (state?.workspace !== workspace) return state;
    state.cleared = true;
    delete state.clearRevisions;
    for (const order of state.orders) {
      order.note = "";
      order.status = "Assigned";
      order.revision = 0;
    }
    return state;
  });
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
  if (starting || syncing || workspaceUnverified || !active(model) || !navigator.onLine) return;
  syncing = true;
  render();
  try {
    while (navigator.onLine) {
      model = await update();
      if (!active(model)) break;
      const edit = model.edits.find(item => !item.failure);
      if (!edit) break;
      const workspace = model.workspace;
      const result = await api("/api/edits", {
        method: "POST", headers: { "Content-Type": "application/json", "X-Work-Orders-Workspace": workspace },
        body: JSON.stringify(edit),
      }).catch(() => null);
      if (!result && !navigator.onLine) break;
      const correctWorkspace = result?.body.workspace === workspace;
      if (correctWorkspace && result.body.reason === "retired") {
        await finishClear(workspace);
        break;
      }
      const accepted = result?.status === 200 && correctWorkspace && result.body.order?.id === edit.id &&
        result.body.order.revision === edit.base + 1;
      let failure = "retry";
      if (result?.status === 401 || result?.body.error === "session") failure = "session";
      else if (result?.status === 409 && correctWorkspace && result.body.error === "conflict") failure = "conflict";
      else if (result && result.status >= 400 && result.status < 500) failure = "rejected";
      if (failure === "session") workspaceUnverified = true;
      await changeActiveWorkspace(workspace, state => {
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
    const { workspace, orders, reason } = result.body;
    if (!/^[0-9a-f]{64}$/.test(workspace)) throw new Error("Could not open workspace");
    if (result.status === 401 && reason === "retired") {
      await changeState(previous => previous ?? { workspace, orders: [], edits: [], cleared: true });
    } else if (result.status === 200 && Array.isArray(orders) && orders.length) {
      await changeState(previous => previous ?? { workspace, orders, edits: [] });
    } else throw new Error("Could not open workspace");
  }
}

async function start() {
  if (starting) return;
  starting = true;
  problem = "";
  try {
    if (navigator.locks) await navigator.locks.request("work-orders-session", openWorkspace);
    else await openWorkspace();
    if (active(model) && navigator.onLine) {
      const workspace = model.workspace;
      const result = await api("/api/orders").catch(() => null);
      if (result?.status === 200 && result.body.workspace === workspace && Array.isArray(result.body.orders)) {
        await changeActiveWorkspace(workspace, state => {
          for (const order of result.body.orders) mergeOrder(state, order);
          for (const edit of state.edits) if (edit.failure === "session") delete edit.failure;
          return state;
        });
        workspaceUnverified = false;
      } else if (result?.status === 401 && result.body.workspace === workspace && result.body.reason === "retired") {
        await finishClear(workspace);
      } else if (result?.status === 401 || result?.status === 200) {
        workspaceUnverified = true;
        problem = "The server workspace could not be verified. Your local copy is still available.";
        await changeActiveWorkspace(workspace, state => {
          for (const edit of state.edits) if (!edit.failure || edit.failure === "retry") edit.failure = "session";
          return state;
        });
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
  if (!active(model)) return;
  const order = model.orders.find(item => item.id === selected);
  const { value: status } = nodes.status;
  const { value: note } = nodes.note;
  if (status === order.status && note === order.note) drafts.delete(selected);
  else drafts.set(selected, { base: drafts.get(selected)?.base ?? order.revision, status, note });
});

nodes.editor.addEventListener("submit", async event => {
  event.preventDefault();
  if (saving || !active(model) || model.edits.some(item => item.id === selected)) return;
  const id = selected;
  const workspace = model.workspace;
  const order = model.orders.find(item => item.id === id);
  const draft = { base: drafts.get(id)?.base ?? order.revision, status: nodes.status.value, note: nodes.note.value };
  if (draft.status === order.status && draft.note === order.note) return;
  const edit = { id, key: crypto.randomUUID(), ...draft };
  if (workspaceUnverified) edit.failure = "session";
  saving = true;
  try {
    const next = await changeState(state => {
      if (state?.workspace !== workspace) return state;
      if (!active(state)) (state.recoveryEdits ??= []).push(edit);
      else if (!state.edits.some(item => item.id === id)) state.edits.push(edit);
      return state;
    });
    const savedForDownload = next?.recoveryEdits?.some(item => item.key === edit.key);
    if (savedForDownload || next?.edits.some(item => item.key === edit.key)) drafts.delete(id);
    if (savedForDownload) problem = "This edit is saved on this browser. Download it before leaving.";
  } catch {
    storageError();
  } finally {
    saving = false;
    render();
  }
  await sync();
});

nodes.retry.addEventListener("click", async () => {
  if (!active(model)) return;
  const id = selected;
  if (model.edits.find(item => item.id === id)?.failure === "session") {
    await start();
    return;
  }
  try {
    await changeActiveWorkspace(model.workspace, state => {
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
  if (!active(model)) return;
  const edit = model?.edits.find(item => item.id === selected && item.failure === "conflict");
  if (!edit) return;
  const reviewed = model.orders.find(order => order.id === edit.id);
  try {
    await changeActiveWorkspace(model.workspace, state => {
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
  if (!active(model)) return;
  const edit = model.edits.find(item => item.id === selected);
  if (edit?.failure !== "conflict" && edit?.failure !== "rejected") return;
  if (edit.failure === "rejected" && !window.confirm("Discard this rejected edit from this browser? Download unsynced edits first if you want to keep a copy.")) return;
  try {
    await changeActiveWorkspace(model.workspace, state => {
      state.edits = state.edits.filter(item => item.key !== edit.key || item.failure !== edit.failure);
      return state;
    });
    if (problem === pendingClear && !model?.edits.length && !drafts.size) {
      problem = "";
      render();
    }
    nodes.status.focus();
  } catch {
    storageError();
  }
});

nodes.recovery.addEventListener("click", () => {
  if (!model) return;
  const edits = [...model.edits, ...(model.recoveryEdits ?? [])].map(({ id, status, note }) => ({ id, status, note }));
  if (!active(model)) {
    for (const [id, { status, note }] of drafts) {
      if (!edits.some(edit => edit.id === id && edit.status === status && edit.note === note)) {
        edits.push({ id, status, note });
      }
    }
  }
  const file = new Blob([JSON.stringify({ edits }, null, 2)], { type: "application/json" });
  const url = URL.createObjectURL(file);
  const link = document.createElement("a");
  link.href = url;
  link.download = "work-order-recovery.json";
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
});

clearButton?.addEventListener("click", async () => {
  if (clearing || !model || model.cleared || !navigator.onLine) return;
  const workspace = model.workspace;
  let revisions = model.clearRevisions;
  if (!revisions) {
    if (saving || model.edits.length || drafts.size) {
      problem = pendingClear;
      render();
      nodes.availability.focus();
      return;
    }
    if (!window.confirm("Clear this demo’s saved jobs and end this workspace? Queued edits stay on this browser. Open a new private browser session to start another demo.")) return;
  }

  clearing = true;
  problem = "";
  try {
    if (!revisions) {
      const observed = model.orders.map(order => order.revision);
      const next = await changeActiveWorkspace(workspace, state => {
        if (!state.edits.length && state.orders.every((order, index) => order.revision === observed[index])) {
          state.clearRevisions = observed;
        }
        return state;
      });
      if (next?.cleared) return;
      revisions = next?.workspace === workspace && next.clearRevisions;
      if (!revisions) {
        problem = "Jobs or queued edits changed. Review your workspace before clearing it.";
        return;
      }
    }
    render();
    const result = await api("/api/retire", {
      method: "POST", headers: { "Content-Type": "application/json", "X-Work-Orders-Workspace": workspace },
      body: JSON.stringify(revisions),
    }).catch(() => null);
    if (result?.body.workspace === workspace && result.status === 200 && result.body.retired === true) {
      await finishClear(workspace);
    } else if (result?.body.workspace === workspace && result.status === 409 && result.body.error === "changed") {
      await changeState(state => {
        if (state?.workspace === workspace && state.clearRevisions?.every((revision, index) => revision === revisions[index])) {
          delete state.clearRevisions;
        }
        return state;
      });
      await start();
      problem = "A saved job changed. Review it before confirming the clear again.";
    } else if (result?.body.error === "session") {
      problem = "This workspace could not be verified. Your local edits are still available.";
    }
  } catch {
    storageError();
  } finally {
    clearing = false;
    render();
    nodes.availability.focus();
  }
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
