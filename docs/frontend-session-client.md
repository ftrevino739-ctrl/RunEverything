# Frontend session client

Load `frontend/session-api.js` before the UI controller. It exposes `window.RunEverythingSessionClient` and `window.RunEverythingApiError`.

Set `window.RUNEVERYTHING_API_URL` to the backend origin before creating the client. The client deliberately keeps upload and session capabilities in memory only; do not copy them into query strings, logs, analytics, or local/session storage.

## Flow

1. `const client = new RunEverythingSessionClient()`
2. `const upload = await client.upload(file)` returns metadata plus `id` and `upload_token`.
3. `const session = await client.createSession(upload.id)` exchanges the one-time upload capability for a session capability.
4. `await client.applications()` lists installed desktop launchers. Pass one returned `id` to `await client.launch(id)`.
5. Poll `await client.screen()` for a PNG `Blob`; create an object URL to display it, and revoke the previous URL after replacing the image.
6. Send pointer and keyboard events with `client.input("click", {x,y,button})`, `client.input("text", {text})`, and `client.input("key", {key})`.
7. Call `await client.stop()` when the user ends the session. The client clears its in-memory session token after a successful stop.

## Display mapping

The virtual display is 1280×800. When the image is scaled in the page, map the pointer location from the displayed element's bounding rectangle to the original desktop size before calling `input("click", ...)`:

```js
const rect = screenElement.getBoundingClientRect();
const x = Math.round((event.clientX - rect.left) * 1280 / rect.width);
const y = Math.round((event.clientY - rect.top) * 800 / rect.height);
await client.input("click", { x, y, button: "left" });
```

The first transport is PNG snapshot polling, not VNC/WebRTC. Keep polling modest (for example, once per second), stop it on session teardown, and handle 401/404 as an expired or revoked session. The frontend must never call `/internal/*` endpoints or receive `RUNEVERYTHING_INTERNAL_TOKEN` / `RUNEVERYTHING_RUNNER_TOKEN`.
