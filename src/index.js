const PRODUCT_LINK_HEADERS = new Set(["link", "url", "product link", "product url"]);
const WEBHOOK_STATUSES = new Set(["approved", "out of stock", "under review"]);
const SUMMARY_STATUSES = ["Approved", "Ordered", "Out of Stock"];
const SUMMARY_COLUMNS = ["Item", "Num", "Needed By", "Requested By", "Order Date", "Total"];

function jsonResponse(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json; charset=utf-8" },
  });
}

function textResponse(text, status = 200) {
  return new Response(text, {
    status,
    headers: { "content-type": "text/plain; charset=utf-8" },
  });
}

function constantTimeEqual(left, right) {
  if (left.length !== right.length) return false;
  let difference = 0;
  for (let index = 0; index < left.length; index += 1) {
    difference |= left.charCodeAt(index) ^ right.charCodeAt(index);
  }
  return difference === 0;
}

function base64UrlEncode(value) {
  const bytes = typeof value === "string" ? new TextEncoder().encode(value) : value;
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/=/g, "").replace(/\+/g, "-").replace(/\//g, "_");
}

function pemToArrayBuffer(pem) {
  const encoded = pem.replace(/-----BEGIN PRIVATE KEY-----|-----END PRIVATE KEY-----|\s/g, "");
  const binary = atob(encoded);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) {
    bytes[index] = binary.charCodeAt(index);
  }
  return bytes.buffer;
}

async function createGoogleAccessToken(credentials) {
  const now = Math.floor(Date.now() / 1000);
  const header = base64UrlEncode(JSON.stringify({ alg: "RS256", typ: "JWT" }));
  const claims = base64UrlEncode(JSON.stringify({
    iss: credentials.client_email,
    scope: "https://www.googleapis.com/auth/spreadsheets.readonly",
    aud: credentials.token_uri || "https://oauth2.googleapis.com/token",
    iat: now,
    exp: now + 3600,
  }));
  const unsignedToken = `${header}.${claims}`;
  const key = await crypto.subtle.importKey(
    "pkcs8",
    pemToArrayBuffer(credentials.private_key),
    { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const signature = await crypto.subtle.sign(
    "RSASSA-PKCS1-v1_5",
    key,
    new TextEncoder().encode(unsignedToken),
  );
  const assertion = `${unsignedToken}.${base64UrlEncode(new Uint8Array(signature))}`;
  const tokenUrl = credentials.token_uri || "https://oauth2.googleapis.com/token";
  const response = await fetch(tokenUrl, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
      assertion,
    }),
  });
  const result = await response.json();
  if (!response.ok || !result.access_token) {
    throw new Error(`Google token request failed: ${result.error_description || result.error || response.status}`);
  }
  return result.access_token;
}

async function readSheet(env) {
  if (!env.GOOGLE_SERVICE_ACCOUNT_JSON || !env.GOOGLE_SHEET_ID) {
    throw new Error("Google Sheets credentials are not configured");
  }
  const credentials = JSON.parse(env.GOOGLE_SERVICE_ACCOUNT_JSON);
  const token = await createGoogleAccessToken(credentials);
  const worksheet = env.GOOGLE_WORKSHEET_NAME || "Sheet1";
  const range = encodeURIComponent(`'${worksheet.replace(/'/g, "''")}'`);
  const endpoint = `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(env.GOOGLE_SHEET_ID)}/values/${range}`;
  const response = await fetch(endpoint, {
    headers: { authorization: `Bearer ${token}` },
  });
  const result = await response.json();
  if (!response.ok) {
    throw new Error(`Google Sheets request failed: ${result.error?.message || response.status}`);
  }
  return result.values || [];
}

function findHeaderIndex(headers, names) {
  const matches = [];
  headers.forEach((value, index) => {
    if (names.has(String(value).trim().toLowerCase())) matches.push(index);
  });
  return matches.length === 1 ? matches[0] : -1;
}

function finalUrlSegment(value) {
  try {
    const segments = new URL(value).pathname.split("/").filter(Boolean);
    return segments.at(-1) || "";
  } catch {
    return "";
  }
}

export function matchingEvents(payload, sheetValues) {
  if (!payload || payload.version !== 1 || !Array.isArray(payload.events)) {
    throw new TypeError("Payload must contain version 1 and an events array");
  }
  if (!Array.isArray(sheetValues) || sheetValues.length === 0) return [];

  const headers = sheetValues[0];
  const linkIndex = findHeaderIndex(headers, PRODUCT_LINK_HEADERS);
  const statusIndex = findHeaderIndex(headers, new Set(["status"]));
  if (linkIndex < 0 || statusIndex < 0) {
    throw new Error("The spreadsheet must include one product URL column and one Status column.");
  }

  const productsById = new Map();
  for (const row of sheetValues.slice(1)) {
    const status = String(row[statusIndex] || "").trim();
    const productId = finalUrlSegment(String(row[linkIndex] || "").trim());
    if (productId && WEBHOOK_STATUSES.has(status.toLowerCase())) {
      productsById.set(productId, status);
    }
  }
  return payload.events.flatMap((event) => {
    const variantId = event?.variant?.id;
    const status = variantId == null ? undefined : productsById.get(String(variantId));
    return status ? [[event, status]] : [];
  });
}

function webhookMessage(matches, env) {
  const mention = env.SLACK_USERGROUP_ID ? ` <!subteam^${env.SLACK_USERGROUP_ID}>` : "";
  const lines = matches.map(([event, status]) => {
    const title = event.product?.title || "Product";
    const variant = event.variant?.title ? ` (${event.variant.title})` : "";
    const url = event.url || "";
    const link = url ? `<${url}|${title}${variant}>` : `${title}${variant}`;
    return `• ${link} — ${status}`;
  });
  return `PO status update${mention}\n${lines.join("\n")}`;
}

async function postSlackMessage(env, payload) {
  if (!env.SLACK_BOT_TOKEN) throw new Error("SLACK_BOT_TOKEN is not configured");
  const response = await fetch("https://slack.com/api/chat.postMessage", {
    method: "POST",
    headers: {
      authorization: `Bearer ${env.SLACK_BOT_TOKEN}`,
      "content-type": "application/json; charset=utf-8",
    },
    body: JSON.stringify(payload),
  });
  const result = await response.json();
  if (!response.ok || !result.ok) {
    throw new Error(`Slack chat.postMessage failed: ${result.error || response.status}`);
  }
  return result;
}

function columnIndex(headers, name) {
  return findHeaderIndex(headers, new Set([name.toLowerCase()]));
}

function tableCell(text) {
  return { type: "raw_text", text: String(text || " ") || " " };
}

function itemCell(row, headers) {
  const itemIndex = columnIndex(headers, "item");
  const item = itemIndex >= 0 ? String(row[itemIndex] || "").trim() : "";
  const linkIndex = findHeaderIndex(headers, new Set(["link", "url"]));
  const candidate = linkIndex >= 0 ? String(row[linkIndex] || "").trim() : "";
  const link = /^https?:\/\//i.test(candidate)
    ? candidate
    : row.map((value) => String(value || "").trim()).find((value) => /^https?:\/\//i.test(value)) || "";
  if (item && link && /^https?:\/\//i.test(link)) {
    return {
      type: "rich_text",
      elements: [{
        type: "rich_text_section",
        elements: [{ type: "link", text: item, url: link }],
      }],
    };
  }
  return tableCell(item);
}

function buildSummaryBlocks(sheetValues, groupId) {
  if (!sheetValues.length) {
    return [{ type: "section", text: { type: "mrkdwn", text: "No rows found in the sheet." } }];
  }
  const headers = sheetValues[0];
  const statusIndex = columnIndex(headers, "status");
  if (statusIndex < 0) throw new Error("The spreadsheet must include a Status column.");

  const grouped = new Map(SUMMARY_STATUSES.map((status) => [status, []]));
  for (const row of sheetValues.slice(1)) {
    if (!row?.some((cell) => String(cell).trim())) continue;
    const rawStatus = String(row[statusIndex] || "").trim();
    const status = SUMMARY_STATUSES.find((candidate) => candidate.toLowerCase() === rawStatus.toLowerCase());
    if (status) grouped.get(status).push(row);
  }

  const blocks = [];
  for (const status of SUMMARY_STATUSES) {
    const rows = grouped.get(status);
    if (!rows.length) continue;
    if (status === "Approved") {
      blocks.push({
        type: "section",
        text: { type: "mrkdwn", text: `Approved, Need to Purchase by${groupId ? ` <!subteam^${groupId}>` : ""}` },
      });
    } else if (status === "Ordered") {
      blocks.push({
        type: "section",
        text: { type: "mrkdwn", text: "Ordered, Confirm if Received" },
      });
    } else {
      blocks.push({ type: "header", text: { type: "plain_text", text: status } });
    }

    const selected = SUMMARY_COLUMNS.map((name) => columnIndex(headers, name)).filter((index) => index >= 0);
    const selectedHeaders = selected.length ? selected.map((index) => String(headers[index]).trim()) : headers.map((header) => String(header).trim());
    const visibleIndexes = selected.length ? selected : headers.map((_, index) => index);
    for (let offset = 0; offset < rows.length; offset += 99) {
      const tableRows = [[...selectedHeaders.map(tableCell)]];
      for (const row of rows.slice(offset, offset + 99)) {
        tableRows.push(visibleIndexes.map((index) => {
          const header = String(headers[index]).trim().toLowerCase();
          return header === "item" ? itemCell(row, headers) : tableCell(row[index]);
        }));
      }
      blocks.push({
        type: "table",
        column_settings: selectedHeaders.map((_, index) => ({
          is_wrapped: true,
          ...(index === selectedHeaders.length - 1 ? { align: "right" } : {}),
        })),
        rows: tableRows,
      });
    }
  }
  if (!blocks.length) {
    return [{ type: "section", text: { type: "mrkdwn", text: "No rows found with a recognized status." } }];
  }
  return blocks;
}

async function buildSummaryForEnv(env, groupId = env.SLACK_USERGROUP_ID?.trim()) {
  const values = await readSheet(env);
  return buildSummaryBlocks(values, groupId);
}

async function sendSummary(env, channelId = env.SLACK_NOTIFICATION_CHANNEL_ID) {
  const channel = channelId?.trim();
  if (!channel) throw new Error("Slack destination channel is not configured");
  const blocks = await buildSummaryForEnv(env);
  return postSlackMessage(env, { channel, text: "PO status update", blocks });
}

async function verifySlackRequest(request, rawBody, secret) {
  const timestamp = request.headers.get("x-slack-request-timestamp") || "";
  const signature = request.headers.get("x-slack-signature") || "";
  const seconds = Number(timestamp);
  if (!secret || !Number.isInteger(seconds) || Math.abs(Date.now() / 1000 - seconds) > 300) return false;
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const digest = await crypto.subtle.sign(
    "HMAC",
    key,
    new TextEncoder().encode(`v0:${timestamp}:${rawBody}`),
  );
  return constantTimeEqual(signature, `v0=${[...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("")}`);
}

async function sendResponseUrl(responseUrl, payload) {
  if (!responseUrl) return;
  const response = await fetch(responseUrl, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(payload),
  });
  if (!response.ok) throw new Error(`Slack response_url request failed: ${response.status}`);
}

function scheduleSlackWork(context, work) {
  context.waitUntil(work.catch((error) => {
    console.error("Slack background action failed", error);
  }));
}

async function handleSlackRequest(request, env, context) {
  const rawBody = await request.text();
  if (!await verifySlackRequest(request, rawBody, env.SLACK_SIGNING_SECRET)) {
    return textResponse("Invalid Slack signature", 401);
  }

  const contentType = request.headers.get("content-type") || "";
  if (contentType.includes("application/json")) {
    const body = JSON.parse(rawBody);
    if (body.type === "url_verification") return jsonResponse({ challenge: body.challenge });
    if (body.type === "event_callback" && body.event?.type === "app_mention") {
      const event = body.event;
      scheduleSlackWork(context, (async () => {
        const reply = async (text) => {
          if (!event.channel) return;
          await postSlackMessage(env, {
            channel: event.channel,
            ...(event.thread_ts ? { thread_ts: event.thread_ts } : {}),
            text,
          });
        };
        try {
          await reply("Trying this PO summary");
          await sendSummary(env);
          await reply("PO status summary sent.");
        } catch (error) {
          console.error("Unable to send PO status summary", error);
          await reply(`Unable to send PO summary: ${error.message}`);
          throw error;
        }
      })());
      return textResponse("OK");
    }
    return textResponse("OK");
  }

  const form = new URLSearchParams(rawBody);
  if (form.has("payload")) {
    const payload = JSON.parse(form.get("payload"));
    if (payload.type === "shortcut" && payload.callback_id === "po_status_summary") {
      scheduleSlackWork(context, (async () => {
        try {
          await sendSummary(env);
          await sendResponseUrl(payload.response_url, {
            response_type: "ephemeral",
            text: "PO status summary sent.",
          });
        } catch (error) {
          console.error("Unable to send PO status summary", error);
          await sendResponseUrl(payload.response_url, {
            response_type: "ephemeral",
            text: `Unable to send PO summary: ${error.message}`,
          });
          throw error;
        }
      })());
    }
    return textResponse("OK");
  }

  if (form.get("command") === "/po-summary") {
    scheduleSlackWork(context, (async () => {
      const responseUrl = form.get("response_url");
      try {
        if (!responseUrl) throw new Error("Slack command payload is missing response_url");
        const channelId = form.get("channel_id")?.trim();
        const notificationChannel = env.SLACK_NOTIFICATION_CHANNEL_ID?.trim();
        const groupId = channelId && channelId === notificationChannel
          ? env.SLACK_USERGROUP_ID?.trim()
          : "";
        const blocks = await buildSummaryForEnv(env, groupId);
        await sendResponseUrl(responseUrl, {
          response_type: "in_channel",
          text: "PO status update",
          blocks,
        });
      } catch (error) {
        console.error("Unable to send PO status summary", error);
        await sendResponseUrl(responseUrl, {
          response_type: "ephemeral",
          text: `Unable to send PO summary: ${error.message}`,
        });
      }
    })());
    return jsonResponse({ response_type: "ephemeral", text: "Sending PO status summary." });
  }
  return textResponse("OK");
}

async function handleWebhook(request, env) {
  const secret = env.WEBHOOK_SECRET || "";
  const supplied = request.headers.get("x-webhook-secret") || "";
  if (!secret || !constantTimeEqual(supplied, secret)) {
    return jsonResponse({ error: "Unauthorized" }, 401);
  }

  let payload;
  try {
    payload = await request.json();
  } catch {
    return jsonResponse({ error: "Invalid JSON payload" }, 400);
  }
  if (!payload || payload.version !== 1 || !Array.isArray(payload.events)) {
    return jsonResponse({ error: "Payload must contain version 1 and an events array" }, 400);
  }

  try {
    const sheetValues = await readSheet(env);
    const matches = matchingEvents(payload, sheetValues);
    if (matches.length) {
      await postSlackMessage(env, {
        channel: env.SLACK_NOTIFICATION_CHANNEL_ID,
        text: webhookMessage(matches, env),
        unfurl_links: false,
      });
    }
    return jsonResponse({ status: "ok", matched_events: matches.length });
  } catch (error) {
    console.error("Vendor webhook processing failed", error);
    return jsonResponse({ error: "Unable to process webhook" }, 500);
  }
}

export default {
  async fetch(request, env, context) {
    const path = new URL(request.url).pathname.replace(/\/+$/, "") || "/";
    if (request.method === "GET" && path === "/health") {
      return jsonResponse({ status: "ok" });
    }
    if (request.method === "GET" && path === "/") {
      return textResponse("PO Notifications app ready");
    }
    if (request.method === "POST" && path === "/webhook") {
      return handleWebhook(request, env);
    }
    if (request.method === "POST" && ["/slack/events", "/summary", "/api/index"].includes(path)) {
      try {
        return await handleSlackRequest(request, env, context);
      } catch (error) {
        console.error("Slack request processing failed", error);
        return jsonResponse({ error: "Unable to process Slack request" }, 500);
      }
    }
    return textResponse("Not Found", 404);
  },
};
