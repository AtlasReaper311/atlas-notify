/**
 * Arc IV: forward events that need Atlas to the Ramone text route.
 *
 * Discord already receives every event. This adds one more best-effort
 * delivery for the two attention classes that justify a text: needs_you
 * and security. Practice, machine_silent and informational events are
 * never forwarded. The target is Hermes' own webhook route on SPECULAR-CORE
 * (SMS only), reached through a public hostname on the ramone tunnel.
 *
 * Secrets (set with wrangler secret put, never in source):
 *   ESTATE_ALERT_WEBHOOK_URL      full URL of the Hermes estate_sms route
 *   ATLAS_ESTATE_WEBHOOK_SECRET   shared HMAC secret
 *
 * A Core-down alert cannot reach Hermes because Hermes runs on Core. That
 * case stays on Discord by design.
 */

import { classifyAttention } from "./attention.js";
import { applyReport, applyTransition, entryId, loadEntry, saveEntry } from "./drawer.js";

export const FORWARD_ATTENTION = Object.freeze(new Set(["needs_you", "security"]));
export const MESSAGE_MAX = 200;
export const FORWARD_TIMEOUT_MS = 5000;

/**
 * Attention class used for the text decision. It is the recorded class,
 * except for a labelled delivery drill: an authenticated event that sets
 * both `practice` and `delivery_test` is recorded as practice (so the
 * status page, drawer and digest ignore it) but is still texted, so the
 * path from atlas-notify to the phone can be proven without a real
 * failure. Either flag alone changes nothing.
 */
export function forwardAttention(input) {
  const recorded = classifyAttention(input);
  const payload = input?.payload;
  if (
    recorded === "practice" &&
    payload?.practice === true &&
    payload?.delivery_test === true
  ) {
    return "needs_you";
  }
  return recorded;
}

function hex(buffer) {
  return [...new Uint8Array(buffer)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** HMAC-SHA256 over `${timestamp}.${rawBody}`, hex encoded. */
export async function signEstateBody(secret, timestamp, rawBody) {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey(
    "raw",
    enc.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  return hex(await crypto.subtle.sign("HMAC", key, enc.encode(`${timestamp}.${rawBody}`)));
}

function clip(value, max) {
  const text = String(value ?? "").replace(/\s+/g, " ").trim();
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

export const RETRY_DELAY_MS = 2000;
export const FORWARD_REF = "estate-sms-forward";

async function attempt(env, payload, now) {
  const ts = String(Math.floor(now / 1000));
  const body = JSON.stringify({ ...payload, ts });
  const signature = await signEstateBody(env.ATLAS_ESTATE_WEBHOOK_SECRET, ts, body);
  try {
    const response = await fetch(env.ESTATE_ALERT_WEBHOOK_URL, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-webhook-event": "atlas_estate_alert",
        "x-webhook-timestamp": ts,
        "x-webhook-signature-v2": signature,
      },
      body,
      signal: AbortSignal.timeout(FORWARD_TIMEOUT_MS),
    });
    if (response.ok) return { delivered: true };
    // A 4xx means the request itself is wrong, so a retry cannot help.
    return { delivered: false, retryable: response.status >= 500, detail: `HTTP ${response.status}` };
  } catch {
    return { delivered: false, retryable: true, detail: "no response" };
  }
}

/**
 * Record or clear the "text route is broken" drawer entry. Best-effort.
 */
async function recordOutcome(env, delivered, detail, nowIso) {
  if (!env.NOTIFY_LOG) return;
  try {
    const id = await entryId("other", "atlas-notify", FORWARD_REF);
    const existing = await loadEntry(env.NOTIFY_LOG, id);
    if (delivered) {
      if (existing && existing.state !== "fixed") {
        const moved = applyTransition(existing, "fixed", "a later text was delivered", nowIso);
        if (moved.ok) await saveEntry(env.NOTIFY_LOG, moved.entry);
      }
      return;
    }
    const report = {
      kind: "other",
      repo: "atlas-notify",
      ref: FORWARD_REF,
      summary: `A text alert could not be delivered (${detail}). Discord still got the event.`,
      cause_class: "text_forward_failed",
    };
    await saveEntry(env.NOTIFY_LOG, applyReport(existing, id, report, nowIso));
  } catch {
    console.error("[atlas-notify] estate text drawer update failed");
  }
}

/**
 * Send one text. A 5xx or no response is retried once after a short wait.
 * If it still fails, a drawer entry makes it visible on the status page;
 * a later success marks that entry fixed. Never throws.
 * @returns {Promise<boolean>} true when the route reported delivery.
 */
export async function forwardEstateAlert(env, { attention, title, message, repo }, now = Date.now(), sleep = (ms) => new Promise((r) => setTimeout(r, ms))) {
  if (!FORWARD_ATTENTION.has(attention)) return false;
  if (!env.ESTATE_ALERT_WEBHOOK_URL || !env.ATLAS_ESTATE_WEBHOOK_SECRET) return false;

  try {
    const payload = {
      event_type: "atlas_estate_alert",
      title: clip(title, 120),
      message: clip(message, MESSAGE_MAX),
      repo: clip(repo, 120),
      attention,
    };
    let result = await attempt(env, payload, now);
    if (!result.delivered && result.retryable) {
      await sleep(RETRY_DELAY_MS);
      result = await attempt(env, payload, now + RETRY_DELAY_MS);
    }
    if (!result.delivered) {
      console.error("[atlas-notify] estate text forward failed", result.detail);
    }
    await recordOutcome(env, result.delivered, result.detail, new Date().toISOString());
    return result.delivered;
  } catch {
    // Discord has the event already. Do not log the URL or error detail.
    console.error("[atlas-notify] estate text forward failed");
    return false;
  }
}
