import assert from "node:assert/strict";
import worker from "../src/index.js";
import { shouldDispatchDavidsBackup } from "../src/davids-backup-dispatch.js";
import { parseDavids } from "../src/parsers.js";

const now = new Date("2026-11-10T15:00:00Z");
const ago = minutes => new Date(now.getTime() - minutes * 60000).toISOString();
assert.equal(shouldDispatchDavidsBackup(null, now), true);
assert.equal(shouldDispatchDavidsBackup(ago(3), now), false);
assert.equal(shouldDispatchDavidsBackup(ago(4), now), true);

const sample = '<a href="/dvc-guests/confirmed-reservations-for-rent/10052397">Request Now</a> ' +
  'Oct 26, 2026 - Oct 29, 2026 3 nights Saratoga Springs Resort &amp; Spa One Bedroom - Standard Request Now ' +
  'Total Cost (Points): 90 Price Per Point: $16 Total Cost (USD): $1,440 Sleeps: 5';
assert.equal(parseDavids(sample).length, 1);

const env = { DB: {}, INGEST_TOKEN: "test-ingest-token" };
async function ingest(html, auth = "Bearer test-ingest-token") {
  return worker.fetch(new Request("https://worker.invalid/ingest/davids-backup", {
    method: "POST",
    headers: { Authorization: auth, "Content-Type": "application/json" },
    body: JSON.stringify({ html }),
  }), env);
}
assert.equal((await ingest(sample, "Bearer wrong-token")).status, 401);
assert.equal((await ingest("")).status, 400);
assert.equal((await ingest("not a confirmed reservation page")).status, 422);
console.log("David's alternate-network authentication and parsing tests passed");

 
// Regression: a legitimate 90-second Worker lease must not make the GitHub
// recovery fail or cause it to re-submit an older inventory after the conflict.
const { ingestWithLeaseRetry } = await import("../scripts/davids-alternate-network.mjs");
const response = (status, body) => new Response(JSON.stringify(body), { status });
const busy = () => response(409, { ok: false, skipped: true, reason: "already-running" });
let clock = 0;
let readCount = 0;
const submissions = [];
const warnings = [];
const result = await ingestWithLeaseRetry({
  readInventory: async () => ({ html: String(++readCount), parsed: [1, 2] }),
  submitInventory: async html => {
    submissions.push(html);
    return clock < 90000 ? busy() : response(200, { ok: true, count: 2, alerts: 1 });
  },
  sleep: async ms => { clock += ms; },
  now: () => clock,
  warn: msg => warnings.push(msg),
});
assert.equal(clock, 90000);
assert.equal(result.ingested, 2);
assert.equal(result.queuedAlerts, 1);
assert.equal(new Set(submissions).size, submissions.length);
assert.equal(readCount, submissions.length);
assert.equal(warnings.length, submissions.length - 1);

clock = 0;
await assert.rejects(ingestWithLeaseRetry({
  readInventory: async () => ({ html: sample, parsed: [1] }),
  submitInventory: async () => busy(),
  sleep: async ms => { clock += ms; },
  now: () => clock,
  warn: () => {},
}), /remained lease-busy/);
assert.equal(clock, 105000);

for (const status of [401, 422, 500, 409]) {
  let attempts = 0;
  await assert.rejects(ingestWithLeaseRetry({
    readInventory: async () => ({ html: sample, parsed: [1] }),
    submitInventory: async () => {
      attempts++;
      return response(status, { ok: false, reason: "other" });
    },
    sleep: async () => assert.fail("Non-lease errors must not retry"),
  }), new RegExp("HTTP " + status));
  assert.equal(attempts, 1);
}
await assert.rejects(ingestWithLeaseRetry({
  readInventory: async () => ({ html: sample, parsed: [1] }),
  submitInventory: async () => response(200, { ok: true, skipped: true }),
  sleep: async () => assert.fail("Skipped ingestion must not report success"),
}), /did not complete/);
console.log("David's lease recovery and failure visibility tests passed");
