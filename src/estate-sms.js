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
export const DEDUPE_TTL_SECONDS = 6 * 60 * 60;
export const DAILY_TEXT_CAP = 8;

// Texts cost money and are for things Atlas could miss on Discord. Only
// these signal classes text on a failure. Everything else that needs Atlas
// stays on Discord, the alerts channel, the drawer and the status page.
export const URGENT_FAILURE_CLASSES = Object.freeze(
  new Set(["infra_health", "alerts", "vault_backups", "quota_cost"]),
);
const URGENT_SERVICES = Object.freeze(new Set(["ramone-uptime-witness"]));
const URGENT_SEVERITIES = Object.freeze(new Set(["critical", "high"]));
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

/**
 * Is this event worth a text? Pure. `attention` is the forward attention.
 *  - infra_health, alerts, vault_backups or quota_cost at failure level
 *  - a failure from the Ramone uptime witness
 *  - a secret scanning alert, or a high or critical advisory naming one of
 *    our repositories
 *  - a labelled delivery drill, so the path can be tested
 *  - any caller that sets `text_alert: true` on an authenticated event
 * CI, deploy, PR and Dependabot failures are never texted.
 */
export function isTextWorthy({ attention, level, signalClass, payload, eventName } = {}) {
  if (!FORWARD_ATTENTION.has(attention)) return false;
  if (payload?.practice === true && payload?.delivery_test === true) return true;
  if (payload?.text_alert === true) return true;
  if (attention === "security") {
    if (eventName === "secret_scanning_alert") return payload?.action !== "resolved";
    const severity = String(
      payload?.security_advisory?.severity ?? payload?.repository_advisory?.severity ?? "",
    ).toLowerCase();
    return URGENT_SEVERITIES.has(severity);
  }
  if (level !== "failure") return false;
  if (URGENT_FAILURE_CLASSES.has(signalClass)) return true;
  return URGENT_SERVICES.has(String(payload?.fields?.service ?? ""));
}

async function sha(text) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return hex(digest).slice(0, 24);
}

/**
 * One text per distinct alert per six hours, and at most eight a day.
 * Best-effort: if storage is unavailable the text is sent rather than lost.
 * Drills are exempt so the path can be tested.
 */
async function withinTextBudget(env, { title, repo }, drill, nowMs) {
  if (drill || !env.NOTIFY_LOG) return true;
  try {
    if (await env.NOTIFY_LOG.get(await dedupeKey(title, repo))) return false;
    const sent = Number((await env.NOTIFY_LOG.get(countKey(nowMs))) || "0");
    return sent < DAILY_TEXT_CAP;
  } catch {
    return true;
  }
}

const dedupeKey = async (title, repo) => `estate-sms:dedupe:${await sha(`${title}|${repo}`)}`;
const countKey = (nowMs) => `estate-sms:count:${new Date(nowMs).toISOString().slice(0, 10)}`;

/** Count a text only once it was actually delivered, so a failed send never uses up the budget. */
async function recordTextSent(env, { title, repo }, drill, nowMs) {
  if (drill || !env.NOTIFY_LOG) return;
  try {
    const sent = Number((await env.NOTIFY_LOG.get(countKey(nowMs))) || "0");
    await env.NOTIFY_LOG.put(await dedupeKey(title, repo), "1", { expirationTtl: DEDUPE_TTL_SECONDS });
    await env.NOTIFY_LOG.put(countKey(nowMs), String(sent + 1), { expirationTtl: 2 * 24 * 60 * 60 });
  } catch {
    // Budget bookkeeping is best-effort.
  }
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
export async function forwardEstateAlert(env, { attention, title, message, repo, urgent = false, drill = false }, now = Date.now(), sleep = (ms) => new Promise((r) => setTimeout(r, ms))) {
  if (!FORWARD_ATTENTION.has(attention) || urgent !== true) return false;
  if (!env.ESTATE_ALERT_WEBHOOK_URL || !env.ATLAS_ESTATE_WEBHOOK_SECRET) return false;
  if (!(await withinTextBudget(env, { title, repo }, drill, now))) return false;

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
    if (result.delivered) await recordTextSent(env, { title, repo }, drill, now);
    await recordOutcome(env, result.delivered, result.detail, new Date().toISOString());
    return result.delivered;
  } catch {
    // Discord has the event already. Do not log the URL or error detail.
    console.error("[atlas-notify] estate text forward failed");
    return false;
  }
}
