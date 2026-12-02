# OPC OS Phase A Design: Per-Task Persistent Conversation Threads & Multimodal Media / Video Editing Pipeline

**Date:** 2026-12-02  
**Branch:** `feat/magpie-codex-models`  
**Scope:** Phase A of the 3-phase Founder Workspace evolution (Phase A: Per-Task Persistent Threads + Multimodal/Video Upload & Local FFmpeg Sandbox; Phase B: Dynamic Task Replanning + Proactive Browser Login; Phase C: Recurring Proactive Mission Auto-Loop).

---

## 1. Goals & User-Visible Outcomes

1. **Per-Task Dedicated Persistent Conversation Threads**:
   - In **`用户工作台` (User View)**, the Founder has:
     - An **Inbox thread (`总台 / 新需求`)** for initiating new demands and cross-task status Q&A.
     - A **dedicated 1:1 persistent conversation thread for every Task** (`kind = 'task'`, unique per `(company_id, task_id)`).
   - Clicking a Task card on the right — or searching/selecting ANY legacy or completed task from the paginated thread switcher (independent of the overview task cap) — switches the left chat pane into that Task's dedicated thread.
   - Dispatching a new Task from a thread follows a **strict bind-before-READY saga**: `CreateTask(DRAFT)` → `bind-task` (seeding thread context & freezing authorized input media attachments) → `TransitionTask(DRAFT -> READY)`. The server refuses `DRAFT -> READY` on a proposal-managed draft until binding has committed, guaranteeing the first worker claim always sees committed inputs.
   - **Post-Completion Continuity**: Even after a Task reaches `COMPLETED`, its dedicated thread remains permanently open and usable for follow-up questions on deliverables, uploading new reference/media files, or generating a follow-up `proposal` card to spin up a next-phase Task.
   - All threads, messages, proposal dispatch records, and attachments persist in PostgreSQL (`migrations/0009_founder_threads_and_media.sql`), surviving page reloads, browser switches, and server restarts.

2. **Multimodal & Video Input + Local FFmpeg Processing + Playable Media Deliverables**:
   - The chat composer supports uploading images, videos, audio, PDFs, and general documents (click, drag-and-drop, paste) via streaming upload (`POST /api/founder-desk/attachments`, hard cap 100 MiB per file, atomic tenant storage reservation cap) stored in `LocalArtifactStore` (content-addressed SHA-256 blobs).
   - **Vision / Image Channel**: Image attachments (`image/png`, `image/jpeg`, `image/webp`, `image/gif`, up to 4 images × ≤ 4 MiB per turn, `detail: "low" | "auto"`) are passed as OpenAI-compatible multimodal `contentParts` ONLY to catalog-declared vision-capable models (`supportsVision: true`), using bounded image token & pricing admission through the existing reservation/quota/handoff/reconciliation pipeline.
   - **Media Processing Channel (Video / Audio Editing)**: Uploaded files attached to a Task are exposed to the Task's worker steps via a server-enforced, tenant-and-task-scoped `media.process_files` MCP tool running inside a hardened Docker container (`opc-media-sandbox:local`: `python:3.11-alpine` + `ffmpeg`, `--network=none`, `--read-only`, `--cap-drop=ALL`, `--security-opt=no-new-privileges`), with live lease heartbeats across staging/execution/publication, positive container-death confirmation before output capture, and runtime output byte/file caps.
   - Output videos/audio/images written to `/output/<relPath>` are streamed into `LocalArtifactStore`, registered in `opc.artifact_version`, and indexed in `opc.media_attachment` (`direction = 'output'`, tagged with `step_id`, `run_id`, `call_id`, `artifact_id`), then surfaced ONLY once bound to a submitted `opc.step_result` (`(company_id, step_id, run_id)`). Playback uses HTTP Range `206` streaming via short-lived HMAC-signed stream tickets re-checked against active principal/grant policy on every request, with `Cache-Control: no-store`.

3. **Hard Guardrails Preserved**:
   - Zero modifications to `packages/domain/src/commands.ts` or `migrations/0000`..`0008`.
   - Zero PostgreSQL RLS statements in `migrations/0009_*` (RLS reserved for M8).
   - Strict User View vs AI Ops View separation across live responses, persisted history, dispatch recovery, media projections, and mapped error payloads: User View NEVER exposes model IDs, tokens, micro-USD, `T0`–`T5`, `executionTier`, `stepKey`, `storage_ref`, `content_hash`, host file paths, raw provider/FFmpeg errors, or MCP configs.
   - Zero XSS / stored-HTML/SVG inline serving: media endpoints force `X-Content-Type-Options: nosniff`, `Content-Security-Policy: default-src 'none'; sandbox`, `Cache-Control: no-store`, and restrict `Content-Disposition: inline` strictly to a safe media MIME allowlist (blocking `text/html`, `image/svg+xml`, JS, XHTML).

---

## 2. Additive Database Migration (`migrations/0009_founder_threads_and_media.sql`)

100% idempotent DDL (`IF NOT EXISTS`), tenant-scoped via `company_id uuid NOT NULL REFERENCES opc.company(id)` and composite foreign keys:

### 2.1 `opc.conversation_thread`
- `company_id uuid NOT NULL REFERENCES opc.company(id)`
- `id uuid PRIMARY KEY`
- `created_by_principal_id uuid NOT NULL` — FK `(company_id, created_by_principal_id) REFERENCES opc.principal(company_id, id)`
- `kind text NOT NULL CHECK (kind IN ('inbox', 'task'))`
- `task_id uuid NULL` — FK `(company_id, task_id) REFERENCES opc.task(company_id, id)`
- `title text NOT NULL`
- `archived boolean NOT NULL DEFAULT false`
- `created_at timestamptz NOT NULL DEFAULT clock_timestamp()`
- `updated_at timestamptz NOT NULL DEFAULT clock_timestamp()`
- Constraints:
  - `UNIQUE (company_id, id)`
  - `CHECK ((kind = 'inbox' AND task_id IS NULL) OR (kind = 'task' AND task_id IS NOT NULL))`
  - Partial unique index: `CREATE UNIQUE INDEX IF NOT EXISTS idx_conversation_thread_company_task ON opc.conversation_thread (company_id, task_id) WHERE task_id IS NOT NULL;`
  - Lookup index: `idx_conversation_thread_principal_inbox (company_id, created_by_principal_id, kind, archived, updated_at DESC)`.

### 2.2 `opc.conversation_message`
- `company_id uuid NOT NULL REFERENCES opc.company(id)`
- `id uuid PRIMARY KEY`
- `thread_id uuid NOT NULL` — FK `(company_id, thread_id) REFERENCES opc.conversation_thread(company_id, id)`
- `seq_no bigint NOT NULL CHECK (seq_no >= 1)`
- `role text NOT NULL CHECK (role IN ('user', 'assistant'))`
- `author_principal_id uuid NULL` — FK `(company_id, author_principal_id) REFERENCES opc.principal(company_id, id)`
- `content text NOT NULL`
- `mode text NULL CHECK (mode IS NULL OR mode IN ('clarify', 'proposal', 'status_answer'))`
- `request_id uuid NULL`
- `request_digest text NULL CHECK (request_digest IS NULL OR request_digest ~ '^[0-9a-f]{64}$')`
- `turn_state text NOT NULL DEFAULT 'COMPLETED' CHECK (turn_state IN ('CLAIMED', 'HANDED_OFF', 'COMPLETED', 'INTERRUPTED'))`
- `meta_json jsonb NOT NULL DEFAULT '{}'::jsonb` (stores ONLY public allowlist fields: `followUpQuestions`, `proposalId`, `publicProposal`, `dispatchRef`, `referencedTasks`, `focusStepId`, `focusStepTitle`, `degraded` — never `executionTier`, `stepKey`, raw provider errors, or storage refs!)
- `created_at timestamptz NOT NULL DEFAULT clock_timestamp()`
- Constraints:
  - `UNIQUE (company_id, id)`
  - `UNIQUE (company_id, thread_id, seq_no)`
  - Partial unique index: `CREATE UNIQUE INDEX IF NOT EXISTS idx_conversation_message_request_role ON opc.conversation_message (company_id, thread_id, request_id, role) WHERE request_id IS NOT NULL;`
- Atomic sequence allocation: inside a short DB transaction (never held across network I/O), lock parent thread row (`SELECT id FROM opc.conversation_thread WHERE company_id = $1 AND id = $2 FOR UPDATE`) before computing `COALESCE(MAX(seq_no), 0) + 1`.

### 2.3 `opc.proposal_dispatch` (Server-Owned Proposal Dispatch & Bind-Before-READY State)
- `company_id uuid NOT NULL REFERENCES opc.company(id)`
- `id uuid PRIMARY KEY` (opaque `dispatchRef` exposed to User View)
- `thread_id uuid NOT NULL` — FK `(company_id, thread_id) REFERENCES opc.conversation_thread(company_id, id)`
- `source_message_id uuid NOT NULL` — FK `(company_id, source_message_id) REFERENCES opc.conversation_message(company_id, id)`
- `proposal_id text NOT NULL`
- `actor_principal_id uuid NOT NULL` — FK `(company_id, actor_principal_id) REFERENCES opc.principal(company_id, id)`
- `phase text NOT NULL CHECK (phase IN ('PREPARED', 'CREATED', 'BOUND', 'DISPATCHED', 'FAILED'))`
- `create_idempotency_key text NOT NULL`
- `ready_idempotency_key text NOT NULL`
- `normalized_payload_json jsonb NOT NULL` (server-side only; never serialized raw to User View)
- `public_proposal_json jsonb NOT NULL` (public allowlist projection for User View recovery)
- `frozen_attachment_ids uuid[] NOT NULL DEFAULT '{}'::uuid[]`
- `task_id uuid NULL` — FK `(company_id, task_id) REFERENCES opc.task(company_id, id)`
- `task_thread_id uuid NULL` — FK `(company_id, task_thread_id) REFERENCES opc.conversation_thread(company_id, id)`
- `last_public_error text NULL`
- `created_at timestamptz NOT NULL DEFAULT clock_timestamp()`
- `updated_at timestamptz NOT NULL DEFAULT clock_timestamp()`
- Constraints:
  - `UNIQUE (company_id, id)`
  - `UNIQUE (company_id, thread_id, proposal_id)`
  - Partial unique index: `CREATE UNIQUE INDEX IF NOT EXISTS idx_proposal_dispatch_company_task ON opc.proposal_dispatch (company_id, task_id) WHERE task_id IS NOT NULL;` (monotonic 1:1 proposal ↔ task binding; rejects competing proposals with `409 CONFLICT_CAS`).

### 2.4 `opc.media_attachment` & `opc.media_storage_reservation`
- `opc.media_attachment`:
  - `company_id uuid NOT NULL REFERENCES opc.company(id)`
  - `id uuid PRIMARY KEY`
  - `uploaded_by_principal_id uuid NOT NULL` — FK `(company_id, uploaded_by_principal_id) REFERENCES opc.principal(company_id, id)`
  - `thread_id uuid NULL` — FK `(company_id, thread_id) REFERENCES opc.conversation_thread(company_id, id)`
  - `message_id uuid NULL` — FK `(company_id, message_id) REFERENCES opc.conversation_message(company_id, id)`
  - `task_id uuid NULL` — FK `(company_id, task_id) REFERENCES opc.task(company_id, id)`
  - `step_id uuid NULL` — FK `(company_id, step_id) REFERENCES opc.step(company_id, id)`
  - `run_id uuid NULL` — FK `(company_id, run_id) REFERENCES opc.run(company_id, id)`
  - `artifact_id uuid NULL` — FK `(company_id, artifact_id) REFERENCES opc.artifact_version(company_id, id)`
  - `tool_call_id text NULL`
  - `direction text NOT NULL CHECK (direction IN ('input', 'output'))`
  - `original_filename text NOT NULL`
  - `safe_filename text NOT NULL CHECK (safe_filename ~ '^[A-Za-z0-9][A-Za-z0-9._-]{0,119}$')`
  - `media_kind text NOT NULL CHECK (media_kind IN ('image', 'video', 'audio', 'document', 'other'))`
  - `mime_type text NOT NULL`
  - `byte_length bigint NOT NULL CHECK (byte_length >= 0)`
  - `content_hash text NOT NULL CHECK (content_hash ~ '^[0-9a-f]{64}$')`
  - `storage_ref text NOT NULL`
  - `meta_json jsonb NOT NULL DEFAULT '{}'::jsonb`
  - `created_at timestamptz NOT NULL DEFAULT clock_timestamp()`
  - Constraints & indexes:
    - `UNIQUE (company_id, id)`
    - Partial unique index for idempotent tool-call output staging: `CREATE UNIQUE INDEX IF NOT EXISTS idx_media_attachment_output_idemp ON opc.media_attachment (company_id, step_id, run_id, tool_call_id, safe_filename) WHERE direction = 'output' AND run_id IS NOT NULL AND tool_call_id IS NOT NULL;`
    - Indexes on `(company_id, thread_id, created_at ASC)`, `(company_id, task_id, direction, created_at ASC)`, `(company_id, step_id, run_id, direction, created_at ASC)`, `(company_id, message_id)`.
- `opc.media_storage_reservation`:
  - Lightweight atomic tenant storage quota ledger: `(company_id uuid, id uuid PRIMARY KEY, reserved_bytes bigint CHECK (reserved_bytes > 0), status text CHECK (status IN ('ACTIVE','COMMITTED','RELEASED')), expires_at timestamptz NOT NULL, created_at timestamptz NOT NULL DEFAULT clock_timestamp())`.
  - Before streaming an upload or staging sandbox outputs, reserve capacity atomically under `SELECT id FROM opc.company WHERE id = $1 FOR UPDATE` verifying `SUM(media_attachment.byte_length) + SUM(active non-expired reservations) + requested_bytes <= OPC_MAX_COMPANY_MEDIA_BYTES` (default 2 GiB). Commit reservation on DB row insert; release in `finally` on failure/abort (never deleting shared content-addressed blobs still referenced by `opc.media_attachment` or `opc.artifact_version`).

### 2.5 Existing Migration Upgrade Test Compatibility
- Update `tests/integration/batch2-hardening.test.ts` (`pre0008Files` filter from `!f.startsWith('0008_')` to `f < '0008_'`, and verify `'0008_tier1_tier2_hardening.sql'` is applied first when upgrading from `0000`–`0007`) so adding `0009_*` preserves the 0008 upgrade regression test.

---

## 3. Gateway Layer (`@opc/gateway`)

### 3.1 Multimodal `ModelMessage` & Catalog Vision Flag (`packages/gateway/src/ports/model-port.ts`, `packages/gateway/src/model/model-catalog.ts`, `packages/gateway/src/model/http-model-gateway.ts`)
- Add backwards-compatible optional `contentParts?: readonly ModelContentPart[]` on `ModelMessage` while keeping `content: string` required:
  ```ts
  export type ModelContentPart =
    | { readonly type: 'text'; readonly text: string }
    | {
        readonly type: 'image_url';
        readonly imageUrl: {
          readonly url: string;
          readonly detail?: 'auto' | 'low' | 'high';
        };
      };
  ```
- Add optional `supportsVision?: boolean` and `maxImageInputTokensEstimate?: number` (default `1_500` for `detail: 'low' | 'auto'`) on `ModelCatalogEntry` and `ModelCapabilities`.
  - Set `supportsVision: true` ONLY for confirmed vision-capable deployments (Magpie `codex/*` models confirmed to advertise `["text","image"]` modalities, or discovered models advertising `image` in `input_modalities` / `architecture.modality`). Default `supportsVision: false` for unknown models.
- In `HttpModelGateway.invokeStream`: when `message.role === 'user'` and `message.contentParts && message.contentParts.length > 0`, serialize OpenAI Chat Completions `content: [...]` array (`type: 'text'` and `type: 'image_url'` with `image_url: { url, detail }`). Preserve existing `role === 'tool'` serialization untouched.

### 3.2 Streaming & Verified-Path APIs on `LocalArtifactStore` (`packages/gateway/src/artifacts/local-artifact-store.ts`)
- `writeStream(input: { companyId: string; logicalId: string; stream: AsyncIterable<Uint8Array>; maxBytes: number; signal?: AbortSignal }): Promise<StoredArtifactReceipt>`:
  - Streams incoming chunks to `.staging/<uuid>.tmp`, updating SHA-256 hash and enforcing `maxBytes` incrementally (aborts immediately, rejects with `VALIDATION_ERROR`, and deletes temp file on overflow or abort), then atomically renames into `blobs/<sha256[0..2]>/<sha256>` (matching `writeContent` deduplication and tamper-detection invariants).
- `resolveVerifiedPath(storageRef: string, expectedContentHash: string): Promise<{ readonly path: string; readonly byteLength: number }>`:
  - Validates relative path containment, rejects symlinks/junctions, streams SHA-256 verification over the blob file without buffering large video blobs into memory, and returns the verified real path and byte length for HTTP `Range` streaming, sandbox input staging, and DR sidecar verification.

### 3.3 Hardened Binary Media I/O on `DockerSandboxRunner` (`packages/gateway/src/ports/sandbox-port.ts`, `packages/gateway/src/sandbox/docker-sandbox.ts`)
- **Positive Container-Death Confirmation (F-007)**:
  - Refactor `forceRemoveContainer` to return `Promise<boolean>`: returns `true` ONLY when `docker ps -a -q --filter label=opc.run_id=<runId>` succeeds with empty stdout (preserving the post-`rm -f` grace re-check against late container creation on abort). Any Docker CLI inspection error or retry exhaustion returns `false`.
  - If `confirmedDead === false`: suppress ALL `/output` reads and `onBinaryOutput` callbacks, retain best-effort cleanup retry in `finally`, and throw `OpcError('UNKNOWN_EXTERNAL_EFFECT', ...)` so uncertain termination NEVER publishes output files!
- **Optional Backwards-Compatible Media Fields on `SandboxRunRequest`**:
  - `inputHostFiles?: Readonly<Record<string, string>>`: maps safe relative container path (`/input/<relPath>`) to a verified host regular file; copied via `copyFile` into ephemeral `stagingRoot/input/<relPath>` after verifying source is a regular non-symlink file and aggregate staged input bytes ≤ `maxStagedInputBytes` (default 200 MiB, max 8 files). NEVER bind-mounts arbitrary host directories.
  - `binaryOutputFilePaths?: readonly string[]`: safe relative output paths under `/output/` handled via `onBinaryOutput` callback ONLY after `confirmedDead === true` and path containment/symlink/size checks pass (per-file cap `maxBinaryOutputBytes`, default 64 MiB, max 8 files).
  - `onBinaryOutput?: (relPath: string, verifiedHostPath: string, byteLength: number) => Promise<void>`: streams large `/output/<relPath>` video files directly into `LocalArtifactStore.writeStream` BEFORE `finally` removes `stagingRoot`.
  - `tmpfsSizeMb?: number`: integer in `[16, 512]` (default `64`) controlling `--tmpfs /tmp:rw,noexec,nosuid,size=<N>m`.
  - `maxTotalOutputBytes?: number` (default 256 MiB) & `maxTotalOutputFiles?: number` (default 32): enforced **during execution** via a live output-directory watchdog (recursively scanning `realOutputDir` every 500ms while Docker runs and immediately terminating the container with `VALIDATION_ERROR` if live bytes or file count exceed the ceiling!).
- Add `docker/media-sandbox.Dockerfile`:
  ```dockerfile
  FROM python:3.11-alpine
  RUN apk add --no-cache ffmpeg
  WORKDIR /work
  ```
  Default tag: `opc-media-sandbox:local` (overridable via `OPC_MEDIA_SANDBOX_IMAGE`).

---

## 4. Server Layer (`apps/server`)

### 4.1 Unified Object Authorization Policy (`apps/server/src/founder-threads-routes.ts`)
One shared helper `authorizeThreadOrMediaAccess(...)` used uniformly across thread listing/reading, attachment upload, direct Bearer `GET /api/media/:id/content`, `POST /api/media/:id/stream-ticket`, AND every `?ticket=...` redemption on `GET /api/media/:id/content`:
- Executes via `bus.execute({ command: 'QueryAuthorizedView', companyId, actorPrincipalId, ... })` so current company status, active principal status, and active grants (`task.read` / view grants) are enforced on EVERY request!
- Founder Desk endpoints additionally require `auth.kind === 'human'`.
- **Object-level ownership & visibility rules**:
  - `inbox` threads: strictly restricted to `thread.created_by_principal_id === actorPrincipalId`.
  - Unattached `input` media (`task_id IS NULL`): strictly restricted to `attachment.uploaded_by_principal_id === actorPrincipalId`.
  - `task`-bound `input` media: authorized for company principals holding view access to `(company_id, task_id)`.
  - `output` media (`direction = 'output'`): authorized ONLY when bound to a committed `opc.step_result` matching `(company_id, step_id, run_id)` (allowing `PENDING` review results for authorized reviewers/founders and `PASS` results for company task viewers; rejecting orphaned/abandoned/failed runs!).
- **Short-lived HMAC Stream Tickets (F-001)**:
  - Payload: `${companyId}:${principalId}:${attachmentId}:${expUnixMs}` signed via HMAC-SHA256 (`OPC_MEDIA_TICKET_SECRET` ≥ 32 chars if set, else per-server-instance CSPRNG 32-byte key). TTL: 5 minutes.
  - On every `GET /api/media/:id/content?ticket=...`: verify signature (timing-safe) and expiry, then run the exact same `authorizeThreadOrMediaAccess` check for `(companyId, principalId, attachmentId)`! Revoked/deactivated principals lose playback immediately on the very next request.
  - All media responses set `Cache-Control: no-store`, `X-Content-Type-Options: nosniff`, `Content-Security-Policy: default-src 'none'; sandbox`, and force `Content-Disposition: attachment` unless `?download=1` is absent AND `mime_type` is in the strict safe preview allowlist (`image/png`, `image/jpeg`, `image/webp`, `image/gif`, `video/mp4`, `video/webm`, `video/quicktime`, `audio/mpeg`, `audio/wav`, `audio/ogg`, `audio/mp4`, `application/pdf`).

### 4.2 Streaming Upload, Thread CRUD & Bind-Before-READY Saga (`apps/server/src/founder-threads-routes.ts` & `apps/server/src/routes.ts`)
1. **`POST /api/founder-desk/attachments`** (encapsulated Fastify child scope registering `application/octet-stream` raw stream parser; concurrency semaphore max 4 uploads):
   - Human-only + `QueryAuthorizedView` check + thread/task ownership check.
   - Atomically reserves tenant capacity in `opc.media_storage_reservation` (checking `Content-Length` if provided, capped at 100 MiB, against `OPC_MAX_COMPANY_MEDIA_BYTES`, default 2 GiB).
   - Streams directly into `LocalArtifactStore.writeStream` (hard cap 100 MiB, rejects 0-byte uploads), inspecting first chunk magic bytes + extension to normalize `mime_type` / `media_kind` (forcing HTML/SVG/XHTML/JS to `media_kind = 'other'`, `mime_type = 'application/octet-stream'`).
   - Commits `opc.media_attachment` + reservation (`COMMITTED`), or releases reservation cleanly in `finally` on error.
   - Returns public allowlist DTO (`attachmentId`, `filename`, `mediaKind`, `mimeType`, `byteLength`, `threadId`, `taskId`, `createdAtIso`).
2. **`GET /api/founder-desk/threads`**:
   - Human-only, paginated & searchable (`?q=&limit=50&offset=0`, max limit 200), querying `opc.task` directly (independent of the overview cap!) LEFT JOINed with `opc.conversation_thread` so BOTH existing task threads AND legacy/off-overview tasks (including `COMPLETED` tasks without threads yet) are discoverable and openable directly from the switcher (F-012)!
   - Also ensures/returns the principal's active `inbox` thread (`archived = false`).
3. **`POST /api/founder-desk/threads`**:
   - `{ kind: 'inbox', archivePrevious?: boolean }` → creates a fresh inbox thread (optionally archiving previous inbox threads of that principal).
   - `{ kind: 'task', taskId }` → verifies task in `auth.companyId`, idempotently returns or creates the unique `(company_id, task_id)` dedicated thread (`title = task.title`).
4. **`GET /api/founder-desk/threads/:id/messages`**:
   - Returns `{ thread, messages, attachments }` serialized strictly through public allowlist projections (`PublicProposalView`, opaque `dispatchRef` + public phase/taskId/taskStatus/publicError — zero `executionTier`, `stepKey`, raw errors, or storage refs).
5. **Server-Enforced Bind-Before-READY Proposal Dispatch Saga (F-002, F-003, F-011)**:
   - **`POST /api/founder-desk/threads/:id/proposals/prepare-dispatch`**:
     - Authorizes `sourceMessageId` belonging to `(company_id, thread_id)` with `mode = 'proposal'` and matching `proposalId`.
     - Normalizes the Founder's edited proposal on the server (`normalizeTaskProposal`), freezes explicit `attachmentIds` verified against `(company_id, thread_id)`, and inserts/replays a durable `opc.proposal_dispatch` row (`phase = 'PREPARED'`, deterministic `create_idempotency_key`, `ready_idempotency_key`, `normalized_payload_json`, `public_proposal_json`, `frozen_attachment_ids`), updating `sourceMessage.meta_json.dispatchRef = dispatch.id`.
     - Rejects conflicting re-prepares for an already-bound proposal (`409 CONFLICT_CAS`).
   - **Step 1 (`POST /api/tasks`)**: Console dispatches `CreateTask` using the server-issued `createIdempotencyKey` and `metadata: { founderProposalDispatchId: dispatchRef }` (task starts in `DRAFT`).
   - **Step 2 (`POST /api/founder-desk/threads/:id/bind-task`)** — executes **WHILE TASK IS STILL `DRAFT`**:
     - Verifies `dispatchRef` belongs to `(company_id, thread_id, actor_principal_id)`.
     - Cross-checks the target `DRAFT` task against the committed `CreateTask` `opc.command_receipt` (`idempotency_key = dispatch.create_idempotency_key`, `status = 'SUCCEEDED'`, `result_json->>'taskId' = taskId`) and confirms `task.created_by_principal_id === auth.principalId`!
     - Atomically: creates/fetches the new Task's dedicated `conversation_thread`, idempotently seeds recent clarifying turns from the source thread, copies/links every `frozen_attachment_ids` row onto `(task_id = taskId, thread_id = taskThreadId)` sharing the immutable verified `storage_ref`, and transitions `opc.proposal_dispatch` to `phase = 'BOUND', task_id = taskId, task_thread_id = taskThreadId` (idempotent on replay; rejects competing `proposalId` or mismatched attachments with `409 CONFLICT_CAS`).
   - **Step 3 (`POST /api/tasks/:id/transition` → `READY`)**:
     - Server-side guard in `apps/server/src/routes.ts`: when transitioning a task with `metadata_json->>'founderProposalDispatchId'` from `DRAFT` to `READY`, verify the referenced `opc.proposal_dispatch` row in `auth.companyId` is `phase IN ('BOUND', 'DISPATCHED')` AND `task_id = targetTaskId`; otherwise reject with `409 INVALID_STATE_TRANSITION` (`Proposal attachments and thread must be bound before transitioning to READY`)! Ordinary non-proposal tasks transition unchanged.
     - Upon successful `READY` transition, update `opc.proposal_dispatch.phase = 'DISPATCHED'`.

### 4.3 Threaded Multimodal Chat & Deliverables (`apps/server/src/founder-desk-routes.ts`)
- **`POST /api/founder-desk/chat`**:
  - Backwards-compatible with stateless `{ requestId, messages, ... }` calls AND supports threaded `{ requestId, threadId, messages, attachmentIds?, preferredIntensity?, focusTaskId?, focusStepId? }`.
  - **Durable Pre-Handoff Claim & Recovery (F-004)**:
    - Compute canonical `requestDigest = sha256(canonicalizeJson({ content, attachmentIds, focusTaskId, focusStepId, preferredIntensity }))`.
    - Before ANY network call, in a short locked transaction on `opc.conversation_thread`, check/insert the `user` turn `(company_id, thread_id, request_id, role='user', turn_state='CLAIMED', request_digest)`:
      - If `assistant` turn already exists for `(company_id, thread_id, request_id)` → replay persisted response immediately (zero provider call, zero billing).
      - If `user` turn exists with a different `request_digest` → `409 IDEMPOTENCY_CONFLICT`.
      - If `user` turn is currently in-flight in-process → `409 RESOURCE_BUSY`.
      - If `user` turn has `turn_state = 'HANDED_OFF'` or `'INTERRUPTED'` (crashed after outbound provider handoff) → do NOT blindly double-bill; return a stable interrupted recovery response (`degraded: true`, safe public message advising retry with a new request) after verifying/reconciling any open ticket!
      - If `user` turn is `CLAIMED` (crashed before handoff) → safely resume from that exact claimed `seq_no` history slice!
    - Right before provider stream handoff, mark `turn_state = 'HANDED_OFF'`; on clean completion persist `assistant` turn (public allowlist `meta_json`) + mark `user` turn `COMPLETED`; on unrecoverable mid-stream error mark `user` turn `INTERRUPTED`.
  - **Vision Admission & Metered Fallback (F-005)**:
    - Select a vision-capable model (`supportsVision === true`) when valid image attachments (`image/png|jpeg|webp|gif`, max 4, ≤ 4 MiB each) are attached; if none is configured, send text-only with image metadata description.
    - Include `imageCount * (selectedModel.maxImageInputTokensEstimate ?? 1_500)` in `estimateChatReserveMicroUsd` AND `requestedTokens` for quota admission.
    - Use `detail: 'low'` (bounded predictable token cost) for chat vision parts.
    - Distinct metered attempt indexes: `attemptIndex = 0` (primary multimodal/text), `attemptIndex = 1` (deterministic pre-effect 4xx provider-confirmed image-rejection fallback to text-only, zero chunks emitted), `attemptIndex = 2` (bounded structured JSON repair). Every attempt runs through the full reservation → quota → handoff → settle/risk/reconcile contract.
  - **Post-Completion Thread Context**:
    - When `thread.kind === 'task'`, automatically sets `focusTaskId = thread.task_id` and injects grounded task status, verified deliverable excerpts, produced output media list, and explicit `COMPLETED`-task follow-up prompt rules (allowing both `status_answer` Q&A and new follow-up `proposal` cards).
- **`GET /api/tasks/:id/deliverables`**:
  - Adds `inputAttachments` (`direction = 'input'` for `(company_id, task_id)`) and per-step `mediaDeliverables` (`direction = 'output'` strictly joined to the step's latest `step_result` on `(company_id, step_id, run_id)` and verified `artifact_version`!).
  - Public allowlist for `audience=user`: `{ attachmentId, filename, mediaKind, mimeType, byteLength, summary, createdAtIso }` (zero `storageRef`, `contentHash`, `artifactId`, `safeFilename`, or internal error details).

### 4.4 Background Worker Media Sandbox Tool (`apps/server/src/background-runtime.ts`, `apps/server/src/app.ts`, `apps/server/src/index.ts`)
- Wire optional `sandboxRunner?: SandboxRunnerPort` and `mediaSandboxImage?: string` (default `OPC_MEDIA_SANDBOX_IMAGE || 'opc-media-sandbox:local'`) into `OpcServerBackgroundRuntime`.
- Bounded concurrency semaphore: max 2 concurrent media sandbox runs per server instance.
- For each non-`T0` step execution:
  - Query authorized task inputs (`direction = 'input'` for `(company_id, task_id)`) AND upstream passing step outputs (`direction = 'output'` strictly from `opc.step_dependency` upstream steps where `dep.status = 'SUCCEEDED'` AND joined to the upstream step's latest `verdict = 'PASS'` `step_result` on `(company_id, step_id, run_id)` — F-008!).
  - Inject `[TASK_MEDIA_ATTACHMENTS]` into `scratch` with `attachmentId`, `safeFilename`, `originalFilename`, `mediaKind`, `mimeType`, `byteLength`, `direction` (zero host paths).
  - Carry the live claimed tuple `{ runId, leaseId, fencingEpoch, leaseTtlMs }` into the per-step `media.process_files` tool wrapper (populated via `claimStep` hook before `AgentHarness` enters the model loop).
  - **Lease Renewal & Cancellation Across Staging, Execution & Publication (F-006)**:
    - Start a single non-overlapping recursive timer (`Math.max(3_000, Math.floor(leaseTtlMs / 3))`) calling `kernelPort.heartbeat(...)` with fresh monotonic idempotency keys (`media-hb:${callId}:${n}`).
    - Pass a child `AbortController.signal` into staging, `sandboxRunner.run`, and `onBinaryOutput` / `registerArtifact`.
    - If ANY heartbeat fails (`FENCING_EPOCH_STALE`, `COMPANY_STOPPED`, lease lost) or parent signal aborts → immediately `abort()` the controller, kill Docker container, stop output publication, and fail the tool call cleanly!
  - **Idempotent Staged Output Publication (F-008)**:
    - Inside `onBinaryOutput` (runs only after `confirmedDead === true` and while lease is still valid): reserve tenant storage quota, stream output file into `LocalArtifactStore.writeStream`, call `kernelPort.registerArtifact` (fenced by `runId`, `leaseId`, `fencingEpoch`, idempotency key `media-art:${stepId}:${runId}:${callId}:${safeRelPath}`), and upsert `opc.media_attachment` (`direction = 'output'`, `step_id`, `run_id`, `tool_call_id = callId`, `artifact_id`) using the partial unique index `idx_media_attachment_output_idemp`.
    - Outputs only become visible in User View deliverables/playback once `AgentHarness` submits the step result (`opc.step_result` with matching `(company_id, step_id, run_id)`).

### 4.5 M5 DR Backup & Restore Integration (`packages/operations/src/replay-and-recovery.ts`) (F-010)
- Keep full backwards compatibility with pre-0009 backup manifests (`mediaAttachments` field optional in manifest schema).
- In `createVerifiedBackupSnapshot`:
  - If `to_regclass('opc.media_attachment') IS NOT NULL`, query all `opc.media_attachment` rows for `company_id = $1`.
  - Verify EVERY media blob on disk via `artifactStore.resolveVerifiedPath(row.storage_ref, row.content_hash)` (fail-closed on missing or tampered blob!).
  - Share a single inline base64 budget (e.g., per-blob ≤ 2 MiB, aggregate inline ≤ 16 MiB) across `artifactBlobs`; for larger media blobs, store them as verified portable sidecar files inside the backup store's content-addressed `blobs/` store and record `{ attachmentId, storageRef, contentHash, byteLength, sidecar: true }` in `manifest.mediaAttachments`.
- In `runDisasterRecoveryDrill` & backup verification:
  - Restore both inline `artifactBlobs` and large `mediaAttachments` sidecars via streaming `createReadStream` → `activeRestoreTarget.artifactStore.writeStream` + SHA-256 verification.
  - Verify EVERY restored `opc.media_attachment` row in the restored database resolves via `activeRestoreTarget.artifactStore.resolveVerifiedPath` before declaring DR success!

---

## 5. Console User View (`apps/console`)

- **`apps/console/src/api.ts`**:
  - Typed clients for threads (`listFounderThreadsApi` with `q/limit/offset`, `createOrOpenFounderThreadApi`, `fetchThreadMessagesApi`, `prepareProposalDispatchApi`, `bindTaskThreadApi`), media (`uploadFounderAttachmentApi` with streaming progress, `issueMediaStreamTicketApi`), and updated `sendFounderDeskChatApi` & `TaskDeliverablesUserDto`.
- **`apps/console/src/components/FounderWorkspace.tsx` + `apps/console/src/styles.css`**:
  - **Thread Switcher Bar** in left pane: `总台（新需求）` + active Task thread header + searchable/paginated Task thread switcher dropdown (discovers all company tasks including off-overview legacy `COMPLETED` tasks!) + `开启新总台对话`.
  - **Automatic Task ↔ Thread Sync**: Clicking any Task card opens its dedicated persistent thread (lazily creating via `POST /api/founder-desk/threads` if legacy).
  - **Bind-Before-READY Dispatch Client Flow**: Confirming a proposal calls `prepare-dispatch` → `CreateTask(DRAFT)` → `bind-task` → `TransitionTask(READY)`, automatically opening the newly created Task's dedicated thread with all attached media ready! Recoverable retry resumes seamlessly from server-persisted `dispatchRef` phase.
  - **Post-Completion Banner**: Clearly indicates `COMPLETED` tasks remain open for follow-up Q&A, new file uploads, and next-phase proposals.
  - **Multimodal Composer & Playable Deliverables**:
    - File picker + drag-and-drop + clipboard image paste with live upload progress and removable attachment chips.
    - Task card shows `任务素材` and each step shows `step.mediaDeliverables` with inline `<video controls preload="metadata">`, `<audio controls>`, `<img>` (fetched on-demand via short-lived `/api/media/:id/stream-ticket`, never putting Bearer tokens in URLs) and `下载成品` button.
  - Strictly pure business Chinese UI (zero AI/MCP/model/token/cost/hash/path leakage).

---

## 6. Verification Plan

1. **Unit Tests (`@opc/gateway`)**:
   - `http-model-gateway.test.ts`: multimodal `contentParts` serialization (`text` + `image_url`), vision capability metadata, backwards compatibility with plain string `content`.
   - `local-artifact-store.test.ts`: `writeStream` SHA-256 verification, `maxBytes` overflow cleanup, abort cleanup, `resolveVerifiedPath` containment & tamper rejection.
   - `docker-sandbox.test.ts`: positive container-death confirmation (`forceRemoveContainer` returns `false` on inspect error/exhaustion and suppresses `onBinaryOutput` with `UNKNOWN_EXTERNAL_EFFECT`), `inputHostFiles` containment & symlink rejection, live output byte/file ceiling watchdog, `tmpfsSizeMb` validation.
2. **Real Docker FFmpeg Media Sandbox Test**:
   - Build `opc-media-sandbox:local` from `docker/media-sandbox.Dockerfile`.
   - Generate a tiny real MP4 clip inside sandbox, trim it with `ffmpeg`, verify valid MP4 output bytes + `ffprobe` metadata + SHA-256 artifact registration.
3. **Integration Tests (`tests/integration/founder-threads-media.test.ts`, `founder-desk.test.ts`, `batch2-hardening.test.ts`)**:
   - Migration `0009` idempotency, `0008` upgrade compatibility, and dual-tenant isolation across threads, attachments, direct Bearer media, and stream tickets.
   - Revoked/deactivated principal rejected immediately on next stream ticket redemption; `Cache-Control: no-store`, `nosniff`, `sandbox` CSP, and HTML/SVG sanitization verified.
   - Bind-before-READY server enforcement (attempting `DRAFT -> READY` on proposal-managed draft before `bind-task` fails `409`; competing proposal bind fails `409`; first worker claim observes bound media inputs).
   - Chat durable pre-handoff claim/replay/conflict/interrupted-recovery + vision admission headroom & deterministic 4xx text fallback metering.
   - Worker lease heartbeat renewal & cancellation on lost lease/stop during `media.process_files`, output visibility gated by submitted `step_result`, and downstream reuse restricted to `PASS` dependency results.
   - Off-overview legacy `COMPLETED` task discovered via paginated `GET /api/founder-desk/threads?q=...`, opens dedicated thread, answers follow-up, and proposes next-phase task.
   - M5 DR backup + independent restore preserving both small inline and large sidecar `opc.media_attachment` blobs + pre-0009 compatibility.
   - Zero internal field / error leakage in User View history, chat replay, dispatch recovery, and deliverables.
4. **Typecheck, Build & Live Browser Verification**:
   - `pnpm typecheck`, `pnpm build:console`, full affected Vitest suites.
   - Apply `0009` migration to live `opc_dev`, restart `pnpm dev:server`, live-verify on `http://127.0.0.1:3001/` via `browser` subagent.
