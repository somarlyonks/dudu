# Apple Shortcut (iOS / macOS)

One-tap submission to `dudu` from the Share Sheet (Safari, WeChat, etc.) or your clipboard.

## One-Click Generate & Import (macOS)

Generates a locally signed `.shortcut` pre-filled from `dudu.config.json` and opens it in **Shortcuts.app** (syncs automatically to iPhone/iPad via iCloud):

```bash
# Local Mac only (uses server.host:port & server.apiToken from dudu.config.json)
npm run shortcut -- --open

# For iPhone/iPad over LAN or Tailscale
npm run shortcut -- --url http://<mac-mini-lan-or-tailscale>:8787 --open
```

Click **Add Shortcut** when Shortcuts opens.

Options: `-c <config>`, `--url <base_url>`, `--token <api_token>`, `--name <name>`, `--out <path>`, `--anyone`.

### What the Shortcut Does

1. Receives **URLs / Text / Safari Web Pages / Articles** from the Share Sheet (if run directly without input, falls back to the **Clipboard**).
2. Extracts the first URL from mixed share text (e.g. WeChat share text).
3. Sends `POST <base_url>/jobs` with `Authorization: Bearer <apiToken>` and JSON body `{"url": "<first_url>"}`.
4. Shows a notification with the queued `job_id` or the error response.

## Manual Setup (iOS / macOS)

If you prefer building it by hand in **Shortcuts**:

1. Create a new shortcut (`Send to dudu`) and enable **Show in Share Sheet** (accept `URLs`, `Text`, `Safari web pages`, `Articles`; set *If there's no input* to **Get Clipboard**).
2. Add **Get URLs from** `Shortcut Input`.
3. Add **Get Item from List** → `First Item` from `URLs`.
4. Add **If** `Item from List` `has any value`:
   - Add **Get Contents of URL** (`http://<host>:8787/jobs`):
     - Method: `POST`
     - Headers: `Authorization` = `Bearer <apiToken>`, `Content-Type` = `application/json`
     - Request Body: `JSON` → key `url` (Text) = `Item from List`
   - Add **Get Dictionary Value** for `job_id` in `Contents of URL`.
   - Add **Show Notification** (`Queued: <job_id>`).
5. **Otherwise**: **Show Notification** (`No URL found`).
