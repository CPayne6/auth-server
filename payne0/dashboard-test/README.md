# Payne0 dashboard browser tests

Serve the three static files in `../dashboard/` at `/admin/` on the Payne0 issuer origin. The dashboard uses the same-origin owner-authorized API at `/admin/api/apps` and the nested `/permissions` and `/roles` collections for one app at a time. Collection reads return `{ items: [...] }`. Writes use JSON, the browser's Origin, and `X-Payne0-Request: dashboard`. The UI never receives signing keys or app secrets.

The fixture server and its sample records exist only in this test directory. The browser suite blocks non-fixture network requests. Run it with Node 22 and an installed Chromium-family browser.

```sh
npm ci
PAYNE0_TEST_BROWSER=/path/to/chromium npm test
```

Set `PAYNE0_SCREENSHOT_DIR` to a local directory if you want desktop, mobile, and role-editor screenshots. The suite exercises app, permission and role creation and editing, explicit app selection, empty and denied views, error recovery, URL validation, and keyboard interaction.
