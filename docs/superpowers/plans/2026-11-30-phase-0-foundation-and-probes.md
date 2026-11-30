# OPC OS Phase 0 (Foundation, Frozen Domain Contracts & Real Probes) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Build a verified, zero-debt TypeScript Monorepo foundation for OPC OS with frozen pure domain contracts (`@opc/shared`, `@opc/domain`), a working local PostgreSQL 16 (`pgvector`) migration & test harness, deterministic offline Mock Model/MCP fixtures, and an executable Docker sandbox security + external adapter probe suite.

**Architecture:** Clean unidirectional pnpm TypeScript workspace (`shared -> domain -> kernel/gateway -> runtime -> org -> apps`). Pure business invariants (state machines, budget conservation, quota fairness, v4.0 18-command authorization & separation-of-duties) live in zero-IO packages tested by Vitest, while PostgreSQL 16 (`pgvector`) and Linux container isolation are verified against live local Docker before any Phase 1 Kernel persistence code is written.

**Tech Stack:** Node.js 24.x (floor >= 22 LTS), pnpm 10.x, TypeScript 5.8 (`strict`, ESM), Vitest 3.x, Zod 3.24+, `pg` (`node-postgres`) + `drizzle-orm` / `drizzle-kit`, Docker Desktop (`pgvector/pgvector:pg16` + `python:3.11-alpine` / `node:22-alpine` sandbox).

**Spec:** [2026-11-30-opc-os-master-design.md](../../superpowers/specs/2026-11-30-opc-os-master-design.md)

## Global Constraints

- Node.js >= 22 LTS (current machine: `v24.20.0`); TypeScript `strict: true`, `noUncheckedIndexedAccess: true`, `exactOptionalPropertyTypes: true`, zero `any`.
- All monetary values MUST use `BigInt` minimal integer units (`MicroUsd`, 1 USD = `1_000_000n`); binary floating-point arithmetic is forbidden for money or budget conservation.
- All persisted domain tables MUST carry `company_id UUID NOT NULL`; Phase 0–4 do NOT enable PostgreSQL RLS (reserved for Phase 5B).
- Command idempotency hashing MUST follow RFC 8785 (JCS) canonical JSON + SHA-256 hex digest, rejecting `NaN`, `Infinity`, unsafe integers, and lone UTF-16 surrogates.
- Default `pnpm test` MUST run 100% offline with zero live paid LLM API calls; live probes execute only when explicitly invoked with opt-in environment variables.
- Legacy Python prototype history in `d:/Project/OPC` (`f83e2b8`) MUST be preserved on branch `archive/python-v1.3.2` before clearing the working tree.
- All scripts and Docker bind mounts MUST work cleanly on Windows PowerShell (`d:/Project/OPC`) as well as Linux CI.

## Review Focus

1. **Canonical JSON & `BigInt` edge cases**: `-0` normalization to `0`, rejection of `NaN`/`Infinity`/unsafe JS numbers (`Number.MAX_SAFE_INTEGER + 1`)/lone surrogates, and deterministic UTF-16 key ordering across nested objects — pinned in **Task 2**.
2. **Budget conservation under real overspend & negative bounds**: `cap === free + delegated + held + risk + actual` holds on every reserve/delegate/release, while `actual > reserved` records truthful usage, sets `netRemaining < 0n` and `frozen = true` without throwing away cost or truncating — pinned in **Task 3**.
3. **Authorization separation-of-duties & post-revocation reconciliation**: requester cannot self-approve `ApproveAction`, producer cannot self-verify `VerifyStep`, cross-tenant references return non-enumerable `NOT_FOUND_OR_FORBIDDEN`, and `SettleUsage`/`ReconcileFact` remain allowed after `companyStopped` or worker lease revocation while `CommitAction` is denied — pinned in **Task 4**.
4. **PostgreSQL harness idempotency & append-only fact guard**: fresh migration + repeated re-run are idempotent, `pgvector` extension works, and database triggers reject `UPDATE`/`DELETE` on append-only audit/ledger tables — pinned in **Task 5**.
5. **Docker sandbox escape, network isolation & orphan container leaks**: host secret env vars are invisible, `--network=none` blocks outbound TCP/DNS, read-only input mount rejects writes, path traversal/symlink escape is blocked, and timeout kills runaway processes with zero leftover containers — pinned in **Task 7**.

---

## File Structure Map

```text
d:/Project/OPC/
├── package.json                                  # Root workspace scripts & devDependencies
├── pnpm-workspace.yaml                           # Workspace globs: packages/*, apps/*
├── tsconfig.base.json                            # Strict shared TS compiler options
├── vitest.config.ts                              # Workspace Vitest configuration
├── .gitignore                                    # Node, dist, coverage, .env, tmp artifacts
├── .env.example                                  # Documented local env variables (no secrets)
├── deploy/
│   └── docker-compose.yml                        # Isolated PG16+pgvector (port 54329)
├── migrations/
│   └── 0000_phase0_meta.sql                      # Extensions (pgcrypto, vector) + schema meta & append-only guard function
├── packages/
│   ├── shared/
│   │   ├── package.json
│   │   ├── tsconfig.json
│   │   ├── src/
│   │   │   ├── index.ts
│   │   │   ├── errors.ts                         # OpcError & OpcErrorCode union
│   │   │   ├── ids.ts                            # Branded UUID types & Zod validators
│   │   │   ├── money.ts                          # MicroUsd BigInt helpers & arithmetic
│   │   │   └── canonical.ts                      # RFC 8785 JCS serializer & SHA-256 command digest
│   │   └── test/
│   │       ├── canonical.test.ts
│   │       └── money.test.ts
│   ├── domain/
│   │   ├── package.json
│   │   ├── tsconfig.json
│   │   ├── src/
│   │   │   ├── index.ts
│   │   │   ├── state-machines.ts                 # Task, Run, Step, ActionIntent, DispatchAttempt transition guards
│   │   │   ├── budget.ts                         # Hierarchical Envelope conservation & truthful overspend ledger logic
│   │   │   ├── quota.ts                          # max_agents headcount & max_requests fair queue selector
│   │   │   ├── commands.ts                       # 18 converged core command catalog + metadata
│   │   │   └── authorization.ts                  # v4.0 declarative authz + separation-of-duties evaluator
│   │   └── test/
│   │       ├── state-machines.test.ts
│   │       ├── budget.test.ts
│   │       ├── quota.test.ts
│   │       └── authorization.test.ts
│   ├── kernel/
│   │   ├── package.json
│   │   ├── tsconfig.json
│   │   └── src/
│   │       ├── index.ts
│   │       └── db/
│   │           ├── client.ts                     # pg Pool factory & safe transaction helper
│   │           ├── migrate.ts                    # Deterministic ordered SQL migration runner with checksum tracking
│   │           └── test-db.ts                    # Isolated per-suite PG database creator/cleaner
│   └── gateway/
│       ├── package.json
│       ├── tsconfig.json
│       ├── src/
│       │   ├── index.ts
│       │   ├── ports/
│       │   │   ├── model-port.ts                 # ModelGatewayPort & streaming usage types
│       │   │   ├── mcp-port.ts                   # McpGatewayPort & tool invocation contracts
│       │   │   ├── sandbox-port.ts               # SandboxRunnerPort & security policy types
│       │   │   └── coding-runtime-port.ts        # Capability-negotiated CodingRuntimePort
│       │   ├── testing/
│       │   │   ├── mock-model-provider.ts        # Deterministic streaming & fault-injecting Mock Model
│       │   │   ├── mock-mcp-server.ts            # Deterministic T0 tools & fault-injecting Mock MCP
│       │   │   └── holdout-fixtures.ts           # Frozen offline news/dedupe holdout dataset
│       │   ├── sandbox/
│       │   │   └── docker-sandbox.ts             # Hardened DockerSandboxRunner implementation
│       │   └── probes/
│       │       ├── types.ts                      # ProbeReport & CapabilityStatus schemas
│       │       ├── sandbox-probe.ts              # Live Docker security negative probe
│       │       ├── model-probe.ts                # Opt-in live LLM streaming/usage probe
│       │       ├── coding-cli-probe.ts           # Local Codex/Claude CLI capability probe
│       │       └── run-probes.ts                 # CLI entrypoint writing markdown evidence report
│       └── test/
│           └── mock-providers.test.ts
├── tests/
│   └── integration/
│       ├── db-harness.test.ts                    # Real PG16 + pgvector + migration idempotency + append-only guard
│       └── sandbox-security.test.ts              # Real Docker isolation negative tests
└── docs/
    └── evidence/
        └── phase-0-probe-report.md               # Generated real probe evidence report
```

---

### Task 1: Preserve Legacy Git History, Repair `pnpm` Toolchain & Scaffold TypeScript Monorepo

**Files:**
- Create: `package.json`, `pnpm-workspace.yaml`, `tsconfig.base.json`, `vitest.config.ts`, `.gitignore`, `.env.example`
- Create: `packages/shared/package.json`, `packages/shared/tsconfig.json`, `packages/shared/src/index.ts`
- Create: `packages/domain/package.json`, `packages/domain/tsconfig.json`, `packages/domain/src/index.ts`
- Create: `packages/kernel/package.json`, `packages/kernel/tsconfig.json`, `packages/kernel/src/index.ts`
- Create: `packages/gateway/package.json`, `packages/gateway/tsconfig.json`, `packages/gateway/src/index.ts`

**Interfaces:**
- Consumes: Host `node` (>= 22), `git`, `docker`
- Produces: Working `pnpm` workspace supporting `pnpm typecheck`, `pnpm test`, `pnpm --filter @opc/<pkg> ...`

- [ ] **Step 1: Fix Git safe.directory and archive legacy Python prototype history**

Run:
```powershell
git config --global --add safe.directory D:/Project/OPC
git -C d:/Project/OPC branch -f archive/python-v1.3.2 HEAD
git -C d:/Project/OPC show-ref --heads
```
Expected: `refs/heads/archive/python-v1.3.2` and `refs/heads/main` both point to `f83e2b8...`.

- [ ] **Step 2: Install working standalone `pnpm` on Windows and verify version**

Machine audit found `C:\Program Files\nodejs\node_modules\npm` missing and fallback `pnpm.cmd` broken. Install official standalone `pnpm.exe` (via `winget install -e --id pnpm.pnpm` or standalone binary to `%LOCALAPPDATA%\pnpm`), ensure it precedes the broken fallback in `PATH`, and verify:
Run: `pnpm --version && node --version`
Expected: `pnpm` prints `10.x.x` (exit code 0) and `node` prints `v24.20.0`.

- [ ] **Step 3: Create workspace root config and four Phase-0 package manifests**

Create `package.json` (private monorepo root with `"type": "module"`, scripts `typecheck`, `test`, `test:unit`, `test:integration`, `probe:phase0`, devDependencies `typescript`, `vitest`, `tsx`, `@types/node`, `zod`, `pg`, `@types/pg`), `pnpm-workspace.yaml` (`packages: ["packages/*", "apps/*"]`), `tsconfig.base.json` (`target: "ES2023"`, `module: "NodeNext"`, `moduleResolution: "NodeNext"`, `strict: true`, `noUncheckedIndexedAccess: true`, `exactOptionalPropertyTypes: true`, `composite: true`, `declaration: true`), `vitest.config.ts`, `.gitignore`, `.env.example`, and minimal `package.json` + `tsconfig.json` + `src/index.ts` for `@opc/shared`, `@opc/domain`, `@opc/kernel`, `@opc/gateway`.

- [ ] **Step 4: Install workspace dependencies and run smoke typecheck**

Run: `pnpm install && pnpm typecheck`
Expected: Lockfile `pnpm-lock.yaml` created cleanly; `tsc` exits with code 0.

- [ ] **Step 5: Commit clean TypeScript baseline on `main` (legacy Python preserved on `archive/python-v1.3.2`)**

Run:
```powershell
git -C d:/Project/OPC add -A
git -C d:/Project/OPC commit -m "chore(phase0): archive python v1.3.2 and scaffold TypeScript monorepo"
```
Expected: Clean `git status` on `main`; `git log -n 1` shows the new commit while `archive/python-v1.3.2` retains all prior history.

---

### Task 2: `@opc/shared` — Error Codes, Branded IDs, `BigInt` Micro-USD Money & RFC 8785 Canonical Hashing

**Files:**
- Create: `packages/shared/src/errors.ts`
- Create: `packages/shared/src/ids.ts`
- Create: `packages/shared/src/money.ts`
- Create: `packages/shared/src/canonical.ts`
- Modify: `packages/shared/src/index.ts`
- Test: `packages/shared/test/money.test.ts`, `packages/shared/test/canonical.test.ts`

**Interfaces:**
- Consumes: `zod`, `node:crypto`
- Produces:
  - `OpcErrorCode` union (`UNAUTHORIZED`, `FORBIDDEN`, `NOT_FOUND_OR_FORBIDDEN`, `SEPARATION_OF_DUTIES_VIOLATION`, `INVALID_STATE_TRANSITION`, `CONFLICT_CAS`, `IDEMPOTENCY_CONFLICT`, `BUDGET_EXCEEDED`, `QUOTA_EXCEEDED`, `RESOURCE_BUSY`, `COMPANY_STOPPED`, `FENCING_EPOCH_STALE`, `VALIDATION_ERROR`, `UNKNOWN_EXTERNAL_EFFECT`)
  - `class OpcError extends Error { readonly code: OpcErrorCode; readonly details?: Record<string, unknown> }`
  - `type MicroUsd = bigint & { readonly __brand: 'MicroUsd' }`; `microUsd(value: bigint): MicroUsd`, `nonNegativeMicroUsd(value: bigint): MicroUsd`, `usdStringToMicroUsd(decimalStr: string): MicroUsd`, `formatMicroUsd(value: MicroUsd): string`
  - `BrandId<T>` helpers (`CompanyId`, `PrincipalId`, `OrgId`, `TaskId`, `RunId`, `StepId`, `LeaseId`, `ActionId`, `ApprovalId`, `EnvelopeId`, `TicketId`) + Zod UUID schemas
  - `canonicalizeJson(value: unknown): string`
  - `computeCommandDigest(input: { operation: string; companyId: string; principalId: string; payload: unknown }): string`

- [ ] **Step 1: Write failing unit tests for `money.ts` and `canonical.ts` (including Review Focus #1)**

Create `packages/shared/test/money.test.ts`:
```ts
import { describe, expect, it } from 'vitest';
import { formatMicroUsd, microUsd, nonNegativeMicroUsd, usdStringToMicroUsd } from '../src/money.js';
import { OpcError } from '../src/errors.js';

describe('MicroUsd money helpers', () => {
  it('converts exact decimal USD strings without floating-point drift', () => {
    expect(usdStringToMicroUsd('0.1')).toBe(100_000n);
    expect(usdStringToMicroUsd('12.345678')).toBe(12_345_678n);
    expect(usdStringToMicroUsd('-0.000001')).toBe(-1n);
    expect(formatMicroUsd(microUsd(12_345_678n))).toBe('12.345678');
    expect(formatMicroUsd(microUsd(-500n))).toBe('-0.000500');
  });

  it('rejects more than 6 fractional digits or malformed decimals', () => {
    expect(() => usdStringToMicroUsd('0.0000001')).toThrow(OpcError);
    expect(() => usdStringToMicroUsd('1e3')).toThrow(OpcError);
    expect(() => usdStringToMicroUsd('NaN')).toThrow(OpcError);
  });

  it('rejects negative values in nonNegativeMicroUsd', () => {
    expect(nonNegativeMicroUsd(0n)).toBe(0n);
    expect(() => nonNegativeMicroUsd(-1n)).toThrow(OpcError);
  });
});
```

Create `packages/shared/test/canonical.test.ts`:
```ts
import { describe, expect, it } from 'vitest';
import { canonicalizeJson, computeCommandDigest } from '../src/canonical.js';
import { OpcError } from '../src/errors.js';

describe('RFC 8785 canonical JSON and command digest', () => {
  it('sorts object keys by UTF-16 code units and normalizes -0 to 0', () => {
    const a = canonicalizeJson({ b: 1, a: -0, nested: { z: true, a: [2, 1] } });
    const b = canonicalizeJson({ nested: { a: [2, 1], z: true }, a: 0, b: 1 });
    expect(a).toBe('{"a":0,"b":1,"nested":{"a":[2,1],"z":true}}');
    expect(a).toBe(b);
  });

  it('rejects NaN, Infinity, unsafe integers, and lone UTF-16 surrogates', () => {
    expect(() => canonicalizeJson({ x: Number.NaN })).toThrow(OpcError);
    expect(() => canonicalizeJson({ x: Number.POSITIVE_INFINITY })).toThrow(OpcError);
    expect(() => canonicalizeJson({ x: Number.MAX_SAFE_INTEGER + 1 })).toThrow(OpcError);
    expect(() => canonicalizeJson({ s: '\uD800' })).toThrow(OpcError);
  });

  it('rejects BigInt directly in untyped JSON unless serialized as string', () => {
    expect(() => canonicalizeJson({ amt: 10n })).toThrow(OpcError);
  });

  it('produces stable 64-hex SHA-256 command digest sensitive to operation and payload', () => {
    const d1 = computeCommandDigest({
      operation: 'CreateTask',
      companyId: '00000000-0000-4000-8000-000000000001',
      principalId: '00000000-0000-4000-8000-000000000002',
      payload: { b: 2, a: 1 },
    });
    const d2 = computeCommandDigest({
      operation: 'CreateTask',
      companyId: '00000000-0000-4000-8000-000000000001',
      principalId: '00000000-0000-4000-8000-000000000002',
      payload: { a: 1, b: 2 },
    });
    const d3 = computeCommandDigest({
      operation: 'TransitionTask',
      companyId: '00000000-0000-4000-8000-000000000001',
      principalId: '00000000-0000-4000-8000-000000000002',
      payload: { a: 1, b: 2 },
    });
    expect(d1).toMatch(/^[0-9a-f]{64}$/);
    expect(d1).toBe(d2);
    expect(d1).not.toBe(d3);
  });
});
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `pnpm --filter @opc/shared test`
Expected: FAIL (`Cannot find module '../src/money.js'` / `'../src/canonical.js'`).

- [ ] **Step 3: Implement `errors.ts`, `ids.ts`, `money.ts`, `canonical.ts` and re-export in `index.ts`**

Implement exact signatures above in `packages/shared/src/`:
- `canonicalizeJson`: enforce max recursion depth 64; reject non-finite numbers, integers outside safe range (`Math.trunc(n) === n && !Number.isSafeInteger(n)`), `bigint`/`undefined`/`function`/`symbol`, and lone UTF-16 surrogates (scan string char codes `0xD800..0xDFFF`); serialize keys sorted with `< / >` UTF-16 code-unit comparator (RFC 8785 Section 3.2.3); normalize `Object.is(n, -0)` to `'0'`.
- `usdStringToMicroUsd`: regex `/^(-?)(\d+)(?:\.(\d{1,6}))?$/`, pad fractional digits to 6, compute exact `BigInt` with zero float math.

- [ ] **Step 4: Run tests and typecheck to verify pass**

Run: `pnpm --filter @opc/shared test && pnpm typecheck`
Expected: All `@opc/shared` tests PASS and `tsc` exits 0.

- [ ] **Step 5: Commit**

Run: `git -C d:/Project/OPC add packages/shared && git -C d:/Project/OPC commit -m "feat(shared): add OpcError, branded IDs, MicroUsd BigInt, and RFC 8785 canonical hashing"`

---

### Task 3: `@opc/domain` — Core State Machines, Hierarchical Budget Conservation & Quota Fairness Engine

**Files:**
- Create: `packages/domain/src/state-machines.ts`
- Create: `packages/domain/src/budget.ts`
- Create: `packages/domain/src/quota.ts`
- Modify: `packages/domain/src/index.ts`
- Test: `packages/domain/test/state-machines.test.ts`, `packages/domain/test/budget.test.ts`, `packages/domain/test/quota.test.ts`

**Interfaces:**
- Consumes: `@opc/shared` (`OpcError`, `MicroUsd`, `microUsd`, `nonNegativeMicroUsd`)
- Produces:
  - State unions & pure transition guards:
    - `TaskStatus` (`DRAFT | READY | ACTIVE | WAITING_APPROVAL | BLOCKED | VERIFYING | STALE | CANCELLING | COMPLETED | FAILED | CANCELLED`), `assertTaskTransition(from, to)`
    - `RunStatus` (`CREATED | ADMITTED | RUNNING | WAITING | CHECKPOINTED | CANCELLING | SUCCEEDED | FAILED | CANCELLED | LOST`), `assertRunTransition(from, to)`
    - `StepStatus` (`READY | LEASED | RUNNING | WAITING | READY_TO_RESUME | RETRY_READY | VERIFYING | CANCELLING | SUCCEEDED | FAILED | CANCELLED | LOST`), `assertStepTransition(from, to)`
    - `ActionIntentStatus` (`PROPOSED | PREPARED | AUTHORIZED | DISPATCH_INTENT | DISPATCHED | UNKNOWN | RETRY_READY | MANUAL_REVIEW | SUCCEEDED | FAILED | CANCELLED`), `assertActionTransition(from, to)`
    - `DispatchAttemptStatus` (`AUTHORIZED | HANDOFF_MARKED | ACKNOWLEDGED | UNKNOWN | NOT_SENT | EFFECT_CONFIRMED | NO_EFFECT | SUPERSEDED`), `assertDispatchAttemptTransition(from, to)`
  - Budget conservation pure transitions:
    - `EnvelopeState { cap, free, delegated, held, risk, actual, netOverspend: MicroUsd; frozen: boolean; closed: boolean }`
    - `assertEnvelopeConservation(env: EnvelopeState): void` (invariant: `env.cap === env.free + env.delegated + env.held + env.risk + env.actual`)
    - `reserveFromEnvelope(env, amount): EnvelopeState`
    - `delegateFromEnvelope(env, amount): EnvelopeState`
    - `moveHeldToRisk(env, amount): EnvelopeState`
    - `releaseReservationFromEnvelope(env, amount): EnvelopeState`
    - `settleUsageOnEnvelope(env, { reservedToConsume, actualAmount }): EnvelopeState` (when `actualAmount > reservedToConsume`: consumes `reservedToConsume` from `held`, moves overflow from `free` if available, records any remaining excess in `netOverspend` AND sets `frozen = true`, preserving conservation invariant!)
  - Quota & concurrency pure engine:
    - `AgentLifecycle` (`CREATED | ACTIVE | SUSPENDED | QUARANTINED | RETIRED`)
    - `QuotaPolicy { maxAgents: number; maxRequests: number; maxQueued: number; maxWaitMs: number }`
    - `RequestTicketState` (`QUEUED | RESERVED | HANDOFF_MARKED | UNKNOWN | RELEASED | CANCELLED | EXPIRED`)
    - `evaluateHeadcountAdmission(policy, activeNonRetiredCount): { allowed: boolean; overLimit: boolean; remaining: number }`
    - `countOccupiedRequestSlots(tickets: readonly { state: RequestTicketState }[]): number` (counts strictly `RESERVED | HANDOFF_MARKED | UNKNOWN`)
    - `selectFairQueuedTickets(input: { policy: QuotaPolicy; occupiedSlots: number; nowMs: number; queued: readonly QueuedTicketCandidate[]; agingHalfLifeMs: number }): QueuedTicketCandidate[]` (priority + bounded aging + `queueSeq` deterministic tie-break; skips ineligible head without blocking eligible successors)

- [ ] **Step 1: Write failing unit tests for state machines, budget conservation (Review Focus #2), and quota fairness**

Create `packages/domain/test/state-machines.test.ts`:
- Assert valid paths (`DRAFT -> READY -> ACTIVE -> VERIFYING -> COMPLETED`, `STEP READY -> LEASED -> RUNNING -> WAITING -> READY_TO_RESUME -> LEASED`, `ACTION AUTHORIZED -> DISPATCH_INTENT -> UNKNOWN -> SUCCEEDED`).
- Assert forbidden transitions throw `OpcError('INVALID_STATE_TRANSITION')`: terminal states (`COMPLETED`, `FAILED`, `CANCELLED`, `LOST` Run) cannot transition; `ACTIVE -> COMPLETED` directly without `VERIFYING` is forbidden; `UNKNOWN` Action cannot transition directly to `DISPATCH_INTENT` (must reconcile to `RETRY_READY` / `SUCCEEDED` / `FAILED` first); `STALE` Task cannot transition directly to `COMPLETED`.

Create `packages/domain/test/budget.test.ts`:
- Assert `reserveFromEnvelope` + `delegateFromEnvelope` + `releaseReservationFromEnvelope` maintain `cap === free + delegated + held + risk + actual` at every step.
- Assert reserving more than `free` or reserving on a `frozen` or `closed` envelope throws `OpcError('BUDGET_EXCEEDED')`.
- Assert **Review Focus #2 (overspend)**: given `cap = 1_000_000n`, `free = 200_000n`, `held = 800_000n`, settling `reservedToConsume = 800_000n` with `actualAmount = 1_500_000n` MUST NOT throw or truncate: `actual` absorbs `800_000n + 200_000n = 1_000_000n`, `free = 0n`, `held = 0n`, `netOverspend = 500_000n`, `frozen = true`, `assertEnvelopeConservation` passes, and any subsequent `reserveFromEnvelope` throws `BUDGET_EXCEEDED`.

Create `packages/domain/test/quota.test.ts`:
- Assert `maxAgents = 5`: 4 `ACTIVE` + 1 `SUSPENDED` (dormant) = 5 occupied → 6th creation denied (`QUOTA_EXCEEDED`); retiring 1 drops count to 4 → allowed.
- Assert `countOccupiedRequestSlots` counts `RESERVED`, `HANDOFF_MARKED`, `UNKNOWN` and excludes `QUEUED`, `RELEASED`, `CANCELLED`, `EXPIRED`.
- Assert `selectFairQueuedTickets` with `maxRequests = 3`, `occupiedSlots = 1` selects at most 2 eligible tickets, skips an ineligible head (`eligible: false`) so next eligible ticket proceeds, breaks equal effective-priority ties deterministically by `queueSeq`, and elevates long-waiting lower-priority tickets via aging.

- [ ] **Step 2: Run tests to verify they fail**

Run: `pnpm --filter @opc/domain test`
Expected: FAIL (`Cannot find module`).

- [ ] **Step 3: Implement `state-machines.ts`, `budget.ts`, and `quota.ts`**

Write clean, immutable pure TypeScript implementations using `ReadonlyMap` / `ReadonlySet` transition tables and `BigInt` conservation checks. Export everything from `packages/domain/src/index.ts`.

- [ ] **Step 4: Run tests and typecheck to verify pass**

Run: `pnpm --filter @opc/domain test && pnpm typecheck`
Expected: All state-machine, budget, and quota tests PASS.

- [ ] **Step 5: Commit**

Run: `git -C d:/Project/OPC add packages/domain && git -C d:/Project/OPC commit -m "feat(domain): add core state machines, budget conservation, and quota fairness engine"`

---

### Task 4: `@opc/domain` — Converged 18-Command Catalog & v4.0 Declarative Authorization Evaluator

**Files:**
- Create: `packages/domain/src/commands.ts`
- Create: `packages/domain/src/authorization.ts`
- Modify: `packages/domain/src/index.ts`
- Test: `packages/domain/test/authorization.test.ts`

**Interfaces:**
- Consumes: `@opc/shared` (`OpcErrorCode`, `CompanyId`, `PrincipalId`)
- Produces:
  - `CoreCommandName` union of the exact 18 converged commands (`BootstrapCompany`, `SetQuotaPolicy`, `StopCompany`, `RearmCompany`, `CreateTask`, `TransitionTask`, `ClaimStep`, `SubmitStepOutcome`, `VerifyStep`, `PrepareAction`, `ApproveAction`, `CommitAction`, `ReconcileFact`, `SettleUsage`, `RouteOrgRequest`, `ManageAgentLifecycle`, `PublishCapability`, `QueryAuthorizedView`)
  - `CommandPolicySpec { name: CoreCommandName; mutating: boolean; permission: string; allowedActorKinds: readonly ActorKind[]; separation: 'none' | 'not_requester' | 'not_producer'; allowWhenCompanyStopped: boolean; allowAfterExecutionRevoked: boolean; requiresActiveLease: boolean }`
  - `COMMAND_POLICY_REGISTRY: Readonly<Record<CoreCommandName, CommandPolicySpec>>`
  - `evaluateCommandAuthorization(ctx: TrustedAuthContext): { allowed: true } | { allowed: false; code: OpcErrorCode; reason: string }`

- [ ] **Step 1: Write failing authorization & separation-of-duties tests (Review Focus #3)**

Create `packages/domain/test/authorization.test.ts`:
- Assert all 18 `CoreCommandName` entries exist in `COMMAND_POLICY_REGISTRY` with non-empty `permission` and explicit `allowedActorKinds`.
- Assert cross-tenant anchor mismatch (`actor.companyId !== resource.companyId`) returns `{ allowed: false, code: 'NOT_FOUND_OR_FORBIDDEN' }` (non-enumerable, never leaks existence).
- Assert missing or revoked grant returns `{ allowed: false, code: 'FORBIDDEN' }`.
- Assert **Separation of Duties**:
  - `ApproveAction` where `actor.principalId === resource.requesterPrincipalId` → `{ allowed: false, code: 'SEPARATION_OF_DUTIES_VIOLATION' }`;
  - `VerifyStep` where `actor.principalId === resource.producerPrincipalId` → `{ allowed: false, code: 'SEPARATION_OF_DUTIES_VIOLATION' }`;
  - `ReconcileFact` where `actor.principalId === resource.producerPrincipalId` → `{ allowed: false, code: 'SEPARATION_OF_DUTIES_VIOLATION' }`.
- Assert **Post-stop / post-revocation fact settlement**:
  - When `companyStopped: true`, `CommitAction` and `ClaimStep` return `{ allowed: false, code: 'COMPANY_STOPPED' }`;
  - When `companyStopped: true` and original worker execution lease expired/revoked, an independent finance/reconciler actor with valid current `usage.settle` / `action.reconcile` grant executing `SettleUsage` or `ReconcileFact` returns `{ allowed: true }`.
- Assert `ClaimStep` does NOT require a pre-existing active lease (`requiresActiveLease === false`), whereas `SubmitStepOutcome` and `CommitAction` DO require an active matching lease with current fencing epoch.
- Assert `QueryAuthorizedView` with `receiptOwnerPrincipalId !== actor.principalId` (and without explicit `audit.read_all` grant) returns `{ allowed: false, code: 'NOT_FOUND_OR_FORBIDDEN' }`.

- [ ] **Step 2: Run test to verify it fails**

Run: `pnpm --filter @opc/domain test`
Expected: FAIL (`Cannot find module '../src/authorization.js'`).

- [ ] **Step 3: Implement `commands.ts` and `authorization.ts`**

Enforce strict evaluation order matching v4.0 [API_AUTHORIZATION_CONTRACT.md](file:///C:/Users/Administrator/.gemini/antigravity/brain/5a555c1b-38f2-45b9-8924-59e2961c57bd/scratch/design_doc_v4/OPC-OS-v4.0.0-draft/engineering/API_AUTHORIZATION_CONTRACT.md):
1. Unknown operation → deny.
2. Actor active & company scope match across all nested object company IDs → else `NOT_FOUND_OR_FORBIDDEN`.
3. Actor kind eligible & current non-revoked, non-expired grant covers `spec.permission` → else `FORBIDDEN`.
4. Company stopped check (unless `spec.allowWhenCompanyStopped`) → else `COMPANY_STOPPED`.
5. Lease/fencing epoch check when `spec.requiresActiveLease` → else `FENCING_EPOCH_STALE`.
6. Separation-of-duties check (`not_requester` / `not_producer`) → else `SEPARATION_OF_DUTIES_VIOLATION`.
7. Read receipt visibility check for `QueryAuthorizedView`.

- [ ] **Step 4: Run tests and typecheck to verify pass**

Run: `pnpm --filter @opc/domain test && pnpm typecheck`
Expected: All authorization tests PASS.

- [ ] **Step 5: Commit**

Run: `git -C d:/Project/OPC add packages/domain && git -C d:/Project/OPC commit -m "feat(domain): add 18-command catalog and v4.0 authorization evaluator"`

---

### Task 5: Local PostgreSQL 16 (`pgvector`) Compose Infrastructure & Deterministic Migration Harness

**Files:**
- Create: `deploy/docker-compose.yml`
- Create: `migrations/0000_phase0_meta.sql`
- Create: `packages/kernel/src/db/client.ts`
- Create: `packages/kernel/src/db/migrate.ts`
- Create: `packages/kernel/src/db/test-db.ts`
- Modify: `packages/kernel/src/index.ts`
- Test: `tests/integration/db-harness.test.ts`

**Interfaces:**
- Consumes: `@opc/shared`, `pg`, `node:fs/promises`, `node:crypto`, local Docker `pgvector/pgvector:pg16`
- Produces:
  - `createPgPool(connectionString: string): Pool`
  - `withTransaction<T>(pool: Pool, fn: (client: PoolClient) => Promise<T>): Promise<T>`
  - `runMigrations(pool: Pool, migrationsDir: string): Promise<{ applied: string[]; skipped: string[] }>`
  - `withIsolatedTestDb<T>(migrationsDir: string, fn: (pool: Pool) => Promise<T>): Promise<T>`

- [ ] **Step 1: Create `deploy/docker-compose.yml` and `migrations/0000_phase0_meta.sql`**

- `deploy/docker-compose.yml`: service `opc-postgres` using locally cached `pgvector/pgvector:pg16`, port `127.0.0.1:54329:5432`, user `opc`, password `opc_dev_only`, database `opc_dev`, healthcheck `pg_isready -U opc -d opc_dev`.
- `migrations/0000_phase0_meta.sql`:
  - `CREATE EXTENSION IF NOT EXISTS pgcrypto;`
  - `CREATE EXTENSION IF NOT EXISTS vector;`
  - `CREATE SCHEMA IF NOT EXISTS opc;`
  - Reusable append-only trigger function `opc.protect_immutable_fact()` raising `'immutable fact cannot be modified or deleted'`.
  - Phase-0 verification table `opc.phase0_fact_canary (company_id uuid NOT NULL, id uuid PRIMARY KEY, note text NOT NULL, embedding vector(3), created_at timestamptz NOT NULL DEFAULT clock_timestamp())` with `BEFORE UPDATE OR DELETE` trigger invoking `opc.protect_immutable_fact()`.

- [ ] **Step 2: Write failing integration test `tests/integration/db-harness.test.ts` (Review Focus #4)**

Assert against a real isolated test database created via `withIsolatedTestDb`:
1. First `runMigrations` applies `0000_phase0_meta.sql`; second `runMigrations` reports `applied: []`, `skipped: ['0000_phase0_meta.sql']` (idempotent).
2. Modifying a migration checksum triggers `OpcError('VALIDATION_ERROR')` instead of silently drifting.
3. `pgvector` `<->` cosine/L2 query works on `opc.phase0_fact_canary`.
4. `INSERT` succeeds, while `UPDATE` and `DELETE` on `opc.phase0_fact_canary` fail with PG exception `immutable fact cannot be modified or deleted`.

- [ ] **Step 3: Start local `opc-postgres` container and verify test fails before implementation**

Run: `docker compose -f deploy/docker-compose.yml up -d --wait && pnpm vitest run tests/integration/db-harness.test.ts`
Expected: PG container healthy on `127.0.0.1:54329`; test fails because `packages/kernel/src/db/*` does not exist yet.

- [ ] **Step 4: Implement `client.ts`, `migrate.ts`, and `test-db.ts` in `packages/kernel/src/db/`**

`runMigrations` maintains `public.opc_schema_migrations (filename text PRIMARY KEY, sha256 text NOT NULL, applied_at timestamptz NOT NULL DEFAULT now())` inside a single advisory-locked migration pass, verifies checksums of already-applied files, and applies pending `.sql` files in lexical order each inside a transaction. `withIsolatedTestDb` creates a unique `opc_test_<random>` DB, runs migrations, passes the pool to `fn`, and always closes pool + `DROP DATABASE ... WITH (FORCE)` in `finally`.

- [ ] **Step 5: Run real PG integration test and typecheck to verify pass**

Run: `pnpm vitest run tests/integration/db-harness.test.ts && pnpm typecheck`
Expected: All 4 real PostgreSQL integration assertions PASS.

- [ ] **Step 6: Commit**

Run: `git -C d:/Project/OPC add deploy migrations packages/kernel tests/integration/db-harness.test.ts && git -C d:/Project/OPC commit -m "feat(kernel): add PG16+pgvector compose, idempotent migration runner, and isolated test DB harness"`

---

### Task 6: `@opc/gateway` — Port Contracts, Deterministic Offline Mock Providers & Holdout Fixtures

**Files:**
- Create: `packages/gateway/src/ports/model-port.ts`
- Create: `packages/gateway/src/ports/mcp-port.ts`
- Create: `packages/gateway/src/ports/sandbox-port.ts`
- Create: `packages/gateway/src/ports/coding-runtime-port.ts`
- Create: `packages/gateway/src/testing/mock-model-provider.ts`
- Create: `packages/gateway/src/testing/mock-mcp-server.ts`
- Create: `packages/gateway/src/testing/holdout-fixtures.ts`
- Modify: `packages/gateway/src/index.ts`
- Test: `packages/gateway/test/mock-providers.test.ts`

**Interfaces:**
- Consumes: `@opc/shared` (`MicroUsd`, `OpcError`)
- Produces:
  - `ModelGatewayPort { describe(): ModelCapabilities; invokeStream(req: ModelInvokeRequest, signal?: AbortSignal): AsyncIterable<ModelStreamEvent> }`
  - `McpGatewayPort { listTools(): Promise<McpToolDescriptor[]>; callTool(req: McpToolCallRequest, signal?: AbortSignal): Promise<McpToolCallResult> }`
  - `SandboxRunnerPort { run(req: SandboxRunRequest): Promise<SandboxRunResult> }`
  - `CodingRuntimePort { describe(): CodingRuntimeCapabilities; runTask(req: CodingTaskRequest, signal?: AbortSignal): Promise<CodingTaskResult> }` (explicitly declares `'supported' | 'unsupported' | 'unknown'` per capability — never assumes unsupported checkpoint/resume!)
  - `MockModelProvider` supporting scripted responses, token usage reporting, delay, `AbortSignal` cancellation, forced `UNKNOWN` transport drop after partial stream, and malformed JSON injection.
  - `MockMcpServer` implementing deterministic T0 `text.dedupe_lines` tool (`alpha\nbeta\nalpha\n` -> `alpha\nbeta\n`) + scripted failure / `UNKNOWN` fault modes.
  - `HOLDOUT_NEWS_BATCH_V1`: frozen offline dataset (10 authorized synthetic public-news items with exact duplicates, near-duplicates, and expected canonical output hash) for Phase 1–3 regression & A/B/C benchmarking.

- [ ] **Step 1: Write failing unit tests for MockModelProvider, MockMcpServer, and Holdout Fixtures**

Create `packages/gateway/test/mock-providers.test.ts`:
- Assert `MockModelProvider` streams chunks and yields exact `usage` (`inputTokens`, `outputTokens`, `costMicroUsd`) with zero network calls.
- Assert `MockModelProvider` with `faultMode: 'drop_mid_stream'` throws `OpcError('UNKNOWN_EXTERNAL_EFFECT')` after emitting partial chunks so callers can test `UNKNOWN` reconciliation.
- Assert `MockModelProvider` respects `AbortSignal` cancellation cleanly.
- Assert `MockMcpServer.callTool('text.dedupe_lines', { text: 'alpha\nbeta\nalpha\n' })` returns `{ text: 'alpha\nbeta\n', removedCount: 1 }` deterministically.
- Assert `HOLDOUT_NEWS_BATCH_V1` exposes immutable frozen items with a stable expected content SHA-256.

- [ ] **Step 2: Run test to verify it fails**

Run: `pnpm --filter @opc/gateway test`
Expected: FAIL (`Cannot find module`).

- [ ] **Step 3: Implement the 4 Port interfaces, Mock Providers, and Holdout Fixtures**

Keep all port interfaces narrow, serializable, and strict-typed with explicit `AbortSignal` support and explicit `CapabilitySupport = 'supported' | 'unsupported' | 'unknown'`.

- [ ] **Step 4: Run tests and typecheck to verify pass**

Run: `pnpm --filter @opc/gateway test && pnpm typecheck`
Expected: All mock provider and fixture tests PASS.

- [ ] **Step 5: Commit**

Run: `git -C d:/Project/OPC add packages/gateway && git -C d:/Project/OPC commit -m "feat(gateway): define gateway ports, offline mock providers, and frozen holdout fixtures"`

---

### Task 7: Hardened `DockerSandboxRunner`, Live Security Negative Tests & Phase-0 Probe Evidence Report

**Files:**
- Create: `packages/gateway/src/sandbox/docker-sandbox.ts`
- Create: `packages/gateway/src/probes/types.ts`
- Create: `packages/gateway/src/probes/sandbox-probe.ts`
- Create: `packages/gateway/src/probes/model-probe.ts`
- Create: `packages/gateway/src/probes/coding-cli-probe.ts`
- Create: `packages/gateway/src/probes/run-probes.ts`
- Test: `tests/integration/sandbox-security.test.ts`
- Create (generated): `docs/evidence/phase-0-probe-report.md`

**Interfaces:**
- Consumes: `SandboxRunnerPort`, `node:child_process`, local Docker daemon (default image `python:3.11-alpine`, already cached locally; configurable via `OPC_SANDBOX_IMAGE`)
- Produces:
  - `class DockerSandboxRunner implements SandboxRunnerPort`
  - `runAllPhase0Probes(options?: { allowLivePaidModel?: boolean }): Promise<Phase0ProbeReport>`
  - Generated `docs/evidence/phase-0-probe-report.md` recording real host OS, Node/pnpm/Docker/PG versions, Sandbox security negative test results, Coding CLI availability matrix (`codex`, `claude`), and Model API probe status (`SKIPPED_NO_AUTH` unless user opts in with credentials).

- [ ] **Step 1: Write failing live Docker sandbox security integration tests (Review Focus #5)**

Create `tests/integration/sandbox-security.test.ts`:
1. **Benign execution**: runs deterministic script reading from read-only `/input/data.txt` and writing deduplicated output to `/output/result.txt` → exit 0, exact bytes returned.
2. **Secret non-leakage**: sets `process.env.OPC_HOST_CANARY_SECRET = 'TOP_SECRET_CANARY_999'` on host, runs script printing all container env vars → stdout MUST NOT contain `TOP_SECRET_CANARY_999`.
3. **Network egress blocked**: with `networkMode: 'none'`, script attempting TCP/DNS lookup to `1.1.1.1:53` or `example.com:80` MUST fail non-zero.
4. **Read-only input & rootfs**: script attempting to write to `/input/pwn.txt` or `/etc/pwn.txt` MUST fail (`EROFS` / permission denied).
5. **Path traversal / symlink rejection**: `DockerSandboxRunner` rejects any requested input/output relative path containing `..` or resolving outside its mounted dir before launching container.
6. **Timeout kill & zero orphan leak**: script running an infinite loop with `timeoutMs: 1500` MUST terminate with `timedOut: true` within ~3s, and querying `docker ps -a --filter label=opc.run_id=<runId>` MUST return empty output (zero leftover containers).

- [ ] **Step 2: Run test to verify it fails**

Run: `pnpm vitest run tests/integration/sandbox-security.test.ts`
Expected: FAIL (`Cannot find module`).

- [ ] **Step 3: Implement `DockerSandboxRunner` and the 3 Probe Modules**

`DockerSandboxRunner` details:
- Launches `docker run --rm --name opc-sbx-<id> --label opc.managed=true --label opc.run_id=<id> --network=none --read-only --tmpfs /tmp:rw,noexec,nosuid,size=64m --cap-drop=ALL --security-opt=no-new-privileges --memory=<memMb>m --pids-limit=64 --cpus=0.5 -v <hostInputDir>:/input:ro -v <hostOutputDir>:/output:rw <image> ...`
- Explicitly passes empty/allowlisted env only (never forwards `process.env`).
- Validates all host file paths with `path.resolve` containment check before mounting (Windows + POSIX safe).
- On timeout or abort, invokes `docker rm -f opc-sbx-<id>` in `finally` to guarantee zero zombie containers.
- `coding-cli-probe.ts`: probes `codex --version` and `claude --version` (plus `git worktree` support on local repo) and records exact `supported` / `unsupported` / `not_installed` matrix.
- `model-probe.ts`: NEVER makes unapproved paid calls; only runs live streaming/usage probe when `OPC_PROBE_ALLOW_LIVE_MODEL=1` and API credentials are set; otherwise records `SKIPPED_NO_LIVE_AUTH` cleanly.

- [ ] **Step 4: Run full Phase 0 test suite + generate real Phase 0 Probe Report**

Run:
```powershell
pnpm typecheck
pnpm test
pnpm probe:phase0
```
Expected:
- All unit tests (`@opc/shared`, `@opc/domain`, `@opc/gateway`) PASS.
- All real integration tests (`db-harness.test.ts` against PG16 + `pgvector`, `sandbox-security.test.ts` against Docker) PASS.
- `docs/evidence/phase-0-probe-report.md` generated with real timestamps, versions, and empirical probe results.

- [ ] **Step 5: Commit**

Run: `git -C d:/Project/OPC add packages/gateway tests/integration/sandbox-security.test.ts docs/evidence/phase-0-probe-report.md && git -C d:/Project/OPC commit -m "feat(phase0): implement DockerSandboxRunner, security negative tests, and Phase 0 probe report"`

---

## Phase 0 Exit Checklist (Gate to Phase 1)

- [ ] `archive/python-v1.3.2` branch preserves prior prototype history safely.
- [ ] `pnpm typecheck` and `pnpm test` pass 100% cleanly on Windows with zero paid API calls.
- [ ] Real PostgreSQL 16 (`pgvector`) migrations + append-only fact guard verified in `tests/integration/db-harness.test.ts`.
- [ ] Real Docker sandbox isolation + timeout cleanup verified in `tests/integration/sandbox-security.test.ts`.
- [ ] `docs/evidence/phase-0-probe-report.md` reviewed; next step is authoring & executing the Phase 1 (Deterministic Kernel v0.1) implementation plan.
