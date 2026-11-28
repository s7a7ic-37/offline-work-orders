const open = new Promise((resolve, reject) => {
  const request = indexedDB.open("offline-work-orders", 1);
  request.onupgradeneeded = () => request.result.createObjectStore("state");
  request.onsuccess = () => resolve(request.result);
  request.onerror = () => reject(request.error);
});

export async function update(change) {
  const database = await open;
  return new Promise((resolve, reject) => {
    const transaction = database.transaction("state", change ? "readwrite" : "readonly");
    const store = transaction.objectStore("state");
    const request = store.get("workspace");
    let state;
    request.onsuccess = () => {
      try {
        state = change ? change(request.result) : request.result;
        if (change && state !== undefined) store.put(state, "workspace");
      } catch (error) {
        transaction.abort();
        reject(error);
      }
    };
    transaction.oncomplete = () => resolve(state);
    transaction.onabort = transaction.onerror = () => reject(transaction.error ?? new Error("Storage unavailable"));
  });
}
