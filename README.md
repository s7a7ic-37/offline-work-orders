# Offline Work Orders

[Live demo](https://work-orders.artemislab.co.uk/)

A field-work demo for three fictional jobs. A service worker saves the page shell. IndexedDB keeps the orders and pending edits on the device. Each browser workspace has a separate SQLite-backed Durable Object.

## Try it

1. Open the demo online and wait for **Ready offline on this browser**.
2. Go offline, change a job’s status or visit note, and choose **Save change**. Reload while offline. The edit is still pending.
3. Reconnect. The edit syncs and the revision advances once. If the server never confirms a write, **Retry sync** sends the same key. If another revision wins first, compare both versions before discarding your edit or applying it to the version shown. A further change brings back the conflict.

The app caches only the page shell. The API checks the workspace, the edit key and the base revision. SQLite stores the receipt and update in one transaction. A retry with the same key and data returns the receipt, even after a lost response. A changed payload using the same key is rejected.

## Run locally

Use Node 24 or later.

```sh
npm ci
npm run dev
```

Open `http://127.0.0.1:4220`. Use `npm test` for validation checks. Run `npx playwright install --only-shell chromium webkit` and `npm run test:browser` for browser and API checks against local Workers storage.

The workspace is tied to this browser and uses fictional notes. Keep the browser’s storage and workspace cookie until your edits sync. Each order can hold one pending edit and up to 200 confirmed revisions.

If the server cannot verify the workspace, queued edits stay on the browser. Use **Retry workspace check** to resume when the original workspace is available. If its cookie was lost permanently, download the unsynced statuses and notes as JSON. The file contains work order IDs and edits only.

If the server rejects an edit, you can download it before discarding it. Confirming the discard restores the last synced version and lets you clear the workspace once any other edits have synced.

**Clear saved workspace** removes the synced jobs from the server and ends the demo for this browser. Sync any queued edits before confirming. If the server response is lost, retry the clear to check the same workspace. Open a new private browser session to start again.

An edit submitted from another tab during clear stays on this browser for download. An already-open tab on an older app version can show its cached notes until refreshed. Keep any local draft you need before refreshing that tab.
