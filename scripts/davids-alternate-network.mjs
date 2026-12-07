import { pathToFileURL } from "node:url";
import { parseDavids } from "../src/parsers.js";

// GitHub and Cloudflare share the same D1 snapshot, lease and outbox.
// Retry only the explicit lease-busy response; all other failures stay visible.
export async function ingestWithLeaseRetry({readInventory, submitInventory, sleep, now = Date.now, warn = console.warn}) {
  const retryWindowMs = 105000;
  const retryDelayMs = 10000;
  let deadline = null;
  let attempts = 0;
  for (;;) {
    attempts++;
    // Re-read the origin after a conflict so an older scrape cannot overwrite
    // inventory that the competing execution may have just committed.
    const {html, parsed} = await readInventory();
    const response = await submitInventory(html);
    const result = await response.json().catch(() => null);
    if (response.ok) {
      if (!result?.ok || result?.skipped) throw Error("David's backup ingestion did not complete");
      return {ok: true, parsed: parsed.length, ingested: result.count,
        baseline: Boolean(result.baseline), queuedAlerts: result.alerts ?? 0};
    }
    if (response.status !== 409 || result?.reason !== "already-running" || !result?.skipped) {
      throw Error("David's backup ingestion HTTP " + response.status);
    }
    if (deadline === null) deadline = now() + retryWindowMs;
    if (now() >= deadline) {
      throw Error("David's backup ingestion remained lease-busy after " + attempts + " attempts (HTTP 409)");
    }
    const delay = Math.min(retryDelayMs, deadline - now());
    warn("David's ingestion lease busy; retrying with fresh inventory in " + delay / 1000 + "s (attempt " + attempts + ")");
    await sleep(delay);
  }
}

async function main() {
  const base = (process.env.DVC_MONITOR_BASE_URL || "").replace(/\/$/, "");
  const token = process.env.DVC_MONITOR_INGEST_TOKEN;
  if (!base || !token) throw Error("Worker base URL or ingestion token is not configured");
  const source = "https://dvcrequest.com/dvc-guests/confirmed-reservations-for-rent";
  // Bound the entire recovery, including network calls, within the four-minute job.
  const runSignal = AbortSignal.timeout(195000);
  const result = await ingestWithLeaseRetry({
    async readInventory() {
      const originResponse = await fetch(source, {
        headers: {
          Accept: "text/html,application/xhtml+xml",
          "User-Agent": "Mozilla/5.0 (compatible; DVC-Monitor/2.0)",
        },
        cache: "no-store",
        signal: AbortSignal.any([runSignal, AbortSignal.timeout(22000)]),
      });
      if (!originResponse.ok) throw Error("David's alternate-network HTTP " + originResponse.status);
      const html = await originResponse.text();
      if (html.length > 2_000_000) throw Error("David's page exceeds safe ingestion limit");
      const parsed = parseDavids(html);
      if (!parsed.length) throw Error("David's alternate-network parser found no reservations");
      return {html, parsed};
    },
    submitInventory: html => fetch(base + "/ingest/davids-backup", {
      method: "POST",
      headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
      body: JSON.stringify({html}),
      signal: AbortSignal.any([runSignal, AbortSignal.timeout(30000)]),
    }),
    sleep: ms => new Promise(resolve => setTimeout(resolve, ms)),
  });
  console.log(JSON.stringify(result));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main();
}
