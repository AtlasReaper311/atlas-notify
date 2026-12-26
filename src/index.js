/**
 * atlas-notify
 *
 * Centralised event router for the Atlas Systems stack. Every service
 * POSTs events here; this Worker normalises them into Discord embeds
 * and forwards them to routed Discord webhooks. It also persists a rolling
 * window of recent events to KV so the Lab page can render a Failure
 * log, the historical companion to the home page's "is it up now"
 * indicator.
 *
 * Three inbound dialects share one NOTIFY_TOKEN secret:
 *   1. Atlas envelope  { source, ... }  with  Authorization: Bearer <token>
 *   2. Native GitHub webhooks, detected via X-GitHub-Event and verified
 *      with HMAC SHA-256 (X-Hub-Signature-256)
 *   3. Cloudflare notification webhooks, verified via cf-webhook-auth
 *
 * Channel routing (v1.1.0): an envelope's signal_class selects its
 * Discord webhook via CLASS_WEBHOOK_SECRETS; unknown or unconfigured
 * classes fall back to the default webhook. This is the routing seam
 * NOTIFY_SIGNAL_CLASS was reserved for; consumers never change.
 *
 * Design rule: a malformed or unknown payload should degrade into a
 * visible warning embed, never a silent drop or a crash. The only hard
 * rejections are auth failures and unparseable envelope bodies.
 */

import { handleMeta } from "./_meta.js";
import { ATTENTION_CLASSES, classifyAttention } from "./attention.js";
import { forwardAttention, forwardEstateAlert, isTextWorthy } from "./estate-sms.js";
import {
  DRAWER_STATES,
  applyReport,
  applyTransition,
  entryId,
  loadEntries,
  loadEntry,
  saveEntry,
  summarise,
  validateReport,
} from "./drawer.js";
import {
  HEARTBEAT_KEY,
  computeStatus,
  renderStatusHtml,
} from "./status.js";

// ctx is absent in unit tests (worker.fetch is called with just request+env).
// Fall back to awaiting inline so behaviour is identical in tests, and
// fire-and-forget in production.
function defer(ctx, promise) {
  if (ctx && typeof ctx.waitUntil === "function") ctx.waitUntil(promise);
  else promise.catch(() => {});
}

// Brand palette as Discord embed colours (decimal RGB).
// Source of truth: atlas-brand.md.
const COLOURS = {
  success: 0x4ade80, // status green
  failure: 0xe24b4a, // error red
  warning: 0xf5a623, // brand amber doubles as the warning tone
  info: 0xaaa9a0, // dim text grey for neutral events
};

const FOOTER = { text: "atlas-notify // api.atlas-systems.uk" };

// Discord hard limits. Exceeding any of these makes the whole request 400,
// so every formatter routes its strings through truncate().
const LIMITS = {
  title: 256,
  description: 4096,
  fieldName: 256,
  fieldValue: 1024,
};

// Reject oversized bodies before doing any work. 64 KB is far beyond any
// legitimate event payload and keeps a hostile caller from burning CPU time.
const MAX_BODY_BYTES = 64 * 1024;

// Recent-events ring buffer. Stored as a single JSON array under one KV
// key. The single-key design is retained only for reading historical
// entries: it lost history exactly when history mattered most. KV
// read-modify-write is not atomic, and a dependency-bump batch lands
// many events within seconds, so concurrent writers each read the same
// stale array and the last write wins. Observed on 2026-08-18: the live
// buffer held 25 events whose history began precisely at a five-event
// burst spanning six seconds, despite a 200 entry cap, no expiry, and a
// measured rate near 24 events/day that should have filled roughly
// eight days.
//
// Events are now written under one key per UTC day. A burst can still
// lose entries inside its own day, but it can no longer erase earlier
// days, which is what turned a busy day into a blind digest. Reads walk
// day keys newest-first and stop once the page is full, so the common
// request stays at one or two KV reads.
const RECENT_KEY = "notify:recent:v1";
const RECENT_DAY_PREFIX = "notify:recent:v2:";
const RECENT_MAX = 200;
// Per-day cap. At the observed ~227 bytes per entry, 500 entries is
// about 111 KB against KV's 25 MB value ceiling.
const RECENT_DAY_MAX = 500;
// How many day keys a read will walk before giving up, which preserves
// roughly the history depth the old 200 entry cap was aiming for.
const RECENT_DAY_SPAN = 8;
const RECENT_PAGE_DEFAULT = 10;
// Raised from 50. The daily digest reads this endpoint for a whole day
// of events, and the old ceiling silently truncated a busy day's window
// no matter how much history the buffer actually held.
const RECENT_PAGE_MAX = 200;
const GITHUB_SECURITY_ADVISORY_DEDUPE_TTL_SECONDS = 30 * 60;

const VALID_LEVELS = new Set(["success", "info", "warning", "failure"]);
const VALID_ATTENTION = new Set(ATTENTION_CLASSES);

const META = {
  name: "atlas-notify",
  description:
    "Centralised event router for the Atlas Systems stack: payload dialects in, Discord embeds out",
  version: "1.2.0",
  endpoints: [
    { method: "POST", path: "/notify", description: "Deliver an event into the Discord pipeline; Bearer NOTIFY_TOKEN required" },
    { method: "GET", path: "/notify/recent", description: "Recent events feed with optional ?limit=, ?level= and ?attention= filters" },
    { method: "GET", path: "/notify/status", description: "Estate status: all_good, something_wrong or unknown" },
    { method: "GET", path: "/notify/drawer", description: "Drawer of failed deploys, PRs and posts, optional ?state=" },
    { method: "POST", path: "/notify/drawer", description: "Report or transition a drawer entry; Bearer NOTIFY_TOKEN required" },
    { method: "POST", path: "/notify/heartbeat", description: "Record a checker heartbeat; Bearer NOTIFY_TOKEN required" },
    { method: "GET", path: "/notify/health", description: "Unauthenticated liveness probe" },
    { method: "GET", path: "/notify/_meta", description: "This document" },
  ],
  source: "https://github.com/AtlasReaper311/atlas-notify",
};

export default {
  async scheduled(_event, env, ctx) {
    defer(ctx, runMorningCheck(env));
  },

  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const meta = handleMeta(url, META);
    if (meta) return meta;

    // Preflight for any endpoint under this Worker. Browsers send this
    // before a cross-origin POST (and sometimes before a GET with
    // custom headers), so it has to be answered before any route-specific
    // auth or method checks run, or the real request never gets sent.
    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: corsHeaders(request) });
    }

    // Liveness probe for Uptime Kuma. Deliberately unauthenticated and
    // side-effect free: it confirms the Worker is routed and running,
    // nothing more.
    if (request.method === "GET" && url.pathname.endsWith("/health")) {
      return json(
        200,
        { ok: true, service: "atlas-notify" },
        corsHeaders(request),
      );
    }

    // Recent events feed for the Lab page Failure log. Read-only,
    // unauthenticated (same trust posture as /pulse, the data is
    // already destined for a public webhook), CORS-restricted to the
    // site origins so other sites can't quietly build on this cache.
    if (request.method === "GET" && url.pathname.endsWith("/notify/recent")) {
      return handleRecent(url, env, corsHeaders(request));
    }

    // Arc IV: drawer, heartbeat and status. Reads are unauthenticated like
    // /notify/recent. Writes need the same bearer token as POST /notify.
    if (url.pathname.endsWith("/notify/status") && request.method === "GET") {
      return handleStatus(request, env, corsHeaders(request));
    }
    if (url.pathname.endsWith("/notify/drawer") && request.method === "GET") {
      return handleDrawerList(url, env, corsHeaders(request));
    }
    if (
      request.method === "POST" &&
      (url.pathname.endsWith("/notify/drawer") ||
        url.pathname.endsWith("/notify/heartbeat"))
    ) {
      return handleAuthedWrite(request, url, env, corsHeaders(request));
    }

    // API index. Lets a visitor discover every live endpoint under this
    // hostname without reading source. Unauthenticated and side-effect free.
    if (
      request.method === "GET" &&
      (url.pathname === "/" || url.pathname === "")
    ) {
      const data = {
        service: "Atlas Systems API",
        generatedAt: new Date().toISOString(),
        endpoints: [
          // atlas-notify
          {
            method: "GET",
            path: "/",
            worker: "atlas-notify",
            description: "This index",
          },
          {
            method: "POST",
            path: "/notify",
            worker: "atlas-notify",
            description:
              "Deliver an event into the Discord pipeline (auth required)",
          },
          {
            method: "GET",
            path: "/notify/recent",
            worker: "atlas-notify",
            description: "Recent events feed (optional ?limit=, ?level=)",
          },
          {
            method: "GET",
            path: "/notify/health",
            worker: "atlas-notify",
            description: "Liveness probe, unauthenticated",
          },
          // github-pulse
          {
            method: "GET",
            path: "/pulse",
            worker: "github-pulse",
            description: "Aggregate GitHub stats across the account, KV-cached",
          },
          {
            method: "GET",
            path: "/pulse?repo=<name>",
            worker: "github-pulse",
            description: "Stats for one repository in detail",
          },
          {
            method: "GET",
            path: "/pulse/heatmap",
            worker: "github-pulse",
            description: "Per-day commit counts for the last 90 days",
          },
          // site-pulse
          {
            method: "GET",
            path: "/site-pulse",
            worker: "site-pulse",
            description: "Site visit stats for the last 24h, KV-cached",
          },
          {
            method: "GET",
            path: "/site-pulse/weekly",
            worker: "site-pulse",
            description: "Rolling 7-day visit total from daily snapshots",
          },
          {
            method: "GET",
            path: "/site-pulse/health",
            worker: "site-pulse",
            description: "Liveness probe, unauthenticated",
          },
          // deploy-watch
          {
            method: "GET",
            path: "/deploy-watch/latest",
            worker: "deploy-watch",
            description:
              "Latest Cloudflare Pages deploy snapshot (used by homepage)",
          },
          {
            method: "GET",
            path: "/deploy-watch/health",
            worker: "deploy-watch",
            description: "Liveness probe, unauthenticated",
          },
          {
            method: "GET",
            path: "/deploy-watch/run",
            worker: "deploy-watch",
            description: "Manually trigger a deploy check (auth required)",
          },
        ],
        repos: {
          "atlas-notify": "https://github.com/AtlasReaper311/atlas-notify",
          "github-pulse": "https://github.com/AtlasReaper311/github-pulse",
          "site-pulse": "https://github.com/AtlasReaper311/site-pulse",
          "deploy-watch": "https://github.com/AtlasReaper311/deploy-watch",
        },
      };

      const accept = request.headers.get("accept") || "";
      if (accept.includes("text/html")) {
        return new Response(renderIndexHtml(data), {
          status: 200,
          headers: {
            "content-type": "text/html; charset=utf-8",
            ...corsHeaders(request),
          },
        });
      }

      return json(200, data, corsHeaders(request));
    }

    if (request.method !== "POST") {
      return json(
        405,
        { ok: false, error: "POST events to this endpoint" },
        { Allow: "POST", ...corsHeaders(request) },
      );
    }

    // Fail loudly on misconfiguration. A router that silently swallows
    // events because a secret is missing is worse than one that errors.
    if (!env.DISCORD_WEBHOOK_URL) {
      return json(
        500,
        { ok: false, error: "DISCORD_WEBHOOK_URL secret is not set" },
        corsHeaders(request),
      );
    }
    if (!env.NOTIFY_TOKEN) {
      return json(
        500,
        { ok: false, error: "NOTIFY_TOKEN secret is not set" },
        corsHeaders(request),
      );
    }

    const declaredLength = Number(request.headers.get("content-length") || 0);
    if (declaredLength > MAX_BODY_BYTES) {
      return json(
        413,
        { ok: false, error: "payload too large" },
        corsHeaders(request),
      );
    }

    // The body can only be read once, and GitHub HMAC verification needs
    // the exact raw bytes, so read text here and parse JSON later.
    const rawBody = await request.text();
    if (rawBody.length > MAX_BODY_BYTES) {
      return json(
        413,
        { ok: false, error: "payload too large" },
        corsHeaders(request),
      );
    }

    const auth = await authenticate(request, rawBody, env.NOTIFY_TOKEN);
    if (!auth.ok) {
      return json(401, { ok: false, error: auth.reason }, corsHeaders(request));
    }

    let payload;
    try {
      payload = JSON.parse(rawBody);
    } catch {
      if (auth.dialect === "cloudflare") {
        // Cloudflare sends a plain-text ping when you save a webhook
        // destination. Accepting it as an info embed lets the destination
        // verify on the first try instead of failing setup.
        payload = null;
      } else {
        return json(
          400,
          { ok: false, error: "body is not valid JSON" },
          corsHeaders(request),
        );
      }
    }

    // Build the embed. A formatter bug must not take the router down, so
    // any exception degrades to a fallback embed that still surfaces the
    // raw event in Discord where a human will see it.
    let embed;
    let eventLabel;
    try {
      ({ embed, eventLabel } = buildEmbed(
        auth.dialect,
        request,
        payload,
        rawBody,
      ));
    } catch (err) {
      embed = fallbackEmbed(auth.dialect, rawBody, err);
      eventLabel = "formatter-error";
    }

    // persist_only skips Discord only when using the default webhook.
    // Dedicated channel webhooks (ramone, infra_health, rag_queries)
    // always post regardless.
    //
    // This map is the channel routing NOTIFY_SIGNAL_CLASS was designed
    // for: consumers set the class as a var, this table decides the
    // destination, and a class without a configured secret degrades to
    // the default webhook instead of dropping the event. Adding a
    // channel is one entry here plus one `wrangler secret put`.
    // Envelope callers set signal_class explicitly. Native GitHub webhooks
    // cannot, so derive it from the event type: dependency/security alerts go
    // to the deps_security channel, issues and review requests to reviews.
    let signalClass = payload?.signal_class ?? null;
    const githubEventName =
      auth.dialect === "github" ? request.headers.get("x-github-event") : null;
    if (auth.dialect === "github" && !signalClass) {
      signalClass = githubSignalClass(githubEventName, payload);
    }
    const CLASS_WEBHOOK_SECRETS = {
      ramone: "RAMONE_WEBHOOK_URL",
      infra_health: "INFRA_HEALTH_WEBHOOK_URL",
      rag_queries: "RAG_QUERIES_WEBHOOK_URL",
      // Estate-wide pipeline channels. Each class is one entry here plus one
      // `wrangler secret put`; an unset secret degrades to the default
      // webhook rather than dropping the event.
      cicd: "CICD_WEBHOOK_URL",
      site_deploy: "SITE_DEPLOY_WEBHOOK_URL",
      api_deploy: "API_DEPLOY_WEBHOOK_URL",
      alerts: "ALERTS_WEBHOOK_URL",
      deps_security: "DEPS_SECURITY_WEBHOOK_URL",
      security_advisory: "SECURITY_ADVISORIES_WEBHOOK_URL",
      reviews: "REVIEWS_WEBHOOK_URL",
      quota_cost: "QUOTA_COST_WEBHOOK_URL",
      reliability: "RELIABILITY_WEBHOOK_URL",
      gardener: "GARDENER_WEBHOOK_URL",
      vault_backups: "VAULT_BACKUPS_WEBHOOK_URL",
      digest: "DIGEST_WEBHOOK_URL",
      // Opt-in repo chatter: pushes, PRs, branch deletes. Never falls back
      // to the default channel; see isLogOnlyGitHub below.
      github_activity: "GITHUB_ACTIVITY_WEBHOOK_URL",
    };
    const classSecretName = CLASS_WEBHOOK_SECRETS[signalClass];
    const webhookUrl =
      (classSecretName && env[classSecretName]) || env.DISCORD_WEBHOOK_URL;

    if (await shouldSuppressDuplicateGitHubEvent(env, githubEventName, payload)) {
      return json(
        200,
        { ok: true, dialect: auth.dialect, event: eventLabel, deduped: true },
        corsHeaders(request),
      );
    }

    // Routine GitHub traffic is recorded for the digest and status page but
    // not posted unless an opt-in channel exists. Routine Dependabot pull
    // requests never post; genuine security alerts keep their own class.
    if (isLogOnlyGitHub(auth.dialect, githubEventName, signalClass, env, payload)) {
      defer(ctx, persistRecent(env, auth.dialect, eventLabel, embed, signalClass, payload, githubEventName));
      if (githubEventName === "push") defer(ctx, purgePulseCache(env));
      return json(
        200,
        { ok: true, dialect: auth.dialect, event: eventLabel, persisted: true },
        corsHeaders(request),
      );
    }

    if (
      payload?.persist_only === true &&
      webhookUrl === env.DISCORD_WEBHOOK_URL
    ) {
      defer(ctx, persistRecent(env, auth.dialect, eventLabel, embed, signalClass, payload, githubEventName));
      return json(
        200,
        { ok: true, dialect: auth.dialect, event: eventLabel, persisted: true },
        corsHeaders(request),
      );
    }

    const discord = await fetch(webhookUrl, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ embeds: [embed] }),
    });

    if (!discord.ok) {
      // Pass Discord's rate-limit hint through so a well-behaved caller
      // can back off instead of hammering the webhook.
      const headers = { ...corsHeaders(request) };
      const retryAfter = discord.headers.get("retry-after");
      if (retryAfter) headers["Retry-After"] = retryAfter;
      return json(
        502,
        {
          ok: false,
          error: "Discord rejected the webhook",
          discordStatus: discord.status,
        },
        headers,
      );
    }
    if (
      auth.dialect === "github" &&
      request.headers.get("x-github-event") === "push"
    ) {
      defer(ctx, purgePulseCache(env));
    }

    // Failure mirror: every failure also lands in the dedicated alerts
    // channel, so one phone push on that single channel covers the whole
    // estate while the topical channels stay muted. Best-effort and deduped
    // so a failure already routed to the alerts channel is not posted twice.
    if (
      colourToLevel(embed?.color) === "failure" &&
      env.ALERTS_WEBHOOK_URL &&
      webhookUrl !== env.ALERTS_WEBHOOK_URL
    ) {
      defer(ctx, mirrorToAlerts(env.ALERTS_WEBHOOK_URL, embed));
    }

    // Persist a compact summary of this event to the recent-events ring
    // buffer for the Lab Failure log. Best-effort: any KV failure must
    // not propagate to the caller, since the event has already been
    // delivered to Discord and Discord is the source of truth.
    defer(ctx, persistRecent(env, auth.dialect, eventLabel, embed, signalClass, payload, githubEventName));

    // Arc IV: needs_you and security events also go to the Ramone text
    // route. Best-effort, after Discord has the event, and a no-op unless
    // both secrets are set.
    {
      const forwardInput = {
        level: colourToLevel(embed?.color),
        signalClass,
        payload,
        title: embed?.title || "",
        eventName: githubEventName,
      };
      const forwardAtt = forwardAttention(forwardInput);
      defer(
        ctx,
        forwardEstateAlert(env, {
          attention: forwardAtt,
          urgent: isTextWorthy({ ...forwardInput, attention: forwardAtt, eventName: githubEventName }),
          drill: payload?.practice === true && payload?.delivery_test === true,
          title: embed?.title || "",
          message: stripCodeFences(embed?.description || ""),
          repo: payload?.repo ?? payload?.repository?.full_name ?? "",
        }),
      );
    }

    return json(
      200,
      { ok: true, dialect: auth.dialect, event: eventLabel },
      corsHeaders(request),
    );
  },
};

/* ------------------------------------------------------------------ */
/* Recent events store + read endpoint                                 */
/* ------------------------------------------------------------------ */

/**
 * GET /notify/recent, last N events as JSON for the Lab page.
 * Query params:
 *   ?limit=<1..50>          how many to return (default 10)
 *   ?level=<success|info|warning|failure>   filter by level (optional,
 *                                           repeatable: ?level=warning&level=failure)
 */
/**
 * Collect recent events newest-first across per-day keys.
 *
 * Walks back one UTC day at a time and stops as soon as the requested
 * page is full, so an ordinary Lab page poll costs one or two KV reads
 * rather than a fixed fan-out. The legacy single key is appended last
 * so history written before the per-day split stays visible until it
 * ages out of the window naturally.
 */
async function readRecentWindow(env, limit, matches = null) {
  const collected = [];
  // With a filter, the page is full when enough events MATCH, not enough
  // events exist. Stopping on the raw count filtered a short window and could
  // return nothing while older matching events were still stored.
  const enough = () =>
    (matches ? collected.filter(matches).length : collected.length) >= limit;
  const cursor = new Date();
  for (let back = 0; back < RECENT_DAY_SPAN; back += 1) {
    const key = `${RECENT_DAY_PREFIX}${cursor.toISOString().slice(0, 10)}`;
    const raw = await env.NOTIFY_LOG.get(key);
    if (raw) collected.push(...safeParseArray(raw));
    if (enough()) return collected;
    cursor.setUTCDate(cursor.getUTCDate() - 1);
  }
  const legacy = await env.NOTIFY_LOG.get(RECENT_KEY);
  if (legacy) collected.push(...safeParseArray(legacy));
  return collected.slice(0, RECENT_MAX * RECENT_DAY_SPAN);
}

async function handleRecent(url, env, cors) {
  if (!env.NOTIFY_LOG) {
    // KV not bound, fail informatively rather than silently empty.
    return json(
      503,
      { ok: false, error: "NOTIFY_LOG KV not bound; see wrangler.toml" },
      cors,
    );
  }

  const limit = clampInt(
    url.searchParams.get("limit"),
    1,
    RECENT_PAGE_MAX,
    RECENT_PAGE_DEFAULT,
  );
  const levelParams = url.searchParams
    .getAll("level")
    .filter((l) => VALID_LEVELS.has(l));
  const wantLevels = levelParams.length ? new Set(levelParams) : null;
  const attentionParams = url.searchParams
    .getAll("attention")
    .filter((a) => VALID_ATTENTION.has(a));
  const wantAttention = attentionParams.length ? new Set(attentionParams) : null;

  // Declared without an initial value so the catch branch is the only
  // other place that assigns it, keeps the linter happy and avoids
  // a dead initial assignment.
  let events;
  const matches =
    wantLevels || wantAttention
      ? (e) =>
          (!wantLevels || wantLevels.has(e.level)) &&
          (!wantAttention || wantAttention.has(e.attention))
      : null;
  try {
    events = await readRecentWindow(env, limit, matches);
  } catch {
    events = [];
  }

  const byLevel = wantLevels
    ? events.filter((e) => wantLevels.has(e.level))
    : events;
  // Events stored before the attention field existed have none, so they
  // never match an attention filter instead of being guessed at.
  const filtered = wantAttention
    ? byLevel.filter((e) => wantAttention.has(e.attention))
    : byLevel;
  const sliced = filtered.slice(0, limit);

  // Always include the available level set so a frontend can render
  // accurate filter chips without a second round trip.
  const counts = {};
  for (const e of events) counts[e.level] = (counts[e.level] || 0) + 1;
  const attentionCounts = {};
  for (const e of events) {
    if (e.attention) {
      attentionCounts[e.attention] = (attentionCounts[e.attention] || 0) + 1;
    }
  }

  return new Response(
    JSON.stringify({
      ok: true,
      generatedAt: new Date().toISOString(),
      total: events.length,
      returned: sliced.length,
      levelCounts: counts,
      attentionCounts,
      events: sliced,
    }),
    {
      status: 200,
      headers: {
        ...cors,
        "content-type": "application/json",
        // 60s browser cache: the panel polls; we don't want every reload
        // to be a KV read either. The frontend can bypass with ?t=.
        "Cache-Control": "public, max-age=60",
      },
    },
  );
}

/**
 * Append a compact summary of the event to the recent ring buffer.
 * Stores the smallest useful shape: enough for a UI line, not enough
 * to leak payload contents. Discord is the rich view; this is the
 * historical companion.
 *
 * Note on concurrency: KV is eventually consistent and read-modify-write
 * is not atomic. With one Worker instance and event rates measured in
 * dozens/day, the practical loss is ~zero. If two events arrive in the
 * same millisecond, one overwrites; that's acceptable for a Failure
 * log whose source of truth is Discord.
 */
function recentDayKey(isoTimestamp) {
  const parsed = Date.parse(isoTimestamp);
  const day = Number.isFinite(parsed) ? new Date(parsed) : new Date();
  return `${RECENT_DAY_PREFIX}${day.toISOString().slice(0, 10)}`;
}

async function persistRecent(
  env,
  dialect,
  eventLabel,
  embed,
  signalClass,
  payload = null,
  eventName = null,
) {
  if (!env.NOTIFY_LOG) return;
  try {
    const level = colourToLevel(embed?.color);
    const summary = {
      ts: embed?.timestamp || new Date().toISOString(),
      level,
      dialect,
      event: eventLabel,
      // The routing class is already resolved for this event, so
      // persisting it lets a consumer filter on the same authority the
      // router used instead of pattern matching a title. The digest
      // needs exactly this to drop dependency traffic from its window.
      signal_class: signalClass ?? null,
      // Arc IV: does this event need Atlas, or is it only history.
      attention: classifyAttention({
        level,
        signalClass,
        payload,
        title: embed?.title || "",
        eventName,
      }),
      title: embed?.title || "",
      // Description can be a code-fenced raw body for fallback embeds;
      // trim hard so the ring buffer stays small.
      message: truncate(stripCodeFences(embed?.description || ""), 280),
    };

    const key = recentDayKey(summary.ts);
    const raw = await env.NOTIFY_LOG.get(key);
    const existing = raw ? safeParseArray(raw) : [];
    existing.unshift(summary);
    if (existing.length > RECENT_DAY_MAX) existing.length = RECENT_DAY_MAX;
    await env.NOTIFY_LOG.put(key, JSON.stringify(existing));
  } catch {
    // Keep history writes best-effort, but make failures visible without
    // logging event content or storage error details.
    console.error("[atlas-notify] recent-event persistence failed");
  }
}

// Post an already-built embed to the alerts webhook. Best-effort: the event
// has already reached its topical channel, so a mirror failure is swallowed
// rather than surfaced to the caller.
async function mirrorToAlerts(webhookUrl, embed) {
  try {
    await fetch(webhookUrl, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ embeds: [embed] }),
    });
  } catch {
    // Nothing useful to do here; the topical delivery already succeeded.
  }
}

function colourToLevel(color) {
  if (color === COLOURS.success) return "success";
  if (color === COLOURS.failure) return "failure";
  if (color === COLOURS.warning) return "warning";
  return "info";
}

function stripCodeFences(s) {
  return String(s)
    .replace(/```[a-z]*\n?/gi, "")
    .replace(/```/g, "")
    .trim();
}

function safeParseArray(raw) {
  try {
    const v = JSON.parse(raw);
    return Array.isArray(v) ? v : [];
  } catch {
    return [];
  }
}

function clampInt(raw, min, max, fallback) {
  const n = Number(raw);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.floor(n)));
}

/* ------------------------------------------------------------------ */
/* Authentication                                                      */
/* ------------------------------------------------------------------ */

/**
 * Identify the caller's dialect from headers and verify the shared token.
 * GitHub gets HMAC verification because that is its native mechanism;
 * everything else compares the token directly in constant time.
 */
async function authenticate(request, rawBody, token) {
  const githubEvent = request.headers.get("x-github-event");
  if (githubEvent) {
    const signature = request.headers.get("x-hub-signature-256");
    if (!signature) return { ok: false, reason: "missing X-Hub-Signature-256" };
    const valid = await verifyGitHubSignature(rawBody, signature, token);
    return valid
      ? { ok: true, dialect: "github" }
      : { ok: false, reason: "GitHub signature verification failed" };
  }

  const cfAuth = request.headers.get("cf-webhook-auth");
  if (cfAuth !== null) {
    return timingSafeEqual(cfAuth, token)
      ? { ok: true, dialect: "cloudflare" }
      : { ok: false, reason: "cf-webhook-auth mismatch" };
  }

  const bearer = (request.headers.get("authorization") || "").replace(
    /^Bearer\s+/i,
    "",
  );
  if (!bearer)
    return { ok: false, reason: "missing Authorization: Bearer token" };
  return timingSafeEqual(bearer, token)
    ? { ok: true, dialect: "envelope" }
    : { ok: false, reason: "bearer token mismatch" };
}

/**
 * Constant-time string comparison. A naive === short-circuits on the
 * first differing byte, which leaks timing information an attacker can
 * use to recover the token byte by byte. XOR-accumulating over the full
 * length removes that signal. Length mismatch returns early; leaking the
 * token's length is accepted practice (HMAC libraries do the same).
 */
function timingSafeEqual(a, b) {
  const enc = new TextEncoder();
  const bufA = enc.encode(a);
  const bufB = enc.encode(b);
  if (bufA.byteLength !== bufB.byteLength) return false;
  let diff = 0;
  for (let i = 0; i < bufA.byteLength; i++) diff |= bufA[i] ^ bufB[i];
  return diff === 0;
}

/**
 * Verify GitHub's HMAC SHA-256 signature over the raw request body.
 * The webhook secret on the GitHub side must equal NOTIFY_TOKEN.
 */
async function verifyGitHubSignature(rawBody, signatureHeader, token) {
  const expectedHex = signatureHeader.replace(/^sha256=/, "");
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey(
    "raw",
    enc.encode(token),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const mac = await crypto.subtle.sign("HMAC", key, enc.encode(rawBody));
  const actualHex = [...new Uint8Array(mac)]
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
  return timingSafeEqual(actualHex, expectedHex);
}

/* ------------------------------------------------------------------ */
/* Embed construction                                                  */
/* ------------------------------------------------------------------ */

function buildEmbed(dialect, request, payload, rawBody) {
  if (dialect === "github") {
    const eventName = request.headers.get("x-github-event");
    return {
      embed: formatGitHubEvent(eventName, payload),
      eventLabel: `github:${eventName}`,
    };
  }

  if (dialect === "cloudflare") {
    return {
      embed: formatCloudflareNotification(payload, rawBody),
      eventLabel: "cloudflare",
    };
  }

  // Envelope dialect: the caller declares its source explicitly.
  // signal_class wins the formatter lookup when it has a bespoke
  // formatter (ramone does); a class without one falls back to the
  // payload's source formatter, so infra_health and rag_queries render
  // through the generic `alert` shape while still labelling the ring
  // buffer with their class. Without this fallback, every new routing
  // class would land in the "Unrecognised source" warning path.
  const source = payload?.signal_class ?? payload?.source;
  const formatter =
    ENVELOPE_FORMATTERS[source] ?? ENVELOPE_FORMATTERS[payload?.source];
  if (formatter) {
    return { embed: formatter(payload), eventLabel: source };
  }

  // Unknown sources still get delivered. The router's job is visibility;
  // rejecting events from a service someone wired up tomorrow would
  // create exactly the blind spot this layer exists to remove.
  return {
    embed: {
      title: truncate(
        `Unrecognised source: ${source ?? "(none)"}`,
        LIMITS.title,
      ),
      description: codeBlock(rawBody, LIMITS.description),
      color: COLOURS.warning,
      footer: FOOTER,
      timestamp: new Date().toISOString(),
    },
    eventLabel: "unknown-source",
  };
}

/**
 * Formatters for the Atlas envelope dialect. Each takes the parsed
 * payload and returns a complete Discord embed. Adding a new event type
 * to the stack means adding one entry here and nothing else.
 */
const ENVELOPE_FORMATTERS = {
  pages_deploy(p) {
    const ok = p.status === "success";
    return {
      title: truncate(
        `Pages deploy ${ok ? "succeeded" : "failed"}: ${p.project ?? "unknown project"}`,
        LIMITS.title,
      ),
      color: ok ? COLOURS.success : COLOURS.failure,
      fields: compactFields([
        { name: "Branch", value: inlineCode(p.branch), inline: true },
        { name: "Commit", value: inlineCode(shortSha(p.commit)), inline: true },
        { name: "URL", value: p.url, inline: false },
      ]),
      footer: FOOTER,
      timestamp: new Date().toISOString(),
    };
  },

  ramone(p) {
    const colour =
      p.level === "failure"
        ? COLOURS.failure
        : p.level === "warning"
          ? COLOURS.warning
          : COLOURS.info;
    const fields = [];
    if (p.fields?.prompt_chars)
      fields.push({
        name: "Prompt",
        value: `${p.fields.prompt_chars} chars`,
        inline: true,
      });
    if (p.fields?.answer_chars)
      fields.push({
        name: "Answer",
        value: `${p.fields.answer_chars} chars`,
        inline: true,
      });
    if (p.fields?.latency_ms)
      fields.push({
        name: "Latency",
        value: `${p.fields.latency_ms}ms`,
        inline: true,
      });
    if (p.fields?.sources_used != null)
      fields.push({
        name: "Sources",
        value: String(p.fields.sources_used),
        inline: true,
      });
    if (p.fields?.ip_hash)
      fields.push({
        name: "IP hash",
        value: inlineCode(p.fields.ip_hash),
        inline: true,
      });
    if (p.fields?.reason)
      fields.push({
        name: "Reason",
        value: inlineCode(p.fields.reason),
        inline: true,
      });
    if (p.fields?.prompt)
      fields.push({
        name: "Question",
        value: p.fields.prompt.slice(0, 200),
        inline: false,
      });
    return {
      title: truncate(p.title ?? "ramone event", LIMITS.title),
      description: truncate(p.message ?? "", LIMITS.description),
      color: colour,
      fields: compactFields(fields),
      footer: FOOTER,
      timestamp: new Date().toISOString(),
    };
  },

  docker_health(p) {
    // healthy -> green, unhealthy -> red, anything transitional -> amber.
    const colour =
      p.new_state === "healthy"
        ? COLOURS.success
        : p.new_state === "unhealthy"
          ? COLOURS.failure
          : COLOURS.warning;
    return {
      title: truncate(
        `Container health: ${p.container ?? "unknown"}`,
        LIMITS.title,
      ),
      description: truncate(
        `${p.old_state ?? "unknown"} -> ${p.new_state ?? "unknown"}`,
        LIMITS.description,
      ),
      color: colour,
      fields: compactFields([
        { name: "Host", value: inlineCode(p.host), inline: true },
      ]),
      footer: FOOTER,
      timestamp: new Date().toISOString(),
    };
  },

  github_push(p) {
    return {
      title: truncate(`Push to ${p.repo ?? "unknown repo"}`, LIMITS.title),
      description: truncate(p.message ?? "", LIMITS.description),
      color: COLOURS.info,
      fields: compactFields([
        { name: "Branch", value: inlineCode(p.branch), inline: true },
        { name: "Author", value: p.author, inline: true },
      ]),
      footer: FOOTER,
      timestamp: new Date().toISOString(),
    };
  },

  "atlas-watch"(p) {
    const colour = COLOURS[p.level] ?? COLOURS.warning;
    const labels = { path: "Page", status: "Result" };
    return {
      title: truncate(p.title ?? "Atlas Watch", LIMITS.title),
      description: truncate(p.message ?? "", LIMITS.description),
      color: colour,
      fields: compactFields(
        Object.entries(p.fields ?? {}).map(([name, value]) => ({
          name: labels[name] ?? name,
          value: name === "status" && value === "none" ? "No response" : String(value),
          inline: true,
        })),
      ),
      footer: { text: "atlas-watch" },
      timestamp: new Date().toISOString(),
    };
  },

  alert(p) {
    const colour =
      COLOURS[p.level] ??
      (p.level === "error" ? COLOURS.failure : COLOURS.info);
    return {
      title: truncate(p.title ?? "Alert", LIMITS.title),
      description: truncate(p.message ?? "", LIMITS.description),
      color: colour,
      fields: compactFields(
        Object.entries(p.fields ?? {}).map(([name, value]) => ({
          name,
          value: String(value),
          inline: true,
        })),
      ),
      footer: FOOTER,
      timestamp: new Date().toISOString(),
    };
  },

  /**
   * atlas-daily-digest emits its own source name when a digest could not
   * be written. It carries the standard alert fields, so it renders
   * through the alert formatter instead of the "Unrecognised source" card.
   */
  "atlas-daily-digest"(p) {
    return ENVELOPE_FORMATTERS.alert(p);
  },

  /**
   * Reliability transitions from the atlas-api-public evaluator. The
   * producer owns deduplication, cooldown, and storm suppression; this
   * formatter only renders the bounded evidence it is handed: the
   * transition, budget position, burn rates, and the runbook reference.
   * A wide field like the runbook path renders full-width; the compact
   * numbers stay inline.
   */
  reliability(p) {
    const colour =
      COLOURS[p.level] ??
      (p.level === "error" ? COLOURS.failure : COLOURS.info);
    const fields = [];
    const wide = new Set(["runbook", "services", "dedup_key"]);
    for (const [name, value] of Object.entries(p.fields ?? {})) {
      fields.push({ name, value: String(value), inline: !wide.has(name) });
    }
    return {
      title: truncate(p.title ?? "Reliability event", LIMITS.title),
      description: truncate(p.message ?? "", LIMITS.description),
      color: colour,
      fields: compactFields(fields),
      footer: FOOTER,
      timestamp: new Date().toISOString(),
    };
  },
};

/**
 * Native GitHub webhook events. Only ping and push get rich treatment;
 * any other event the repo is configured to send still lands in Discord
 * as a neutral embed rather than vanishing.
 */
function formatGitHubEvent(eventName, payload) {
  if (eventName === "ping") {
    return {
      title: truncate(
        `Webhook connected: ${payload?.repository?.full_name ?? "GitHub"}`,
        LIMITS.title,
      ),
      description: truncate(payload?.zen ?? "", LIMITS.description),
      color: COLOURS.success,
      footer: FOOTER,
      timestamp: new Date().toISOString(),
    };
  }

  if (eventName === "push") {
    const repo = payload?.repository?.full_name ?? "unknown repo";
    const branch = (payload?.ref ?? "").replace("refs/heads/", "");

    // A branch deletion arrives as a push with deleted=true and no
    // head_commit. Worth flagging in amber: deletions are usually
    // intentional but occasionally a force-push accident.
    if (payload?.deleted) {
      return {
        title: truncate(`Branch deleted on ${repo}`, LIMITS.title),
        description: truncate(inlineCode(branch), LIMITS.description),
        color: COLOURS.warning,
        footer: FOOTER,
        timestamp: new Date().toISOString(),
      };
    }

    const head = payload?.head_commit;
    return {
      title: truncate(`Push to ${repo}`, LIMITS.title),
      description: truncate(firstLine(head?.message), LIMITS.description),
      color: COLOURS.info,
      fields: compactFields([
        { name: "Branch", value: inlineCode(branch), inline: true },
        {
          name: "Author",
          value: head?.author?.name ?? payload?.pusher?.name,
          inline: true,
        },
        {
          name: "Commit",
          value: head?.url
            ? `[${shortSha(head?.id)}](${head.url})`
            : inlineCode(shortSha(head?.id)),
          inline: true,
        },
        { name: "Compare", value: payload?.compare, inline: false },
      ]),
      footer: FOOTER,
      timestamp: new Date().toISOString(),
    };
  }

  if (eventName === "dependabot_alert") {
    const a = payload?.alert ?? {};
    const action = payload?.action ?? "updated";
    const pkg = a?.dependency?.package?.name ?? "dependency";
    const sev =
      a?.security_vulnerability?.severity ??
      a?.security_advisory?.severity ??
      "unknown";
    const resolved = ["fixed", "dismissed", "auto_dismissed"].includes(action);
    // An open package alert is a review-queue warning, not an estate failure.
    // Failure colour is what mirrors an event onto the alerts channel and what
    // atlas-blackbox seals. Resolved alerts stay green. Secret scanning and
    // high or critical security advisories stay red on their own paths.
    return {
      title: truncate(
        `Dependabot alert ${action}: ${payload?.repository?.full_name ?? ""}`,
        LIMITS.title,
      ),
      description: truncate(a?.security_advisory?.summary ?? "", LIMITS.description),
      color: resolved ? COLOURS.success : COLOURS.warning,
      fields: compactFields([
        { name: "Package", value: pkg, inline: true },
        { name: "Severity", value: sev, inline: true },
        { name: "Link", value: a?.html_url, inline: false },
      ]),
      footer: FOOTER,
      timestamp: new Date().toISOString(),
    };
  }

  if (eventName === "security_advisory") {
    const advisory =
      payload?.security_advisory ??
      payload?.repository_advisory ??
      payload?.advisory ??
      {};
    const action = payload?.action ?? "updated";
    const repo = payload?.repository?.full_name;
    const title =
      advisory?.summary ??
      advisory?.description ??
      advisory?.ghsa_id ??
      advisory?.cve_id ??
      "GitHub security advisory";
    const severity = advisory?.severity ?? "unknown";
    const withdrawn = ["withdrawn", "unpublished"].includes(action);
    // A global advisory with no repository is not about this estate. It
    // stays in its channel in the neutral colour so it is neither mirrored to
    // alerts nor sealed as a failure.
    const global = !repo;
    return {
      title: truncate(
        `Security advisory ${action}: ${repo ?? advisory?.ghsa_id ?? "GitHub"}`,
        LIMITS.title,
      ),
      description: truncate(title, LIMITS.description),
      color: withdrawn
        ? COLOURS.success
        : global
          ? COLOURS.info
          : ["critical", "high"].includes(String(severity).toLowerCase())
          ? COLOURS.failure
          : ["medium", "moderate", "low"].includes(String(severity).toLowerCase())
            ? COLOURS.warning
            : COLOURS.info,
      fields: compactFields([
        { name: "Severity", value: severity, inline: true },
        { name: "GHSA", value: advisory?.ghsa_id, inline: true },
        { name: "CVE", value: advisory?.cve_id, inline: true },
        { name: "Repo", value: repo, inline: true },
        { name: "Link", value: securityAdvisoryUrl(advisory), inline: false },
      ]),
      footer: FOOTER,
      timestamp: new Date().toISOString(),
    };
  }

  if (eventName === "secret_scanning_alert") {
    const action = payload?.action ?? "updated";
    const kind =
      payload?.alert?.secret_type_display_name ??
      payload?.alert?.secret_type ??
      "secret";
    return {
      title: truncate(
        `Secret scanning ${action}: ${payload?.repository?.full_name ?? ""}`,
        LIMITS.title,
      ),
      description: truncate(`Detected type: ${kind}`, LIMITS.description),
      color: action === "resolved" ? COLOURS.success : COLOURS.failure,
      fields: compactFields([
        { name: "Link", value: payload?.alert?.html_url, inline: false },
      ]),
      footer: FOOTER,
      timestamp: new Date().toISOString(),
    };
  }

  if (eventName === "issues") {
    const action = payload?.action ?? "";
    const issue = payload?.issue ?? {};
    return {
      title: truncate(
        `Issue ${action}: ${payload?.repository?.full_name ?? ""} #${issue?.number ?? "?"}`,
        LIMITS.title,
      ),
      description: truncate(issue?.title ?? "", LIMITS.description),
      color: action === "closed" ? COLOURS.success : COLOURS.info,
      fields: compactFields([
        { name: "Author", value: issue?.user?.login, inline: true },
        { name: "Link", value: issue?.html_url, inline: false },
      ]),
      footer: FOOTER,
      timestamp: new Date().toISOString(),
    };
  }

  if (eventName === "pull_request") {
    const action = payload?.action ?? "";
    const pr = payload?.pull_request ?? {};
    const verb = action === "review_requested" ? "Review requested" : `PR ${action}`;
    const merged = action === "closed" && pr?.merged;
    return {
      title: truncate(
        `${verb}: ${payload?.repository?.full_name ?? ""} #${pr?.number ?? "?"}`,
        LIMITS.title,
      ),
      description: truncate(pr?.title ?? "", LIMITS.description),
      color: merged ? COLOURS.success : COLOURS.info,
      fields: compactFields([
        { name: "Author", value: pr?.user?.login, inline: true },
        { name: "Link", value: pr?.html_url, inline: false },
      ]),
      footer: FOOTER,
      timestamp: new Date().toISOString(),
    };
  }

  return {
    title: truncate(`GitHub event: ${eventName}`, LIMITS.title),
    description: truncate(
      payload?.repository?.full_name ?? "",
      LIMITS.description,
    ),
    color: COLOURS.info,
    footer: FOOTER,
    timestamp: new Date().toISOString(),
  };
}

/**
 * Derive the routing signal_class for a native GitHub webhook event so that
 * security and review events reach their dedicated channels. Returns null for
 * events that should stay in the default channel.
 */
function githubSignalClass(eventName, payload) {
  switch (eventName) {
    case "dependabot_alert":
    case "secret_scanning_alert":
    case "repository_vulnerability_alert":
      return "deps_security";
    case "security_advisory":
      return "security_advisory";
    case "issues":
      return ["opened", "reopened"].includes(payload?.action)
        ? "reviews"
        : "github_activity";
    case "pull_request": {
      const login = payload?.pull_request?.user?.login ?? "";
      if (login === "dependabot[bot]") {
        return ["opened", "reopened", "closed"].includes(payload?.action)
          ? "deps_security"
          : "github_activity";
      }
      return payload?.action === "review_requested" ? "reviews" : "github_activity";
    }
    case "ping":
      // A connection test should stay visible in the default channel.
      return null;
    default:
      return "github_activity";
  }
}

/**
 * True for native GitHub events that should be recorded but not posted.
 * github_activity posts only when GITHUB_ACTIVITY_WEBHOOK_URL is set.
 * A routine Dependabot pull request (class deps_security, event
 * pull_request) never posts; dependabot_alert and friends are unaffected.
 * A global security_advisory with no repository is record-only too.
 */
function isLogOnlyGitHub(dialect, eventName, signalClass, env, payload) {
  if (dialect !== "github") return false;
  // GitHub's security_advisory webhook fires for every reviewed advisory in
  // the global database. Only one that names a repository of ours is news.
  if (eventName === "security_advisory" && !payload?.repository?.full_name) {
    return true;
  }
  if (signalClass === "github_activity") return !env.GITHUB_ACTIVITY_WEBHOOK_URL;
  return signalClass === "deps_security" && eventName === "pull_request";
}

/**
 * Cloudflare notification webhooks carry loosely structured payloads
 * that vary by alert type, so this formatter is deliberately defensive:
 * take whatever name/text exists and infer severity from the words.
 */
function formatCloudflareNotification(payload, rawBody) {
  const name = payload?.name ?? "Cloudflare notification";
  const text = payload?.text ?? (payload ? JSON.stringify(payload) : rawBody);
  const lower = String(text).toLowerCase();
  const colour = /fail|error|down/.test(lower)
    ? COLOURS.failure
    : /success|resolved|deploy/.test(lower)
      ? COLOURS.success
      : COLOURS.info;
  return {
    title: truncate(name, LIMITS.title),
    description: truncate(String(text), LIMITS.description),
    color: colour,
    footer: FOOTER,
    timestamp: new Date().toISOString(),
  };
}

/** Last-resort embed when a formatter throws. */
function fallbackEmbed(dialect, rawBody, err) {
  return {
    title: truncate(
      `Event received (${dialect}) but formatting failed`,
      LIMITS.title,
    ),
    description: codeBlock(rawBody, LIMITS.description),
    color: COLOURS.warning,
    fields: compactFields([
      {
        name: "Formatter error",
        value: String(err?.message ?? err),
        inline: false,
      },
    ]),
    footer: FOOTER,
    timestamp: new Date().toISOString(),
  };
}

/* ------------------------------------------------------------------ */
/* Small helpers                                                       */
/* ------------------------------------------------------------------ */

function truncate(value, max) {
  const s = String(value ?? "");
  return s.length <= max ? s : s.slice(0, max - 3) + "...";
}

function inlineCode(value) {
  return value ? `\`${truncate(value, 100)}\`` : value;
}

function codeBlock(value, max) {
  // Reserve room for the fences so truncation never breaks the block.
  const body = truncate(value, max - 8);
  return "```json\n" + body + "\n```";
}

function shortSha(sha) {
  return sha ? String(sha).slice(0, 7) : sha;
}

function firstLine(message) {
  return message ? String(message).split("\n")[0] : "";
}

const ALLOWED_ORIGINS = [
  "https://atlas-systems.uk",
  "https://www.atlas-systems.uk",
  "https://status.atlas-systems.uk",
];

function corsHeaders(request) {
  const origin = request.headers.get("Origin");
  const headers = {
    Vary: "Origin",
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": "Authorization, Content-Type",
    "Access-Control-Max-Age": "86400",
  };
  if (origin && ALLOWED_ORIGINS.includes(origin)) {
    headers["Access-Control-Allow-Origin"] = origin;
  }
  return headers;
}

async function purgePulseCache(env) {
  if (!env.PULSE_PURGE_URL || !env.PULSE_PURGE_TOKEN) return;
  try {
    await fetch(env.PULSE_PURGE_URL, {
      method: "POST",
      headers: { Authorization: `Bearer ${env.PULSE_PURGE_TOKEN}` },
    });
  } catch {
    // best-effort; the hourly TTL is still the fallback if this fails
  }
}

async function shouldSuppressDuplicateGitHubEvent(env, eventName, payload) {
  if (!env.NOTIFY_LOG || eventName !== "security_advisory") return false;

  const advisory =
    payload?.security_advisory ??
    payload?.repository_advisory ??
    payload?.advisory ??
    {};
  const fingerprint = JSON.stringify({
    eventName,
    action: payload?.action ?? "",
    repo: payload?.repository?.full_name ?? "",
    ghsa: advisory?.ghsa_id ?? "",
    cve: advisory?.cve_id ?? "",
    url: securityAdvisoryUrl(advisory) ?? "",
    summary: advisory?.summary ?? advisory?.description ?? "",
  });
  const key = `notify:dedupe:github-security-advisory:${await sha256Hex(fingerprint)}`;

  try {
    if (await env.NOTIFY_LOG.get(key)) return true;
    await env.NOTIFY_LOG.put(key, "1", {
      expirationTtl: GITHUB_SECURITY_ADVISORY_DEDUPE_TTL_SECONDS,
    });
  } catch {
    return false;
  }
  return false;
}

function securityAdvisoryUrl(advisory) {
  return (
    advisory?.html_url ??
    advisory?.url ??
    advisory?.references?.[0]?.url ??
    advisory?.references?.[0] ??
    null
  );
}

async function sha256Hex(value) {
  const enc = new TextEncoder();
  const digest = await crypto.subtle.digest("SHA-256", enc.encode(value));
  return [...new Uint8Array(digest)]
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

/** Terminal-styled HTML view of the API index for browser visitors. */
function renderIndexHtml(data) {
  const rows = data.endpoints
    .map(
      (e) => `<tr>
        <td class="m">${e.method}</td>
        <td>${e.path}</td>
        <td class="w">${e.worker}</td>
        <td class="d">${e.description}</td>
      </tr>`,
    )
    .join("");

  return `<!DOCTYPE html>
<html><head><meta charset="UTF-8"><title>api.atlas-systems.uk</title>
<style>
  body{background:#0a0a0f;color:#e8e8e0;font-family:'IBM Plex Mono',monospace;font-size:13px;padding:3rem 2rem;max-width:900px;margin:0 auto}
  h1{color:#f5a623;font-size:14px;letter-spacing:0.1em;text-transform:uppercase;margin-bottom:0.5rem}
  .meta{color:#888880;font-size:11px;margin-bottom:2rem}
  table{width:100%;border-collapse:collapse}
  td{padding:0.5rem 0.75rem;border-bottom:1px solid rgba(255,255,255,0.08);vertical-align:top}
  td.m{color:#f5a623;font-weight:600;white-space:nowrap}
  td.w{color:#888880;white-space:nowrap}
  td.d{color:#aaa9a0}
  a{color:#e8e8e0}
</style></head>
<body>
  <h1>// atlas systems api</h1>
  <div class="meta">generated ${data.generatedAt}</div>
  <table>${rows}</table>
</body></html>`;
}

/**
 * Drop fields with empty values and clamp the rest to Discord's limits.
 * Discord rejects the whole embed if a single field has an empty value,
 * so filtering here keeps optional payload keys genuinely optional.
 */
function compactFields(fields) {
  return fields
    .filter(
      (f) =>
        f.value !== undefined && f.value !== null && String(f.value).length > 0,
    )
    .map((f) => ({
      name: truncate(f.name, LIMITS.fieldName),
      value: truncate(f.value, LIMITS.fieldValue),
      inline: Boolean(f.inline),
    }))
    .slice(0, 25);
}

function json(status, body, extraHeaders = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...extraHeaders },
  });
}


/* ------------------------------------------------------------------ */
/* Arc IV: drawer, heartbeat, status                                   */
/* ------------------------------------------------------------------ */

async function currentStatus(env) {
  const [entries, events, rawBeat] = await Promise.all([
    loadEntries(env.NOTIFY_LOG),
    readRecentWindow(env, RECENT_PAGE_MAX),
    env.NOTIFY_LOG.get(HEARTBEAT_KEY),
  ]);
  let heartbeat;
  try {
    heartbeat = rawBeat ? JSON.parse(rawBeat) : null;
  } catch {
    heartbeat = null;
  }
  return computeStatus({ now: new Date(), heartbeat, entries, events });
}

async function handleStatus(request, env, cors) {
  if (!env.NOTIFY_LOG) {
    // Not being able to look is "unknown", never a quiet green.
    return json(
      503,
      { ok: false, state: "unknown", error: "NOTIFY_LOG KV not bound" },
      cors,
    );
  }
  let status;
  try {
    status = await currentStatus(env);
  } catch {
    return json(
      503,
      { ok: false, state: "unknown", error: "status could not be computed" },
      cors,
    );
  }
  const headers = { ...cors, "Cache-Control": "no-store" };
  if ((request.headers.get("accept") || "").includes("text/html")) {
    return new Response(renderStatusHtml(status), {
      status: 200,
      headers: { ...headers, "content-type": "text/html; charset=utf-8" },
    });
  }
  return json(200, { ok: true, ...status }, headers);
}

async function handleDrawerList(url, env, cors) {
  if (!env.NOTIFY_LOG) {
    return json(503, { ok: false, error: "NOTIFY_LOG KV not bound" }, cors);
  }
  const wanted = url.searchParams.getAll("state").filter((s) => DRAWER_STATES.includes(s));
  const entries = await loadEntries(env.NOTIFY_LOG);
  const shown = wanted.length ? entries.filter((e) => wanted.includes(e.state)) : entries;
  return json(
    200,
    { ok: true, generatedAt: new Date().toISOString(), ...summarise(entries), entries: shown },
    { ...cors, "Cache-Control": "no-store" },
  );
}

async function handleAuthedWrite(request, url, env, cors) {
  if (!env.NOTIFY_TOKEN) {
    return json(500, { ok: false, error: "NOTIFY_TOKEN secret is not set" }, cors);
  }
  if (!env.NOTIFY_LOG) {
    return json(503, { ok: false, error: "NOTIFY_LOG KV not bound" }, cors);
  }
  const rawBody = await request.text();
  if (rawBody.length > MAX_BODY_BYTES) {
    return json(413, { ok: false, error: "payload too large" }, cors);
  }
  const auth = await authenticate(request, rawBody, env.NOTIFY_TOKEN);
  // GitHub and Cloudflare webhooks are accepted by authenticate() for
  // /notify. These write endpoints take the Atlas envelope only.
  if (!auth.ok || auth.dialect !== "envelope") {
    return json(401, { ok: false, error: auth.reason || "bearer token required" }, cors);
  }
  let body;
  try {
    body = JSON.parse(rawBody);
  } catch {
    return json(400, { ok: false, error: "body is not valid JSON" }, cors);
  }
  const nowIso = new Date().toISOString();

  if (url.pathname.endsWith("/notify/heartbeat")) {
    const source = String(body?.source ?? "").replace(/[^A-Za-z0-9:._/-]/g, "").slice(0, 60);
    if (!source) return json(400, { ok: false, error: "source is required" }, cors);
    await env.NOTIFY_LOG.put(HEARTBEAT_KEY, JSON.stringify({ ts: nowIso, source }));
    return json(200, { ok: true, ts: nowIso, source }, cors);
  }

  if (body?.action === "transition") {
    const id = String(body.id ?? "");
    if (!/^[0-9a-f]{16}$/.test(id)) {
      return json(400, { ok: false, error: "id must be a 16 character hex id" }, cors);
    }
    const entry = await loadEntry(env.NOTIFY_LOG, id);
    if (!entry) return json(404, { ok: false, error: "no such drawer entry" }, cors);
    const result = applyTransition(entry, body.state, body.note, nowIso);
    if (!result.ok) return json(409, { ok: false, error: result.error }, cors);
    await saveEntry(env.NOTIFY_LOG, result.entry);
    return json(200, { ok: true, entry: result.entry }, cors);
  }

  const report = validateReport(body);
  if (!report.ok) return json(400, { ok: false, error: report.error }, cors);
  const { kind, repo, ref } = report.value;
  const id = await entryId(kind, repo, ref);
  const existing = await loadEntry(env.NOTIFY_LOG, id);
  const entry = applyReport(existing, id, report.value, nowIso);
  await saveEntry(env.NOTIFY_LOG, entry);
  return json(existing ? 200 : 201, { ok: true, entry }, cors);
}

// Runs from the cron trigger. Looks at the estate, records the heartbeat,
// and posts one morning line. The heartbeat is written after the look, so a
// stale heartbeat means the checker itself stopped.
async function runMorningCheck(env) {
  if (!env.NOTIFY_LOG) return;
  let status;
  try {
    status = await currentStatus(env);
    await env.NOTIFY_LOG.put(
      HEARTBEAT_KEY,
      JSON.stringify({ ts: new Date().toISOString(), source: "atlas-notify:scheduled" }),
    );
  } catch {
    console.error("[atlas-notify] morning check failed");
    return;
  }
  // The morning line belongs with the briefings, not the catch-all.
  const morningWebhook = env.DIGEST_WEBHOOK_URL || env.DISCORD_WEBHOOK_URL;
  if (!morningWebhook) return;
  const colour = {
    all_good: COLOURS.success,
    something_wrong: COLOURS.failure,
    unknown: COLOURS.warning,
  }[status.state];
  const embed = {
    title: `Estate: ${status.label}`,
    description: truncate(
      status.reasons.length ? status.reasons.join("\n") : "Nothing unresolved.",
      LIMITS.description,
    ),
    color: colour,
    footer: FOOTER,
    timestamp: status.checked_at,
  };
  try {
    await fetch(morningWebhook, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ embeds: [embed] }),
    });
  } catch {
    console.error("[atlas-notify] morning post failed");
  }
}
