<div align="center">
  <img src="https://raw.githubusercontent.com/AtlasReaper311/AtlasReaper311/main/atlas-icon-dark-256.png" width="88" alt="Atlas Systems"/>
</div>

# atlas-notify
 
```
┌─────────────────────────────────────────────┐
│  ATLAS SYSTEMS // atlas-notify              │
│  one endpoint in, routed Discord channels   │
└─────────────────────────────────────────────┘
```

[![CI](https://github.com/AtlasReaper311/atlas-notify/actions/workflows/ci.yml/badge.svg)](https://github.com/AtlasReaper311/atlas-notify/actions)
![Cloudflare Worker](https://img.shields.io/badge/cloudflare-worker-f5a623?style=flat-square&labelColor=0a0a0f)
![Runtime](https://img.shields.io/badge/runtime-workers-4ade80?style=flat-square&labelColor=0a0a0f)
![Cost](https://img.shields.io/badge/cost-%C2%A30-aaa9a0?style=flat-square&labelColor=0a0a0f)

Centralised event router for the Atlas Systems stack. Services POST events to one authenticated endpoint; this Worker normalises them into colour-coded Discord embeds and forwards them to a configured Discord webhook by signal class.

```
Pages deploys ─┐
GitHub pushes ─┤
Docker health ─┼──▶  api.atlas-systems.uk/notify  ──▶  routed Discord channels
Anything else ─┘         (auth, validate, format, route)
```

Green for success, red for failure, amber for warnings, grey for neutral events. Unknown but authenticated events still get delivered as amber embeds; the router's job is visibility, not gatekeeping.

## Inbound dialects

One `NOTIFY_TOKEN` secret authenticates three different calling styles, so native webhooks plug in without adapter scripts.

| Dialect | Detected by | Verified with |
|---|---|---|
| Atlas envelope | JSON body with a `source` field | `Authorization: Bearer <token>` |
| GitHub webhook | `X-GitHub-Event` header | HMAC SHA-256 over the raw body (`X-Hub-Signature-256`) |
| Cloudflare notification | `cf-webhook-auth` header | Header equality check |

Envelope sources currently formatted: `pages_deploy`, `docker_health`, `github_push`, `alert`. The `alert` source is the catch-all: any service can report anything with a `level` of `success`, `failure`, `warning`, or `info`. Payload shapes live in [`examples/payloads/`](examples/payloads/).

## Channel routing

A payload may carry a `signal_class` that selects a dedicated Discord channel. Each class maps to one Worker secret; a class with no secret set degrades to `DISCORD_WEBHOOK_URL` rather than dropping the event, so adding a channel is one secret plus nothing else. Any event with `level: failure` is additionally mirrored to the alerts channel, so a single phone push on that one channel covers the whole estate while topical channels stay muted.

| `signal_class` | Secret | Channel intent |
|---|---|---|
| _(unset)_ | `DISCORD_WEBHOOK_URL` | default catch-all |
| `ramone` | `RAMONE_WEBHOOK_URL` | Ramone website questions |
| `infra_health` | `INFRA_HEALTH_WEBHOOK_URL` | SPECULAR-CORE service health |
| `rag_queries` | `RAG_QUERIES_WEBHOOK_URL` | RAG query reports |
| `cicd` | `CICD_WEBHOOK_URL` | CI results |
| `site_deploy` | `SITE_DEPLOY_WEBHOOK_URL` | atlas-systems website deploys |
| `api_deploy` | `API_DEPLOY_WEBHOOK_URL` | every other repo's deploy |
| `alerts` | `ALERTS_WEBHOOK_URL` | failure mirror target |
| `deps_security` | `DEPS_SECURITY_WEBHOOK_URL` | Dependabot and security alerts |
| `security_advisory` | `SECURITY_ADVISORIES_WEBHOOK_URL` | global GitHub Advisory Database publications and updates |
| `reviews` | `REVIEWS_WEBHOOK_URL` | issues and review requests |
| `quota_cost` | `QUOTA_COST_WEBHOOK_URL` | quota and cost transitions |
| `reliability` | `RELIABILITY_WEBHOOK_URL` | error-budget and burn-rate transitions from the atlas-api-public evaluator; the producer owns deduplication, cooldown, and storm suppression |
| `gardener` | `GARDENER_WEBHOOK_URL` | Gardener controller summaries and remediation outcomes |
| `vault_backups` | `VAULT_BACKUPS_WEBHOOK_URL` | Atlas Watch catalogue warnings, in the same channel as the daily vault report |
| `digest` | `DIGEST_WEBHOOK_URL` | Arc IV fallback morning digest, posted only when Core is off, in the morning digest channel |

CI and deploy workflows set the class through the reusable [`notify.yml`](.github/workflows/notify.yml) `signal_class` input.

### GitHub security and review events

Native GitHub webhook events are classified automatically, no `signal_class` needed: `dependabot_alert`, `secret_scanning_alert`, and Dependabot pull requests route to `deps_security`; global `security_advisory` events route to `security_advisory`; opened/reopened issues and `review_requested` pull requests route to `reviews`. Everything else stays on the default channel.

An open Dependabot alert is amber on `deps_security` and is not mirrored to `alerts`. The blackbox recorder seals an incident only from a failure-level event, so a package warning stays a review-queue row and does not seal one. A fixed, dismissed, or auto-dismissed Dependabot alert stays green. Secret scanning alerts, and high or critical security advisories, stay red and still page.

To feed them, add a webhook on each repository (Settings, Webhooks, Add webhook):

- Payload URL: `https://api.atlas-systems.uk/notify`
- Content type: `application/json`
- Secret: the same value as `NOTIFY_TOKEN` (the router verifies the `X-Hub-Signature-256` HMAC)
- Events: select individual events and tick Pushes, Dependabot alerts, Secret scanning alerts, Security advisories, Issues, Pull requests, and Repository vulnerability alerts when GitHub exposes that box

## Attention classes

Each recorded event carries an `attention` class that says whether it needs a person or is only history. The class is stored on the recent-events feed and can be filtered with `GET /notify/recent?attention=needs_you`. It does not change where an event is delivered.

| Class | Meaning |
|---|---|
| `needs_you` | A failure that someone must act on. |
| `security` | A security advisory, or a payload with `"security": true`. |
| `machine_silent` | Silence from a machine, set by the caller with `"machine_silent": true`. Never a failure. |
| `practice` | A drill. Set with `"practice": true` or a title containing practice, drill or rehearsal. Always wins over failure. |
| `informational` | Everything else, including Dependabot traffic. |

A caller can set `"attention"` to one of these values to override the derived class. Events stored before this field existed have no class and never match the filter.

## Drawer and status

The drawer holds failed deploys, failed PRs and missed posts until they are fixed. Reporters and sorters write with the same bearer token as `POST /notify`.

| Request | Purpose |
|---|---|
| `POST /notify/drawer` with `{kind, repo, ref, summary, cause_class?}` | Report a failure. `kind` is deploy, pr, post or other. A repeat of the same failure counts as another occurrence, and a fixed entry reopens. |
| `POST /notify/drawer` with `{action: "transition", id, state, note?}` | Move an entry: open, retrying, needs_you or fixed. Three retries end in needs_you. Fixed entries expire after 14 days. |
| `GET /notify/drawer?state=open` | List entries with counts. |
| `POST /notify/heartbeat` with `{source}` | Record that a checker looked. |
| `GET /notify/status` | `all_good`, `something_wrong` or `unknown`. Send `Accept: text/html` for a plain page. |

Status rules: anything unresolved in the drawer, or a needs_you or security event in the last 24 hours, is `something_wrong`. Otherwise a heartbeat older than 26 hours, or none, is `unknown`, so silence is never shown as health. Practice and machine_silent events never count.

A daily cron at 06:47 UTC runs the check, records the heartbeat and posts one status line to the default Discord channel. It takes effect only when this Worker is deployed.

## Prerequisites

- Node 22+ and `npx` (wrangler runs through it, no global install; the test toolchain specifically requires 22+)
- A Cloudflare account holding the `atlas-systems.uk` zone
- A Discord server where you can create a webhook
- A proxied DNS record for `api.atlas-systems.uk` (Setup, step one)

## Setup

1. **Route the api subdomain.** Worker routes only intercept traffic that resolves through the Cloudflare proxy, so the hostname needs a proxied record. In the Cloudflare dashboard: DNS, add record, type `AAAA`, name `api`, content `100::`, proxy status on. `100::` is the IPv6 discard prefix; the Worker answers before any origin is contacted, so the record exists only to give the proxy something to resolve.

   A single Worker route only ever claims the exact pattern it's given; `api.atlas-systems.uk/notify*` claims that one path, nothing else. Adding a new top-level path later (like the index route below) means adding a second, broader route, `api.atlas-systems.uk/*`, in **both** the Cloudflare dashboard and `wrangler.toml`. Wrangler treats the config file as the absolute source of truth on every deploy, so a route that exists only in the dashboard gets silently deleted the next time anyone runs `wrangler deploy`.

2. **Create the Discord webhook.** Server settings, Integrations, Webhooks, New Webhook. Pick the channel, copy the URL.

3. **Generate the shared token** and store it in Proton Pass:

   ```bash
   openssl rand -hex 32
   ```

4. **Install and deploy:**

   ```bash
   npm install
   npx wrangler login
   npx wrangler secret put DISCORD_WEBHOOK_URL
   npx wrangler secret put NOTIFY_TOKEN
   npx wrangler deploy
   ```

5. **Send a test event:**

   ```bash
   export NOTIFY_TOKEN="the-token-you-generated"
   curl -sS -X POST "https://api.atlas-systems.uk/notify" \
     -H "Authorization: Bearer $NOTIFY_TOKEN" \
     -H "Content-Type: application/json" \
     --data @examples/payloads/generic-alert.json
   ```

   An amber embed should appear in Discord within a second.

## Usage

Full bash and PowerShell examples for every event type live in [`examples/curl-examples.md`](examples/curl-examples.md).

| Method and path | Purpose |
|---|---|
| `GET /` | Self-documenting JSON index of every live Atlas Systems endpoint |
| `POST /notify` | Deliver an event |
| `GET /notify/health` | Liveness probe (no auth) |

Responses: `200` delivered, `400` invalid JSON, `401` auth failed, `405` wrong method, `413` body over 64 KB, `500` missing secret, `502` Discord rejected the forward (`Retry-After` passed through).

### Local development

```bash
cp .dev.vars.example .dev.vars   # fill in real values
npx wrangler dev                 # serves http://localhost:8787
```

## Testing

```bash
npm test
```

Tests run inside the real Workers runtime via [`@cloudflare/vitest-pool-workers`](https://www.npmjs.com/package/@cloudflare/vitest-pool-workers), not a Node simulation, which matters specifically for `verifyGitHubSignature`: it calls real Web Crypto, so a passing test here is a guarantee about production behaviour, not an approximation of one.

Coverage focuses on the security-critical layer: every authentication dialect (Bearer token, GitHub HMAC, Cloudflare header) is proven on both its accept and reject path, plus request validation (oversized bodies, malformed JSON, wrong methods). Full formatter coverage for every envelope source (`pages_deploy`, `docker_health`, `github_push`) is a deliberate next step, not a gap in what's here; today's suite proves the layer where a silent bug would actually be dangerous.

CI runs this suite on every push to `main` and reports its own result into Discord, success or failure, using this repo's own `COLOURS` constants. The router that decides what colour an event should be reports on itself using its own rules.

## Wiring sources

**GitHub repos.** Repo settings, Webhooks, Add webhook. Payload URL `https://api.atlas-systems.uk/notify`, content type `application/json`, secret set to your `NOTIFY_TOKEN`, events: pushes. GitHub signs every delivery and the Worker verifies the signature natively. The ping event on save shows up as a green "Webhook connected" embed.

**Cloudflare Pages deploys.** Cloudflare dashboard, Notifications, Add, pick the Pages events, destination Webhooks, URL as above with secret `NOTIFY_TOKEN`. Cloudflare sends a verification request on save; the Worker accepts it and posts an info embed.

**Docker containers.** Run [`examples/docker-health-watcher.sh`](examples/docker-health-watcher.sh) on the container host. It streams `docker events` health changes into the endpoint. Uptime Kuma can also POST here directly with a custom webhook body using the `alert` envelope.

**Your own scripts.** POST an `alert` envelope. Four fields, done.

## How it fits into Atlas Systems

Every other service in the stack treats this Worker as its event bus. [`github-pulse`](https://github.com/AtlasReaper311/github-pulse) reports upstream GitHub failures here; [`ollama-rag-kit`](https://github.com/AtlasReaper311/ollama-rag-kit) reports ingest errors and startup; CI and deploy hooks land here as they come online. One endpoint, one channel, one place to look.

The transferable pattern is fan-in: producers stay simple because the single consumer owns formatting, authentication, and delivery.

---

Part of [atlas-systems.uk](https://atlas-systems.uk)
