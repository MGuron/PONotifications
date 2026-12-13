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
