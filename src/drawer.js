/**
 * The drawer: one place for failed deploys, failed PRs and missed posts.
 *
 * Arc IV rule: a failure is never lost and never needs Atlas to remember it.
 * Reporters add an entry, a sorter works it through the states below, and
 * anything it cannot fix ends in needs_you. Fixed entries expire on their own.
 *
 * Storage is one KV key per entry, so concurrent reports for different
 * failures cannot overwrite each other the way a single shared array can.
 */

export const DRAWER_KINDS = Object.freeze(["deploy", "pr", "post", "other"]);
export const DRAWER_STATES = Object.freeze([
  "open",
  "retrying",
  "needs_you",
  "fixed",
]);
export const MAX_ATTEMPTS = 3;

const DRAWER_PREFIX = "drawer:v1:";
const FIXED_TTL_SECONDS = 14 * 24 * 60 * 60;
const LIST_LIMIT = 1000;
const REPO_PATTERN = /^[A-Za-z0-9._-]{1,100}(\/[A-Za-z0-9._-]{1,100})?$/;
const CAUSE_PATTERN = /^[a-z0-9_-]{1,40}$/;

const TRANSITIONS = {
  open: ["retrying", "needs_you", "fixed"],
  retrying: ["open", "needs_you", "fixed"],
  needs_you: ["open", "retrying", "fixed"],
  fixed: ["open"],
};

function clean(value, max) {
  // eslint-disable-next-line no-control-regex
  const text = String(value ?? "").replace(/[\u0000-\u001f\u007f]/g, " ").trim();
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

export async function entryId(kind, repo, ref) {
  const data = new TextEncoder().encode(`${kind}|${repo}|${ref}`);
  const digest = await crypto.subtle.digest("SHA-256", data);
  return [...new Uint8Array(digest)]
    .slice(0, 8)
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

/** Validate a failure report from a reporter. Returns the cleaned fields. */
export function validateReport(body) {
  if (!body || typeof body !== "object") {
    return { ok: false, error: "body must be a JSON object" };
  }
  if (!DRAWER_KINDS.includes(body.kind)) {
    return { ok: false, error: `kind must be one of ${DRAWER_KINDS.join(", ")}` };
  }
  const repo = clean(body.repo, 201);
  if (!REPO_PATTERN.test(repo)) {
    return { ok: false, error: "repo must look like name or owner/name" };
  }
  const ref = clean(body.ref, 120);
  if (!ref) return { ok: false, error: "ref is required (commit, PR number or post slug)" };
  const summary = clean(body.summary, 280);
  if (!summary) return { ok: false, error: "summary is required" };
  let cause = null;
  if (body.cause_class !== undefined && body.cause_class !== null) {
    cause = clean(body.cause_class, 40);
    if (!CAUSE_PATTERN.test(cause)) {
      return { ok: false, error: "cause_class must be lowercase letters, digits, - or _" };
    }
  }
  return { ok: true, value: { kind: body.kind, repo, ref, summary, cause_class: cause } };
}

/** Create the entry, or fold a repeat report into the existing one. */
export function applyReport(existing, id, report, nowIso) {
  if (!existing) {
    return {
      id,
      ...report,
      state: "open",
      attempts: 0,
      occurrences: 1,
      first_seen: nowIso,
      updated_at: nowIso,
      note: "",
    };
  }
  const reopened = existing.state === "fixed";
  return {
    ...existing,
    summary: report.summary,
    cause_class: report.cause_class ?? existing.cause_class ?? null,
    state: reopened ? "open" : existing.state,
    attempts: reopened ? 0 : existing.attempts,
    occurrences: existing.occurrences + 1,
    updated_at: nowIso,
    note: reopened ? "reopened after being fixed" : existing.note,
  };
}

/** Move an entry along the allowed states. Too many retries end in needs_you. */
export function applyTransition(entry, state, note, nowIso) {
  if (!DRAWER_STATES.includes(state)) {
    return { ok: false, error: `state must be one of ${DRAWER_STATES.join(", ")}` };
  }
  if (!TRANSITIONS[entry.state].includes(state)) {
    return { ok: false, error: `cannot move from ${entry.state} to ${state}` };
  }
  let next = state;
  let nextNote = clean(note, 280);
  let attempts = entry.attempts;
  if (state === "retrying") {
    if (attempts >= MAX_ATTEMPTS) {
      next = "needs_you";
      nextNote = `retry limit of ${MAX_ATTEMPTS} reached`;
    } else {
      attempts += 1;
    }
  }
  return {
    ok: true,
    entry: { ...entry, state: next, attempts, updated_at: nowIso, note: nextNote },
  };
}

export function summarise(entries) {
  const counts = { open: 0, retrying: 0, needs_you: 0, fixed: 0 };
  for (const e of entries) counts[e.state] = (counts[e.state] || 0) + 1;
  return { counts, unresolved: counts.open + counts.retrying + counts.needs_you };
}

export async function loadEntry(kv, id) {
  const raw = await kv.get(`${DRAWER_PREFIX}${id}`);
  if (!raw) return null;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

export async function saveEntry(kv, entry) {
  const options = entry.state === "fixed" ? { expirationTtl: FIXED_TTL_SECONDS } : undefined;
  await kv.put(`${DRAWER_PREFIX}${entry.id}`, JSON.stringify(entry), options);
}

/** All entries, newest update first. Capped so a runaway reporter cannot blow the Worker's time. */
export async function loadEntries(kv) {
  const ids = [];
  let cursor;
  do {
    const page = await kv.list({ prefix: DRAWER_PREFIX, cursor });
    for (const key of page.keys) ids.push(key.name.slice(DRAWER_PREFIX.length));
    cursor = page.list_complete ? undefined : page.cursor;
  } while (cursor && ids.length < LIST_LIMIT);
  const entries = [];
  for (const id of ids.slice(0, LIST_LIMIT)) {
    const entry = await loadEntry(kv, id);
    if (entry) entries.push(entry);
  }
  return entries.sort((a, b) => (a.updated_at < b.updated_at ? 1 : -1));
}
