import test from "node:test";
import assert from "node:assert/strict";

import worker, { matchingEvents } from "../src/index.js";

test("matches variants only for supported product statuses", () => {
  const sheet = [
    ["Product URL", "Status"],
    ["https://example.com/products/123", "Approved"],
    ["https://example.com/products/456", "Waiting"],
    ["https://example.com/products/789/", "Under Review"],
  ];
  const payload = {
    version: 1,
    events: [{ variant: { id: 123 } }, { variant: { id: 456 } }, { variant: { id: 789 } }],
  };

  assert.deepEqual(matchingEvents(payload, sheet).map(([, status]) => status), ["Approved", "Under Review"]);
});

test("rejects unsupported payload versions", () => {
  assert.throws(
    () => matchingEvents({ version: 2, events: [] }, [["Link", "Status"]]),
    /version 1/,
  );
});

test("health endpoint returns the expected JSON without secrets", async () => {
  const response = await worker.fetch(new Request("https://worker.example/health"), {});
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { status: "ok" });
});

test("webhook rejects an incorrect secret before parsing the request body", async () => {
  const response = await worker.fetch(
    new Request("https://worker.example/webhook", {
      method: "POST",
      headers: { "x-webhook-secret": "wrong" },
      body: "not json",
    }),
    { WEBHOOK_SECRET: "correct" },
  );
  assert.equal(response.status, 401);
});

test("Slack endpoints reject unsigned requests", async () => {
  const response = await worker.fetch(
    new Request("https://worker.example/slack/events", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ type: "url_verification", challenge: "test" }),
    }),
    { SLACK_SIGNING_SECRET: "secret" },
    { waitUntil() {} },
  );
  assert.equal(response.status, 401);
});

test("Slack endpoint accepts a correctly signed URL verification request", async () => {
  const timestamp = String(Math.floor(Date.now() / 1000));
  const body = JSON.stringify({ type: "url_verification", challenge: "challenge-value" });
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode("secret"),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const digest = await crypto.subtle.sign(
    "HMAC",
    key,
    new TextEncoder().encode(`v0:${timestamp}:${body}`),
  );
  const signature = `v0=${[...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("")}`;
  const response = await worker.fetch(
    new Request("https://worker.example/slack/events", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-slack-request-timestamp": timestamp,
        "x-slack-signature": signature,
      },
      body,
    }),
    { SLACK_SIGNING_SECRET: "secret" },
    { waitUntil() {} },
  );
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { challenge: "challenge-value" });
});

test("slash command mentions the user group only in the configured channel", async () => {
  const signingKey = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode("signing-secret"),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const rsaKeys = await crypto.subtle.generateKey(
    {
      name: "RSASSA-PKCS1-v1_5",
      modulusLength: 2048,
      publicExponent: new Uint8Array([1, 0, 1]),
      hash: "SHA-256",
    },
    true,
    ["sign", "verify"],
  );
  const privateKeyBytes = new Uint8Array(await crypto.subtle.exportKey("pkcs8", rsaKeys.privateKey));
  const privateKeyBase64 = btoa(String.fromCharCode(...privateKeyBytes));
  const privateKey = `-----BEGIN PRIVATE KEY-----\n${privateKeyBase64.match(/.{1,64}/g).join("\n")}\n-----END PRIVATE KEY-----`;
  const previousFetch = globalThis.fetch;
  const commandResponses = [];
  let backgroundWork;

  globalThis.fetch = async (input, init = {}) => {
    const url = typeof input === "string" ? input : input.url;
    if (url === "https://oauth2.googleapis.com/token") {
      return Response.json({ access_token: "google-test-token" });
    }
    if (url.startsWith("https://sheets.googleapis.com/")) {
      return Response.json({ values: [["Status", "Item"], ["Approved", "Gear"]] });
    }
    if (url === "https://slack.com/api/chat.postMessage") {
      throw new Error("Slash command should not call chat.postMessage");
    }
    if (url === "https://slack.example/response") {
      commandResponses.push(JSON.parse(init.body));
      return new Response("ok");
    }
    throw new Error(`Unexpected fetch URL: ${url}`);
  };

  try {
    for (const channelId of ["D-invocation", "C-other", "C-configured"]) {
      const timestamp = String(Math.floor(Date.now() / 1000));
      const commandBody = new URLSearchParams({
        command: "/po-summary",
        channel_id: channelId,
        response_url: "https://slack.example/response",
      }).toString();
      const digest = await crypto.subtle.sign(
        "HMAC",
        signingKey,
        new TextEncoder().encode(`v0:${timestamp}:${commandBody}`),
      );
      const signature = `v0=${[...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("")}`;
      const response = await worker.fetch(
        new Request("https://worker.example/slack/events", {
          method: "POST",
          headers: {
            "content-type": "application/x-www-form-urlencoded",
            "x-slack-request-timestamp": timestamp,
            "x-slack-signature": signature,
          },
          body: commandBody,
        }),
        {
          SLACK_SIGNING_SECRET: "signing-secret",
          SLACK_USERGROUP_ID: "S123",
          SLACK_NOTIFICATION_CHANNEL_ID: "C-configured",
          GOOGLE_SERVICE_ACCOUNT_JSON: JSON.stringify({
            client_email: "worker@example.iam.gserviceaccount.com",
            private_key: privateKey,
          }),
          GOOGLE_SHEET_ID: "test-sheet",
        },
        { waitUntil(promise) { backgroundWork = promise; } },
      );

      assert.equal(response.status, 200);
      await backgroundWork;
    }

    assert.equal(commandResponses.length, 3);
    for (const commandResponse of commandResponses) {
      assert.equal(commandResponse.response_type, "in_channel");
      assert.equal(commandResponse.text, "PO status update");
      assert.ok(Array.isArray(commandResponse.blocks));
    }
    assert.ok(!JSON.stringify(commandResponses[0].blocks).includes("<!subteam^S123>"));
    assert.ok(!JSON.stringify(commandResponses[1].blocks).includes("<!subteam^S123>"));
    assert.ok(JSON.stringify(commandResponses[2].blocks).includes("<!subteam^S123>"));
  } finally {
    globalThis.fetch = previousFetch;
  }
});
