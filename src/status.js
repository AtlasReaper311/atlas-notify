/**
 * Estate status: one honest answer to "is everything fine?".
 *
 *   something_wrong  an unresolved drawer entry, or a needs_you or security event in the last 24h
 *   unknown          nothing recent proves the checker looked, so silence is not health
 *   all_good         the checker looked within the stale window and found nothing unresolved
 *
 * something_wrong wins over unknown, because a known problem is still a problem
 * when the checker has gone quiet. machine_silent and practice events never count.
 */

export const HEARTBEAT_KEY = "status:heartbeat:v1";
export const HEARTBEAT_STALE_MS = 26 * 60 * 60 * 1000;
export const EVENT_WINDOW_MS = 24 * 60 * 60 * 1000;

const STATE_LABEL = {
  all_good: "All good",
  something_wrong: "Something is wrong",
  unknown: "Unknown",
};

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

  const recent = { needs_you: 0, security: 0 };
  for (const ev of events || []) {
    const at = Date.parse(ev.ts);
    if (!Number.isFinite(at) || nowMs - at > EVENT_WINDOW_MS || at > nowMs + 60000) continue;
    if (ev.level === "success") continue;
    if (ev.attention === "needs_you") recent.needs_you += 1;
    if (ev.attention === "security") recent.security += 1;
  }
  if (recent.needs_you > 0) reasons.push(`${recent.needs_you} failure event(s) in the last 24h`);
  if (recent.security > 0) reasons.push(`${recent.security} security event(s) in the last 24h`);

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
