"""M1 G06 & G07: Last-dollar race, nested envelope overage preserving siblings, risk reserve, and official model pricing."""
from __future__ import annotations

import concurrent.futures
import datetime
import threading
import uuid

import pytest

from opc_os.auth.bootstrap import bootstrap_company
from opc_os.auth.service import authenticate_bearer
from opc_os.billing.accounts import (
    allocate_child_envelope,
    close_envelope,
    create_root_envelope,
    get_account_headroom,
    reserve_envelope,
)
from opc_os.billing.ledger import allocate_usage, finalize_reservation, settle_usage
from opc_os.billing.pricing import (
    calculate_usage_micro_cost,
    parse_per_token_usd_to_micro_per_million,
    register_model_price,
)
from opc_os.gateways.model_gateway import parse_openai_usage
from opc_os.db.pool import DbPoolManager
from opc_os.errors import OpcError
from opc_os.kernel.tasks import admit_run, create_task, ready_task, register_task_contract


def _create_task_and_steps(pool: DbPoolManager, auth, boot, step_keys: list[str]):
    task_id = uuid.uuid4()
    deadline = datetime.datetime.now(datetime.timezone.utc) + datetime.timedelta(hours=4)
    cref = f"contract:{task_id}"
    register_task_contract(
        pool, auth,
        contract_ref=cref, goal_ref=f"goal:{task_id}", plan_ref=f"plan:{task_id}",
        verifier_id=auth.principal_id,
    )
    create_task(
        pool, auth,
        request_id=uuid.uuid4(), idempotency_key=f"ct-{task_id}", expected_version=0,
        task_id=task_id, root_id=task_id, parent_id=None, owner_id=auth.principal_id,
        contract_ref=cref, goal_ref=f"goal:{task_id}", plan_ref=f"plan:{task_id}",
        deadline=deadline,
    )
    ready_task(pool, auth, task_id=task_id, expected_version=0)
    run_id, steps = admit_run(
        pool, auth,
        task_id=task_id, expected_task_version=1,
        principal_id=auth.principal_id, manifest_ref="m:v1",
        step_specs=[{"logical_key": k} for k in step_keys],
    )
    return task_id, run_id, steps


def test_g06_two_concurrent_spends_race_for_last_unit(fresh_db: dict[str, str]) -> None:
    pool = DbPoolManager(fresh_db["app_dsn"], min_size=2, max_size=8)
    try:
        boot = bootstrap_company(pool, company_name="LastDollarCo", initial_budget_limit=100)
        auth = authenticate_bearer(pool, boot.founder_token)
        task_id, _, steps = _create_task_and_steps(pool, auth, boot, ["s1", "s2"])
        env_id = create_root_envelope(
            pool, auth, root_task_id=task_id, task_id=task_id, account_id=boot.budget_account_id, cap=100,
        )

        barrier = threading.Barrier(2)

        def _try_res(sid, key: str):
            barrier.wait()
            return reserve_envelope(pool, auth, envelope_id=env_id, step_id=sid, reserve_key=key, amount=100)

        with concurrent.futures.ThreadPoolExecutor(max_workers=2) as ex:
            f1 = ex.submit(_try_res, steps["s1"], "r1")
            f2 = ex.submit(_try_res, steps["s2"], "r2")
            wins, errs = [], []
            for f in (f1, f2):
                try:
                    wins.append(f.result())
                except OpcError as exc:
                    errs.append(exc)

        assert len(wins) == 1
        assert len(errs) == 1
        assert errs[0].code == "BUDGET_EXCEEDED"
        with pool.tenant_transaction(boot.company_id) as conn:
            free, held = conn.execute("SELECT free, held FROM opc.envelope WHERE id = %s", (env_id,)).fetchone()
            assert free == 0
            assert held == 100
    finally:
        pool.close()


def test_g07_nested_envelope_overage_preserves_sibling_commitment_and_freezes_account(fresh_db: dict[str, str]) -> None:
    """Exact spec scenario: Account 100, Root 100 -> A=50, B=50; A reserves 50, B reserves 50; A billed 70."""
    pool = DbPoolManager(fresh_db["app_dsn"], min_size=1, max_size=4)
    try:
        boot = bootstrap_company(pool, company_name="OverageCo", initial_budget_limit=100, unit="micro-USD")
        auth = authenticate_bearer(pool, boot.founder_token)
        task_id, _, steps = _create_task_and_steps(pool, auth, boot, ["step_a", "step_b"])

        root_env = create_root_envelope(
            pool, auth, root_task_id=task_id, task_id=task_id, account_id=boot.budget_account_id, cap=100,
        )
        env_a = allocate_child_envelope(pool, auth, parent_envelope_id=root_env, task_id=task_id, amount=50)
        env_b = allocate_child_envelope(pool, auth, parent_envelope_id=root_env, task_id=task_id, amount=50)

        res_a = reserve_envelope(pool, auth, envelope_id=env_a, step_id=steps["step_a"], reserve_key="res-a", amount=50)
        res_b = reserve_envelope(pool, auth, envelope_id=env_b, step_id=steps["step_b"], reserve_key="res-b", amount=50)

        # Verified charge of 70 arrives for A
        settled = settle_usage(
            pool, auth,
            request_id=uuid.uuid4(),
            idempotency_key="bill-a-70",
            provider_account="openai:acct1",
            bill_line="inv-a-70",
            unit="micro-USD",
            amount=70,
            evidence_ref="ev:inv-a-70",
            reservation_id=res_a,
        )
        assert settled["status"] == "APPLIED"

        with pool.tenant_transaction(boot.company_id) as conn:
            a_actual, a_overage, a_held, a_free = conn.execute(
                "SELECT actual, overage, held, free FROM opc.envelope WHERE id = %s", (env_a,),
            ).fetchone()
            assert (a_actual, a_overage, a_held, a_free) == (70, 20, 0, 0)

            # Sibling B commitment MUST remain completely intact!
            b_held = conn.execute("SELECT held FROM opc.envelope WHERE id = %s", (env_b,)).fetchone()[0]
            assert b_held == 50
            res_b_held = conn.execute("SELECT held FROM opc.reservation WHERE id = %s", (res_b,)).fetchone()[0]
            assert res_b_held == 50

            # Root frozen, Account settled=70, committed=50, frozen=True, headroom=-20
            root_frozen = conn.execute("SELECT frozen FROM opc.envelope WHERE id = %s", (root_env,)).fetchone()[0]
            assert root_frozen is True

        hr = get_account_headroom(pool, auth, boot.budget_account_id)
        assert hr["account"]["settled"] == 70
        assert hr["account"]["committed"] == 50
        assert hr["account"]["frozen"] is True
        assert hr["headroom"] == -20
        assert hr["available_to_authorize"] == 0
    finally:
        pool.close()


def test_g07_risk_reserve_covers_verified_charge_without_overage(fresh_db: dict[str, str]) -> None:
    pool = DbPoolManager(fresh_db["app_dsn"], min_size=1, max_size=4)
    try:
        boot = bootstrap_company(pool, company_name="RiskCo", initial_budget_limit=100, unit="micro-USD")
        auth = authenticate_bearer(pool, boot.founder_token)
        task_id, _, steps = _create_task_and_steps(pool, auth, boot, ["s1"])
        root_env = create_root_envelope(
            pool, auth, root_task_id=task_id, task_id=task_id, account_id=boot.budget_account_id, cap=100,
        )
        res = reserve_envelope(
            pool, auth, envelope_id=root_env, step_id=steps["s1"], reserve_key="risk-10", amount=0, risk_amount=10,
        )
        settle_usage(
            pool, auth,
            request_id=uuid.uuid4(), idempotency_key="bill-risk-10",
            provider_account="openai:acct1", bill_line="inv-risk-10",
            unit="micro-USD", amount=10, evidence_ref="ev:risk-10", reservation_id=res,
        )
        with pool.tenant_transaction(boot.company_id) as conn:
            risk, actual, overage, frozen = conn.execute(
                "SELECT risk, actual, overage, frozen FROM opc.envelope WHERE id = %s", (root_env,),
            ).fetchone()
            assert (risk, actual, overage, frozen) == (0, 10, 0, False)
    finally:
        pool.close()


def test_official_model_pricing_catalog_versioning_and_exact_micro_units(fresh_db: dict[str, str]) -> None:
    pool = DbPoolManager(fresh_db["app_dsn"], min_size=1, max_size=4)
    try:
        boot = bootstrap_company(pool, company_name="PriceCo")
        auth = authenticate_bearer(pool, boot.founder_token)

        # Register v1 official pricing for gpt-5-mini ($0.25/1M in, $2.00/1M out, $0.025/1M cached)
        v1_id = register_model_price(
            pool, auth,
            provider="openai",
            model_name="gpt-5-mini",
            price_version=1,
            unit="micro-USD",
            input_per_million_micro=250_000,
            output_per_million_micro=2_000_000,
            cached_input_per_million_micro=25_000,
            reasoning_per_million_micro=2_000_000,
            source_ref="https://openai.com/api/pricing",
        )
        assert v1_id is not None

        # 1000 input + 500 output + 2000 cached = 250 + 1000 + 50 = 1300 micro-USD ($0.001300)
        calc = calculate_usage_micro_cost(
            pool, auth.company_id,
            provider="openai",
            model_name="gpt-5-mini",
            input_tokens=1000,
            output_tokens=500,
            cached_input_tokens=2000,
            reasoning_tokens=0,
        )
        assert calc["unit"] == "micro-USD"
        assert calc["price_version"] == 1
        assert calc["amount_micro"] == 1300

        # Price update adds v2 without overwriting historical v1!
        register_model_price(
            pool, auth,
            provider="openai",
            model_name="gpt-5-mini",
            price_version=2,
            unit="micro-USD",
            input_per_million_micro=200_000,
            output_per_million_micro=1_600_000,
            cached_input_per_million_micro=20_000,
        )
        calc_v2 = calculate_usage_micro_cost(
            pool, auth.company_id,
            provider="openai", model_name="gpt-5-mini",
            input_tokens=1000, output_tokens=500, cached_input_tokens=2000,
        )
        assert calc_v2["price_version"] == 2
        assert calc_v2["amount_micro"] == 200 + 800 + 40

        # Historical v1 query remains exact
        calc_v1 = calculate_usage_micro_cost(
            pool, auth.company_id,
            provider="openai", model_name="gpt-5-mini",
            input_tokens=1000, output_tokens=500, cached_input_tokens=2000,
            price_version=1,
        )
        assert calc_v1["amount_micro"] == 1300

        # Per-token USD parser & OpenAI cached-token non-double-counting (live codex/gpt-6.2-sol probe vector)
        assert parse_per_token_usd_to_micro_per_million("0.000002") == 2_000_000
        assert parse_per_token_usd_to_micro_per_million("0.00001") == 10_000_000
        assert parse_per_token_usd_to_micro_per_million("0.0000001") == 100_000

        uncached_in, out_toks, cached_in, reasoning = parse_openai_usage(
            {
                "prompt_tokens": 5428,
                "completion_tokens": 9,
                "prompt_tokens_details": {"cached_tokens": 5248, "cache_write_tokens": 0},
                "completion_tokens_details": {"reasoning_tokens": 0},
            }
        )
        assert (uncached_in, out_toks, cached_in, reasoning) == (180, 9, 5248, 0)
    finally:
        pool.close()
