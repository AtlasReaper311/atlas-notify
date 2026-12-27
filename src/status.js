/**
 * Estate status: one honest answer to "is everything fine?".
 *
 *   something_wrong  an unresolved drawer entry, or an unrecovered needs_you or security event in the last 24h
 *   unknown          nothing recent proves the checker looked, so silence is not health
 *   all_good         the checker looked within the stale window and found nothing unresolved or unrecovered
 *
 * something_wrong wins over unknown, because a known problem is still a problem
 * when the checker has gone quiet. machine_silent and practice events never count,
 * and a practice success can never clear a real failure. If recovery cannot be
 * matched with certainty, the failure stays active (red).
 *
 * Reasons and type counts use a fixed allowlist of plain category names only.
 * Private repository names, titles, hostnames and messages never leave this module.
 */

export const HEARTBEAT_KEY = "status:heartbeat:v1";
export const HEARTBEAT_STALE_MS = 26 * 60 * 60 * 1000;
export const EVENT_WINDOW_MS = 24 * 60 * 60 * 1000;

const STATE_LABEL = {
  all_good: "All good",
  something_wrong: "Something is wrong",
  unknown: "Unknown",
};

const SAFE_CLASS_TYPES = {
  infra_health: "infra",
  vault_backups: "backups",
  cicd: "ci",
  site_deploy: "deploy",
  api_deploy: "deploy",
  reliability: "reliability",
  quota_cost: "quota",
  gardener: "gardener",
  ramone: "ramone",
  security_advisory: "security",
  deps_security: "security",
  alerts: "alerts",
};

const SAFE_EVENT_TYPES = {
  infra_health: "infra",
  docker_health: "infra",
  pages_deploy: "deploy",
  reliability: "reliability",
  ramone: "ramone",
  "atlas-daily-digest": "digest",
  "github:workflow_run": "ci",
  "github:secret_scanning_alert": "security",
  "github:security_advisory": "security",
  "github:dependabot_alert": "security",
};

/**
 * Map an event to one fixed public category label.
 * Never returns a repository name, service title or free text.
 */
export function eventType(ev) {
  if (!ev || typeof ev !== "object") return "other";
  if (ev.attention === "security") return "security";
  const title = String(ev.title || "").trim();
  if (/^(?:daily|vault)\s+backup\b/i.test(title)) return "backups";
  if (/^(?:ramone|forge)\s+(?:unreachable|back up)\b/i.test(title)) return "ramone";
  if (/^ci\s+(?:failed|passed|cancelled):/i.test(title)) return "ci";
  if (/^(?:pages\s+deploy\s+(?:failed|succeeded)|deployed|deploy\s+(?:failed|succeeded)):/i.test(title)) {
    return "deploy";
  }
  const signalClass = String(ev.signal_class || "");
  if (signalClass && signalClass in SAFE_CLASS_TYPES) return SAFE_CLASS_TYPES[signalClass];
  const event = String(ev.event || "");
  if (event && event in SAFE_EVENT_TYPES) return SAFE_EVENT_TYPES[event];
  return "other";
}

/**
 * Parse "workflow on branch (sha)" from a stored CI message.
 * Returns null if the message cannot be parsed unambiguously.
 */
function parseCiMessage(message) {
  const firstLine = String(message || "").split(/\r?\n/, 1)[0].replace(/\s+/g, " ").trim();
  const match = /^(.+?)\s+on\s+([^\s()]+)\s+\([^)\s]+\)(?:\s|$)/i.exec(firstLine);
  if (!match) return null;
  const workflow = match[1].trim().toLowerCase();
  const branch = match[2].trim().toLowerCase();
  if (!workflow || !branch) return null;
  return { workflow, branch };
}

/**
 * Internal-only key used to match a failure event with a later success event.
 * Returns null whenever an event cannot be matched unambiguously, so unknown
 * failures never clear themselves. This key is never returned in status output.
 *
 * Security events (secret scanning, advisories) and Pages deploys never
 * auto-clear by title here, so an unrelated alert or preview deploy cannot
 * hide an active failure.
 */
export function recoveryKey(ev) {
  if (!ev || typeof ev !== "object") return null;
  if (ev.attention === "security") return null;
  const title = String(ev.title || "").replace(/\s+/g, " ").trim();
  if (!title) return null;

  let match;
  if ((match = /^container health:\s*(.+)$/i.exec(title))) {
    return `docker:${match[1].toLowerCase()}`;
  }
  if ((match = /^ci (?:failed|passed|cancelled):\s*(.+)$/i.exec(title))) {
    const parsed = parseCiMessage(ev.message);
    if (!parsed) return null;
    return `ci:${match[1].toLowerCase()}:${parsed.workflow}:${parsed.branch}`;
  }
  if ((match = /^(?:deployed|deploy failed|deploy succeeded):\s*(.+)$/i.exec(title))) {
    return `deploy:${match[1].toLowerCase()}`;
  }
  const lowerTitle = title.toLowerCase();
  if (lowerTitle === "infra health degraded" || lowerTitle === "infra health recovered") {
    return "infra_health:degraded";
  }
  if (/^daily backup\b/i.test(title)) {
    return "backup:daily";
  }
  if (/^vault backup\b/i.test(title)) {
    return "backup:vault";
  }
  if (/^ramone (?:unreachable|back up)\b/i.test(title)) {
    return "witness:ramone";
  }
  if (/^forge (?:unreachable|back up)\b/i.test(title)) {
    return "witness:forge";
  }
  return null;
}

function addCount(map, key) {
  map[key] = (map[key] || 0) + 1;
}

function formatTypeCounts(counts) {
  const keys = Object.keys(counts).sort();
  return keys.map((k) => `${k}: ${counts[k]}`).join(", ");
}

export function computeStatus({ now, heartbeat, entries, events }) {
  const nowMs = now instanceof Date ? now.getTime() : Date.parse(now);
  const reasons = [];

  const unresolved = { open: 0, retrying: 0, needs_you: 0 };
  for (const e of entries || []) {
    if (e.state in unresolved) unresolved[e.state] += 1;
  }
  const unresolvedTotal = unresolved.open + unresolved.retrying + unresolved.needs_you;
  if (unresolvedTotal > 0) {
    reasons.push(
      `${unresolvedTotal} unresolved in the drawer (${unresolved.needs_you} need you)`,
    );
  }

  const inWindow = [];
  const latestSuccessByKey = new Map();
  for (const ev of events || []) {
    const at = Date.parse(ev?.ts);
    if (!Number.isFinite(at) || nowMs - at > EVENT_WINDOW_MS || at > nowMs + 60000) continue;
    if (ev.attention === "practice" || ev.attention === "machine_silent") continue;
    inWindow.push({ ev, at });
    if (ev.level === "success") {
      const key = recoveryKey(ev);
      if (key !== null) {
        const prev = latestSuccessByKey.get(key);
        if (prev === undefined || at > prev) latestSuccessByKey.set(key, at);
      }
    }
  }

  const recent = {
    needs_you: 0,
    security: 0,
    recovered: 0,
    by_type: {},
    recovered_by_type: {},
  };
  const activeFailureTypes = {};
  const activeSecurityTypes = {};

  for (const { ev, at } of inWindow) {
    if (ev.level === "success") continue;
    if (ev.attention !== "needs_you" && ev.attention !== "security") continue;
    const type = eventType(ev);
    const key = recoveryKey(ev);
    const recoveredAt = key !== null ? latestSuccessByKey.get(key) : undefined;
    if (recoveredAt !== undefined && recoveredAt > at) {
      recent.recovered += 1;
      addCount(recent.recovered_by_type, type);
      continue;
    }
    addCount(recent.by_type, type);
    if (ev.attention === "needs_you") {
      recent.needs_you += 1;
      addCount(activeFailureTypes, type);
    }
    if (ev.attention === "security") {
      recent.security += 1;
      addCount(activeSecurityTypes, type);
    }
  }

  if (recent.needs_you > 0) {
    reasons.push(
      `${recent.needs_you} failure event(s) in the last 24h (${formatTypeCounts(activeFailureTypes)})`,
    );
  }
  if (recent.security > 0) {
    reasons.push(
      `${recent.security} security event(s) in the last 24h (${formatTypeCounts(activeSecurityTypes)})`,
    );
  }
  if (recent.recovered > 0) {
    const breakdown = formatTypeCounts(recent.recovered_by_type);
    const allClear = unresolvedTotal === 0 && recent.needs_you === 0 && recent.security === 0;
    if (allClear) {
      reasons.push(
        recent.recovered === 1
          ? `1 problem earlier, recovered (${breakdown})`
          : `${recent.recovered} problems earlier, all recovered (${breakdown})`,
      );
    } else {
      reasons.push(
        recent.recovered === 1
          ? `1 earlier problem recovered (${breakdown})`
          : `${recent.recovered} earlier problems recovered (${breakdown})`,
      );
    }
  }

  let heartbeatAgeMinutes = null;
  let heartbeatFresh = false;
  const beatAt = heartbeat ? Date.parse(heartbeat.ts) : NaN;
  if (Number.isFinite(beatAt)) {
    heartbeatAgeMinutes = Math.max(0, Math.round((nowMs - beatAt) / 60000));
    heartbeatFresh = nowMs - beatAt <= HEARTBEAT_STALE_MS && beatAt <= nowMs + 60000;
  }
  if (!heartbeatFresh) {
    reasons.push(
      heartbeat
        ? `the last check was ${heartbeatAgeMinutes} minutes ago`
        : "no check has been recorded",
    );
  }

  let state = "all_good";
  if (unresolvedTotal > 0 || recent.needs_you > 0 || recent.security > 0) {
    state = "something_wrong";
  } else if (!heartbeatFresh) {
    state = "unknown";
  }

  return {
    state,
    label: STATE_LABEL[state],
    checked_at: new Date(nowMs).toISOString(),
    heartbeat: heartbeat
      ? { ts: heartbeat.ts, source: heartbeat.source, age_minutes: heartbeatAgeMinutes }
      : null,
    unresolved,
    recent,
    reasons,
  };
}

function escapeHtml(text) {
  return String(text)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

/** Plain page, no script, no external requests. */
export function renderStatusHtml(status) {
  const colour = { all_good: "#4ade80", something_wrong: "#e24b4a", unknown: "#f5a623" }[status.state];
  const reasons = status.reasons.length
    ? `<ul>${status.reasons.map((r) => `<li>${escapeHtml(r)}</li>`).join("")}</ul>`
    : "<p>Nothing unresolved, and a recent check confirms it.</p>";
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Atlas Systems status: ${escapeHtml(status.label)}</title>
<style>body{background:#0a0a0f;color:#e8e6df;font:16px/1.5 system-ui,sans-serif;max-width:36rem;margin:3rem auto;padding:0 1rem}h1{color:${colour};font-size:2rem;margin:0 0 .5rem}small{color:#aaa9a0}</style>
</head><body>
<h1>${escapeHtml(status.label)}</h1>
${reasons}
<p><small>Checked ${escapeHtml(status.checked_at)}${status.heartbeat ? `, last heartbeat ${escapeHtml(status.heartbeat.ts)} from ${escapeHtml(status.heartbeat.source)}` : ""}.</small></p>
</body></html>`;
}
