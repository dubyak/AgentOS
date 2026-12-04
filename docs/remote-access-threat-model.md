# AgentOS future remote-access threat model

## Status and boundary

Phase 7 adds durable, fixture-only background execution. It does not add remote access. AgentOS remains bound exclusively to `127.0.0.1:4310`; `startAgentOS` rejects every other host or port. There is no remote listener, callback, webhook, unauthenticated endpoint, live remote provider, production notification delivery, or remote UI route.

This document defines the security properties a later non-local access phase must satisfy before any listener can move beyond loopback. It is a design gate, not authorization to implement or deploy those capabilities.

## Protected assets and trust boundaries

Protected assets include the installation secret; pairing, session, and CSRF credentials; work-item inputs and outputs; provider credentials; workflow and policy snapshots; profile provenance; human responses and decisions; remote request, observation, and result records; notification records; audit events; and database backups.

Current trusted boundaries are the local OS account, the private runtime directory, the loopback HTTP connection, AgentOS repository transactions, and deterministic fixture adapters. A future remote client, identity provider, reverse proxy, network, browser, provider, callback sender, and notification transport are untrusted until independently authenticated and authorized. Remote execution does not imply remote control: fixture job observations cross the adapter boundary, while all workflow state changes remain repository-owned.

## Threats and required controls

### Identity

- Authenticate people with a phishing-resistant, independently verified identity. Do not treat possession of a URL, device address, notification, provider job ID, or work-item ID as identity.
- Authenticate services with a separate workload identity. Provider identity and user identity must never be interchangeable.
- Bind the verified principal, authenticator assurance, tenant, and credential identifier to every session and audit decision.
- Prevent account enumeration and confused-deputy behavior across users, installations, tenants, and providers.

### Session binding

- Mint short-lived, opaque sessions only after authentication and bind them to one AgentOS installation, principal, authentication event, intended audience, and privilege set.
- Rotate the session after authentication or privilege change. Reject sessions issued for another installation, audience, origin, or revoked authentication event.
- Preserve the current immutable execution binding for every human gate and review: work item, run, stage, workflow/version, policy snapshot hash, request or payload hash, and invocation profile hash. Browser session state cannot replace this repository check.
- Use secure, HTTP-only, same-site cookies where browser sessions are introduced; never place bearer credentials in URLs, fragments, logs, notifications, or referrers.

### Authorization

- Default deny. Authorize each read, mutation, cancellation, administrative action, and protected external action against the authenticated principal and exact resource.
- Separate view, respond, approve, cancel, administer, and provider-operation privileges. Recheck authorization at consumption time, not only when a page is rendered.
- Enforce tenant, installation, classification, provider, capability, workflow-policy, and least-privilege constraints server-side.
- Keep YOLO unable to approve protected external actions. A remote execution profile never grants remote UI or administration authority.

### CSRF, replay, and idempotency

- Retain strict origin validation and CSRF tokens on every browser mutation; use same-site protections as defense in depth, not as the only control.
- Bind mutation tokens to session and origin, expire them, rotate them with the session, and compare them in constant time.
- Require one-time or monotonic nonces, expiration, intended audience, method, resource, and canonical request/payload hash on remotely transported decisions and callbacks.
- Keep submit, poll, cancel, response, completion, and notification operations idempotent. Reject duplicate, stale, reordered, replayed, mismatched, or already-consumed observations and decisions without advancing state.

### Transport security

- A future non-local endpoint requires authenticated TLS with modern protocol/cipher configuration, certificate validation, automated rotation, HSTS for browser access, and no plaintext fallback.
- Terminate TLS only at an explicitly trusted proxy whose identity and forwarded-client metadata are authenticated. Do not trust arbitrary `Forwarded` or `X-Forwarded-*` headers.
- Protect callback/provider channels independently, preferably with mutually authenticated transport plus message-level signatures and freshness checks.
- Never infer transport safety from a private IP, VPN, tunnel, or reverse proxy alone.

### Secret handling

- Store credentials in an OS or managed secret store with least-privilege access and rotation; do not put them in source, command lines, environment dumps, URLs, browser storage, notifications, database fields, artifacts, or backups in plaintext.
- Use separate secrets for installation identity, sessions, CSRF, providers, callback verification, notification delivery, and encryption. Compromise of one must not authenticate another role.
- Redact before persistence and logging, including nested request/result/error data. Continue rejecting secrets in identity and control fields.
- Define rotation, expiry, emergency revocation, backup encryption, restore handling, and secure deletion for every secret class.

### Auditability

- Record authentication, authorization, session creation/rotation/revocation, gate and review decisions, cancellations, provider operations, configuration changes, rate-limit actions, and administrative access.
- Audit records must carry timestamp, principal/workload identity, installation/tenant, action, target, outcome, policy/version, request or payload hash, and correlation identifiers without secrets or sensitive bodies.
- Make audit storage append-only or tamper-evident, access-controlled, time-synchronized, retained by policy, and monitored for gaps and anomalous sequences.
- Durable repository events and immutable profile/workflow/policy/result hashes remain the canonical execution provenance; transport logs are supplementary.

### Rate limits and resource exhaustion

- Apply bounded limits by source address, principal, tenant, installation, session, resource, and operation. Stricter limits apply to authentication, pairing, token creation, callbacks, polling, decisions, and cancellation.
- Bound body size, connection count, concurrency, queue depth, poll cadence, retry count, notification attempts, and retained data. Use backpressure rather than unbounded buffering.
- Return non-sensitive failures and record enforcement events. Rate limits must not permit bypass through identifier churn, distributed clients, or duplicate idempotency keys.
- Preserve deterministic 1 s, 2 s, and 4 s fixture retry bounds and the 60-second heartbeat threshold; future production policies require an explicit design and operational budget.

### Revocation and incident response

- Support immediate revocation of a user, session, device, service identity, provider credential, callback key, and installation. Check revocation on privileged operations and long-lived connections.
- Cancellation of work is distinct from credential revocation; both must be durable and idempotent. Revoked principals cannot resume or approve an existing gate.
- Define emergency shutdown, credential rotation, session invalidation, provider isolation, audit preservation, user notification, recovery, and post-incident verification procedures.
- Fail closed when revocation status is unavailable. Do not silently extend sessions or replay queued decisions after restoration.

### Deployment boundary

- The supported Phase 7 deployment is one local OS account, private runtime directory, local SQLite database, and `127.0.0.1:4310` only.
- Filesystem permissions, service account, database/backups, reverse-proxy configuration, TLS material, identity integration, firewalling, observability, availability, and incident response all require review before any future non-local deployment.
- Development fixtures and fixture profiles are forbidden in production selection. A live provider requires a separate adapter threat model, credential review, data-classification policy, egress controls, provider terms/privacy review, and deterministic contract tests.
- No port-forward, public tunnel, container publish flag, proxy, or host-binding override may be presented as supported remote access.

## Phase 7 verification and non-goals

The deterministic acceptance matrix covers background completion; input, plan, output, and protected-action bindings; restart recovery; cancellation before dispatch, while running, and while waiting; duplicate submit, observation/poll, notification, response, and completion protection; malformed, reordered, and replayed observations; stale heartbeat and unavailable-adapter retry bounds; classification/capability incompatibility; redaction and immutable provenance; and legacy local profiles/workflows. Final pause acceptance uses a fresh database and repository with the actual `Worker` remote rail and newly constructed `CursorFixtureAdapter` instances before and after every restart; it consumes each input response and plan/output approval exactly once, reaches one coherent terminal transition, and proves YOLO leaves a protected-action review pending.

Remote fixture, repository, and in-process legacy cases that are part of the egress proof run in thread workers under a Node-level guard for `fetch`, TCP sockets, UDP/dgram creation, module-level DNS, callback/promise `Resolver` DNS, and common child-process launch APIs. Every guarded attempt writes an out-of-band sentinel before throwing, so a test cannot hide an attempt by catching the error. The matrix asserts that each guarded subprocess produced no sentinel, and self-tests prove caught fetch, TCP, UDP/dgram, module-level DNS, callback/promise `Resolver` DNS, and child-process attempts write the sentinel. The five-profile legacy compatibility case intentionally exercises the repository's process-wrapper fixture and is explicitly excluded from this no-network proof: it is tested only for deterministic compatibility and is never counted as clean egress. This proves only that the guarded Node fixture paths did not use those guarded mechanisms; it does not prove OS-level hermeticity or egress isolation of the intentional process-wrapper case.

Explicit Phase 7 non-goals are remote UI access, any non-loopback listener, callbacks or webhooks, unauthenticated access, live provider integration, production external notification delivery, federated identity, proxy trust, TLS termination, and public deployment. These controls are requirements for later design work, not dormant configuration switches.

## Exit criteria for a future remote-access phase

Before changing the listener boundary, a separate reviewed implementation plan must define the identity and authorization model, session and CSRF protocol, replay/idempotency protocol, TLS and proxy topology, secret lifecycle, audit schema and monitoring, rate limits, revocation/incident procedures, deployment hardening, migration/rollback, and abuse tests. Independent security review and an operational exercise must pass while the default installation remains loopback-only.
