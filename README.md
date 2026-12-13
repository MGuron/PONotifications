## TODO
- Add a OOS/price change tracker based on Justin Tervay's webhook based thing

# PO Summary Slack app

This app reads the PO sheet and returns lists of items that need to be approved, purchased, or are out of stock. The app can be run by mentioning it with `@PO Summary` or `/po-summary`. The `/` command will print the result into a message in the channel/DM where it is invoked, @ing the app will print into the purchasing channel

The worksheet must have a header row containing one product URL column named
`Link`, `URL`, `Product Link`, or `Product URL`, plus one `Status` column.
For example:

| Link | Status |
| --- | --- |
| https://andymark.com/products/biocore-frc-scoring-element-pre-order?variant=46355672170668 | Approved |

## Slack setup

1. Create or update the Slack app using `manifest.yaml`, install it in the
   workspace, and copy its bot token.
2. Invite the bot to the channel where notifications should be posted.
3. Create or choose a Slack user group for the notification role and copy its
   group ID. The app mentions the group with a Slack `<!subteam^GROUP_ID>` mention.
4. The `/po-summary` slash command posts the summary in the channel or DM where
   it was invoked. It only includes the user-group mention when run in the
   configured notification channel. Shortcuts and app mentions continue to
   post to the configured notification channel.

## Configuration

Set these environment variables in the deployment environment:

| Variable | Description |
| --- | --- |
| `SLACK_BOT_TOKEN` | Bot token for the installed Slack app (`xoxb-...`). |
| `SLACK_SIGNING_SECRET` | Signing secret used to verify Slack requests. |
| `SLACK_USERGROUP_ID` | Slack user group ID to notify. |
| `SLACK_NOTIFICATION_CHANNEL_ID` | Channel ID where the bot posts notifications. |
| `WEBHOOK_SECRET` | Shared secret required in the `X-Webhook-Secret` request header. |
| `GOOGLE_SERVICE_ACCOUNT_JSON` | Google service account credentials as a JSON string. |
| `GOOGLE_SHEET_ID` | ID of the spreadsheet containing product rows. |
| `GOOGLE_WORKSHEET_NAME` | Worksheet tab name; defaults to `Sheet1`. |

Share the spreadsheet with the service account email as a Viewer.

## Deploy to Cloudflare Workers

The Worker is implemented in `src/index.js` and configured by `wrangler.toml`.
It uses Cloudflare Workers Web APIs and does not install or run the Python
packages in `requirements.txt`.

1. Install Wrangler with `npm install`.
2. Authenticate with Cloudflare using `npx wrangler login`.
3. Add each secret from the configuration table with
   `npx wrangler secret put SECRET_NAME`. Paste the service-account JSON as one
   JSON value.
4. Deploy with `npm run deploy`. Wrangler reports the deployed Worker URL.
5. Replace `YOUR-WORKER-DOMAIN` in `manifest.yaml` with the deployed domain,
   then update the Slack app's Events API and Interactivity request URLs and
   reinstall/re-authorize the app if Slack requests it. Both callback URLs end
   in `/slack/events`.
6. Configure the vendor webhook to send `POST` requests to
   `https://YOUR-WORKER-DOMAIN/webhook`, with the JSON payload and
   `X-Webhook-Secret` header.
7. Check `https://YOUR-WORKER-DOMAIN/health`; a healthy deployment returns
   `{"status":"ok"}`.

For local development, create `.dev.vars` with the same key/value pairs as the
Worker secrets. Do not commit that file. Run `npm run dev` to start Wrangler
locally and `npm test` to run the Worker unit tests.

## Webhook payload

The endpoint accepts version 1 payloads in the following shape:

```json
{
  "version": 1,
  "events": [
    {
      "id": 1234,
      "type": "price_change",
      "occurred_at": "2026-10-05T16:00:00.000Z",
      "url": "https://vendordiff.com/v/wcp/3-gear/7",
      "vendor": { "slug": "wcp", "name": "WCP" },
      "product": {
        "id": 3,
        "title": "Gear",
        "image_url": "https://cdn.example.com/gear.png"
      },
      "variant": { "id": 7, "title": "12T", "sku": "WCP-0001" },
      "price_cents": 1200,
      "old_price_cents": 1000,
      "old_title": null
    }
  ]
}
```

Send the shared secret as `X-Webhook-Secret`. Non-matching events return HTTP
200 without posting to Slack; invalid payloads return HTTP 400.

## Routes

| Route | Purpose |
| --- | --- |
| `GET /health` | Health check returning `{"status":"ok"}`. |
| `POST /webhook` | Vendor product events; requires `X-Webhook-Secret`. |
| `POST /slack/events` | Slack Events API and interactive requests; Slack signatures are verified. |
| `POST /summary` | Alias for Slack requests used by existing app configurations. |
