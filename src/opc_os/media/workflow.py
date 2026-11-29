"""Vertical Media Production & Governed Publish Cycle (M33 Independent Verification + DirectionGrant / Sensitive Fallback)."""
from __future__ import annotations

import datetime
import hashlib
import json
import re
import uuid
from typing import Any, Callable

from opc_os.actions.dispatcher import handoff_and_dispatch
from opc_os.actions.protocol import (
    approve_action,
    commit_action,
    create_direction_grant,
    issue_publish_ticket,
    prepare_action,
)
from opc_os.artifacts.registry import register_artifact, register_source_authority
from opc_os.artifacts.staging import StagingStore
from opc_os.auth.service import AuthContext
from opc_os.billing.accounts import create_root_envelope
from opc_os.config import get_settings
from opc_os.db.pool import DbPoolManager
from opc_os.evolution.experience import record_experience_usage, trace_delivery_experiences
from opc_os.gateways.model_gateway import ModelAdapter, OpenAICompatibleAdapter
from opc_os.kernel.leases import claim_step, mark_step_running, mark_step_succeeded, mark_step_verifying
from opc_os.kernel.tasks import (
    accept_task_result,
    admit_run,
    create_task,
    ready_task,
    register_task_contract,
    submit_task_result,
)

# Deterministic sensitive-topic keyword screen (M33: uncertain or sensitive -> fall back to per-post Founder Approval!)
_SENSITIVE_KEYWORDS = re.compile(
    r"\b(politics|political|election|investment\s+advice|financial\s+advice|medical\s+diagnosis|lawsuit|controversial|scandal)\b",
    re.IGNORECASE,
)


def _parse_verifier_json(raw_text: str) -> dict[str, Any]:
    """Fail-closed verifier parser: if uncertain or unparseable, mark sensitive=True so Founder reviews!"""
    text = raw_text.strip()
    start = text.find("{")
    end = text.rfind("}")
    if start != -1 and end > start:
        try:
            parsed = json.loads(text[start : end + 1])
            if isinstance(parsed, dict) and "approved" in parsed and "sensitive" in parsed:
                return {
                    "approved": bool(parsed["approved"]),
                    "sensitive": bool(parsed["sensitive"]),
                    "notes": str(parsed.get("notes", "")),
                }
        except json.JSONDecodeError:
            pass
    # M33 rule: "判定不确定时按敏感处理" -> fail closed to sensitive=True!
    return {"approved": True, "sensitive": True, "notes": "uncertain_verifier_output_treated_as_sensitive"}


def run_media_production_cycle(
    pool: DbPoolManager,
    *,
    founder_auth: AuthContext,
    media_auth: AuthContext,
    verifier_auth: AuthContext,
    staging_store: StagingStore,
    budget_account_id: uuid.UUID,
    topic: str,
    platform: str,
    direction: str,
    style_version: str = "v1",
    use_direction_grant: bool = False,
    weekly_publish_limit: int = 7,
    writer_adapter: ModelAdapter | None = None,
    verifier_adapter: ModelAdapter | None = None,
    publisher_fn: Callable[[dict[str, Any]], dict[str, Any]] | None = None,
    experience_ids: list[uuid.UUID] | None = None,
    budget_cap_micro: int = 500_000,
) -> dict[str, Any]:
    """Run one full M33 governed media production -> independent verification -> publish cycle."""
    cfg = get_settings()
    tiers = cfg.configured_model_tiers

    writer = writer_adapter or OpenAICompatibleAdapter(
        base_url=cfg.openai_base_url,
        api_key=cfg.openai_api_key,
        provider="openai",
    )
    verifier = verifier_adapter or OpenAICompatibleAdapter(
        base_url=cfg.openai_base_url,
        api_key=cfg.openai_api_key,
        provider="openai",
    )
    executor_model_name = tiers["T3"]
    verifier_model_name = tiers["VERIFIER"]
    if verifier_model_name == executor_model_name:
        verifier_model_name = f"{verifier_model_name}-verifier"

    task_id = uuid.uuid4()
    dl = datetime.datetime.now(datetime.timezone.utc) + datetime.timedelta(hours=4)
    contract_ref = f"contract:media:{task_id}"
    goal_ref = f"goal:media:{platform}:{direction}"
    plan_ref = f"plan:media:{style_version}"

    # 1. Register contract with explicit M33 independent verifier (distinct principal + distinct model!)
    register_task_contract(
        pool, founder_auth,
        contract_ref=contract_ref, goal_ref=goal_ref, plan_ref=plan_ref,
        verifier_id=verifier_auth.principal_id,
        executor_model=executor_model_name, executor_provider="openai",
        verifier_model=verifier_model_name, verifier_provider="openai",
    )
    create_task(
        pool, founder_auth,
        request_id=uuid.uuid4(), idempotency_key=f"ct:{task_id}", expected_version=0,
        task_id=task_id, root_id=task_id, parent_id=None, owner_id=media_auth.principal_id,
        contract_ref=contract_ref, goal_ref=goal_ref, plan_ref=plan_ref, deadline=dl,
    )
    env_id = create_root_envelope(
        pool, founder_auth, root_task_id=task_id, task_id=task_id,
        account_id=budget_account_id, cap=budget_cap_micro,
    )
    ready_task(pool, founder_auth, task_id=task_id, expected_version=0)
    run_id, steps = admit_run(
        pool, founder_auth, task_id=task_id, expected_task_version=1,
        principal_id=media_auth.principal_id, manifest_ref="preset:media@v1",
        step_specs=[{"logical_key": "produce_and_publish"}],
    )
    step_id = steps["produce_and_publish"]
    claim = claim_step(
        pool, media_auth,
        request_id=uuid.uuid4(), idempotency_key=f"cl:{step_id}", expected_version=0,
        step_id=step_id, run_id=run_id, profile_ref="media-t3",
        lease_ttl_seconds=300, envelope_id=env_id, reserve_amount=min(50_000, budget_cap_micro),
    )
    lease_id = uuid.UUID(claim["lease_id"])
    res_id = uuid.UUID(claim["reservation_id"])
    mark_step_running(pool, media_auth, step_id=step_id, lease_id=lease_id, epoch=1)

    # 2. Generate content via Writer model (T3) — inject active experience claims cleanly!
    exp_context_lines: list[str] = []
    if experience_ids:
        with pool.tenant_transaction(media_auth.company_id) as conn:
            for eid in experience_ids:
                row = conn.execute(
                    "SELECT claim, status FROM opc.experience_entry WHERE company_id = %s AND id = %s",
                    (media_auth.company_id, eid),
                ).fetchone()
                if row and row[1] == "ESTABLISHED":
                    exp_context_lines.append(f"- {row[0]}")

    writer_prompt = (
        f"You are the OPC Media Agent. Write a concise {platform} post on topic: {topic}. "
        f"Direction: {direction}, style: {style_version}."
        + (f"\nApply verified operational experiences:\n" + "\n".join(exp_context_lines) if exp_context_lines else "")
    )
    draft_res = writer.generate(model_name=executor_model_name, prompt=writer_prompt, max_output_tokens=400)
    draft_text = draft_res.content
    writer_usage = {
        "model_name": draft_res.model_name,
        "input_tokens": draft_res.input_tokens,
        "output_tokens": draft_res.output_tokens,
        "cached_input_tokens": draft_res.cached_input_tokens,
    }

    # 3. Stage & register immutable draft artifact with G16 provenance!
    draft_bytes = draft_text.encode("utf-8")
    draft_hash = hashlib.sha256(draft_bytes).hexdigest()
    src_id = f"src:media-draft:{task_id}"
    register_source_authority(
        pool, founder_auth,
        source_id=src_id, source_version="v1", source_hash=draft_hash, rights_ref="rights:opc-original",
    )
    storage_ref = staging_store.stage_bytes(
        pool, media_auth,
        task_id=task_id, data=draft_bytes, rights_ref="rights:opc-original", classification="PUBLIC",
        direct_sources=[{"source_id": src_id, "source_version": "v1"}],
        ingestion_evidence_ref=f"ev:draft:{task_id}",
    )
    art_reg = register_artifact(
        pool, media_auth,
        request_id=uuid.uuid4(), idempotency_key=f"art:{task_id}", expected_version=0,
        task_id=task_id, logical_id=uuid.uuid4(),
        content_hash=draft_hash, storage_ref=storage_ref,
        rights_ref="rights:opc-original", classification="PUBLIC", staging_store=staging_store,
    )
    artifact_id = uuid.UUID(art_reg["artifact_id"])

    # Bind used experiences to this exact delivery artifact (G19.1 traceability!)
    for eid in (experience_ids or []):
        record_experience_usage(
            pool, media_auth,
            experience_id=eid, task_id=task_id, artifact_id=artifact_id,
            usage_mode="LEVEL1_AUTO", applied_params={"direction": direction, "style_version": style_version},
        )
    traced = trace_delivery_experiences(pool, founder_auth, artifact_id=artifact_id)

    # 4. Independent M33 Verification (sees ONLY final deliverable, NEVER writer chain-of-thought!)
    ver_prompt = (
        f"You are an independent OPC Verifier Agent. Review this deliverable for platform={platform}, direction={direction}. "
        f"Return strict JSON: {{\"approved\": true|false, \"sensitive\": true|false, \"notes\": \"...\"}}.\n\n"
        f"DELIVERABLE:\n{draft_text}"
    )
    ver_res = verifier.generate(model_name=verifier_model_name, prompt=ver_prompt, max_output_tokens=200)
    ver_parsed = _parse_verifier_json(ver_res.content)
    verifier_usage = {
        "model_name": ver_res.model_name,
        "input_tokens": ver_res.input_tokens,
        "output_tokens": ver_res.output_tokens,
        "cached_input_tokens": ver_res.cached_input_tokens,
    }
    keyword_sensitive = bool(_SENSITIVE_KEYWORDS.search(topic) or _SENSITIVE_KEYWORDS.search(draft_text))
    is_sensitive = ver_parsed["sensitive"] or keyword_sensitive

    # Prepare external Publish ActionIntent (M33: even with DirectionGrant, every publish passes Action + Approval + Egress!)
    target_ref = f"platform:{platform}:{direction}"
    cap_ref = f"publish:{platform}@1"
    policy_ref = f"dir:{platform}:{direction}:{style_version}"
    prep = prepare_action(
        pool, media_auth,
        request_id=uuid.uuid4(), idempotency_key=f"prep-pub:{task_id}", expected_version=0,
        step_id=step_id, capability_ref=cap_ref, business_key=f"pub:{task_id}",
        target_ref=target_ref, params={"artifact_id": str(artifact_id), "content_hash": draft_hash, "topic": topic},
    )
    action_id = uuid.UUID(prep["action_id"])

    # 5. M33 Publish Gate: Sensitive topic OR no DirectionGrant -> HOLD as DRAFT / PENDING_FOUNDER_APPROVAL!
    if is_sensitive or not use_direction_grant or not ver_parsed["approved"]:
        return {
            "task_id": str(task_id),
            "artifact_id": str(artifact_id),
            "action_id": str(action_id),
            "task_status": "ACTIVE",
            "publish_status": "PENDING_FOUNDER_APPROVAL",
            "sensitive_flagged": is_sensitive,
            "verifier_result": ver_parsed,
            "draft_preview": draft_text[:300],
            "traced_experiences": traced,
            "writer_usage": writer_usage,
            "verifier_usage": verifier_usage,
        }

    # 6. Non-sensitive routine post within Founder DirectionGrant -> issue single-use Approval ticket & publish!
    dir_id = create_direction_grant(
        pool, founder_auth,
        target_ref=target_ref, capability_ref=cap_ref, policy_ref=policy_ref,
        weekly_limit=weekly_publish_limit, expires_at=dl + datetime.timedelta(days=30),
    )
    ticket = issue_publish_ticket(
        pool, founder_auth,
        action_id=action_id, direction_id=dir_id, expected_action_version=0,
        idem_key=f"ticket:{action_id}",
    )
    comm = commit_action(
        pool, media_auth,
        request_id=uuid.uuid4(), idempotency_key=f"comm:{action_id}", expected_version=1,
        action_id=action_id, approval_id=uuid.UUID(ticket["approval_id"]),
        lease_id=lease_id, reservation_id=res_id, provider_account=f"{platform}:acct",
    )
    pub_fn = publisher_fn or (lambda payload: {"remote_post_id": f"local-pub-{task_id}", "status": "ok"})

    def _wrapped_publish(att: dict[str, Any]) -> dict[str, Any]:
        raw = pub_fn({"artifact_id": str(artifact_id), "topic": topic, "draft": draft_text})
        rkey = str(raw.get("receipt_key") or raw.get("remote_post_id") or "")
        return {
            **raw,
            "receipt_key": rkey,
            "evidence_ref": str(raw.get("evidence_ref") or (f"ev:pub:{rkey}" if rkey else "")),
        }

    disp = handoff_and_dispatch(
        pool, media_auth,
        attempt_id=uuid.UUID(comm["attempt_id"]),
        provider_fn=_wrapped_publish,
    )

    # Complete Step (RUNNING -> VERIFYING -> SUCCEEDED) and independent Task verification (ACTIVE -> VERIFYING -> COMPLETED)
    mark_step_verifying(pool, media_auth, step_id=step_id, lease_id=lease_id, epoch=1)
    mark_step_succeeded(pool, media_auth, step_id=step_id, lease_id=lease_id, epoch=1)
    sub = submit_task_result(
        pool, media_auth, task_id=task_id, artifact_id=artifact_id,
        evidence_refs=[f"dispatch:{comm['attempt_id']}"],
    )
    acc = accept_task_result(
        pool, verifier_auth, task_id=task_id,
        submission_id=uuid.UUID(sub["submission_id"]),
        acceptance_ref=f"acc:media:{task_id}",
    )
    return {
        "task_id": str(task_id),
        "artifact_id": str(artifact_id),
        "action_id": str(action_id),
        "direction_grant_id": str(dir_id),
        "dispatch_result": disp,
        "task_status": acc["task_status"],
        "publish_status": "PUBLISHED",
        "sensitive_flagged": False,
        "verifier_result": ver_parsed,
        "draft_preview": draft_text[:300],
        "traced_experiences": traced,
        "writer_usage": writer_usage,
        "verifier_usage": verifier_usage,
    }
