/**
 * Attention classes for the Arc IV "you leave it alone" programme.
 *
 * Every event gets one class that answers a single question: does this
 * need Atlas, or is it only history? The class is recorded on the recent
 * event and can be filtered on. It does not change where an event is
 * delivered. Delivery changes are a separate, later decision.
 *
 *   needs_you      a failure that someone must act on
 *   security       a genuine security signal (advisory, secret scanning)
 *   machine_silent expected or unexplained silence from a machine, never a failure
 *   practice       a drill or rehearsal, always labelled as such
 *   informational  everything else, including Dependabot traffic
 */

export const ATTENTION_CLASSES = Object.freeze([
  "needs_you",
  "security",
  "machine_silent",
  "practice",
  "informational",
]);

const VALID = new Set(ATTENTION_CLASSES);
const SECURITY_CLASSES = new Set(["security_advisory"]);
const PRACTICE_PATTERN = /\b(practice|drill|rehearsal)\b/i;

/**
 * @param {{level?: string, signalClass?: string|null, payload?: object|null, title?: string}} input
 * @returns {"needs_you"|"security"|"machine_silent"|"practice"|"informational"}
 */
export function classifyAttention({ level, signalClass, payload, title, eventName } = {}) {
  const explicit = payload?.attention;
  if (typeof explicit === "string" && VALID.has(explicit)) return explicit;

  // Practice wins over failure so a drill can never page as a real incident.
  if (payload?.practice === true || PRACTICE_PATTERN.test(String(title || ""))) {
    return "practice";
  }

  // Silence from a machine is not a failure. Callers say so explicitly.
  if (payload?.machine_silent === true) return "machine_silent";

  // GitHub's security_advisory webhook also fires for every reviewed advisory
  // in the global database (Argo CD, Linux packages, and so on). Those have
  // no repository and say nothing about this estate. Only an advisory that
  // names one of our repositories counts as a security signal.
  if (SECURITY_CLASSES.has(signalClass)) {
    return payload?.repository?.full_name ? "security" : "informational";
  }

  // A leaked secret in one of our repositories is a security signal even
  // though GitHub routes it to the dependency channel. A resolved alert is
  // history only. Ordinary dependency alerts stay informational below.
  if (eventName === "secret_scanning_alert") {
    const open = payload?.action !== "resolved";
    return open && payload?.repository?.full_name ? "security" : "informational";
  }

  // Dependency traffic stays informational unless it is explicitly security.
  if (signalClass === "deps_security") {
    return payload?.security === true ? "security" : "informational";
  }

  if (level === "failure") return "needs_you";
  return "informational";
}
