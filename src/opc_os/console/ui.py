"""Built-in Zero-Build Founder Console Web UI (M27) served at GET /console."""
from __future__ import annotations

FOUNDER_CONSOLE_HTML = r"""<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>OPC OS — Founder Console (M27)</title>
  <style>
    :root {
      --bg: #0b1020; --panel: #131a2e; --border: #24304d; --text: #e6edf7;
      --muted: #8ea0c0; --accent: #4f8cff; --ok: #22c55e; --warn: #f59e0b; --danger: #ef4444;
    }
    * { box-sizing: border-box; font-family: system-ui, -apple-system, 'Segoe UI', sans-serif; }
    body { margin: 0; background: var(--bg); color: var(--text); }
    header { display: flex; justify-content: space-between; align-items: center; padding: 16px 24px;
             background: var(--panel); border-bottom: 1px solid var(--border); gap: 12px; flex-wrap: wrap; }
    h1 { margin: 0; font-size: 18px; letter-spacing: 0.3px; }
    .badge { padding: 3px 9px; border-radius: 999px; font-size: 12px; font-weight: 600; }
    .badge-ok { background: rgba(34,197,94,.16); color: var(--ok); }
    .badge-warn { background: rgba(245,158,11,.16); color: var(--warn); }
    .badge-danger { background: rgba(239,68,68,.18); color: var(--danger); }
    .badge-info { background: rgba(79,140,255,.18); color: var(--accent); }
    .auth-bar { display: flex; gap: 8px; align-items: center; }
    input, button { background: #0e1528; color: var(--text); border: 1px solid var(--border);
                    border-radius: 8px; padding: 7px 12px; font-size: 13px; }
    button { cursor: pointer; background: var(--accent); border-color: var(--accent); font-weight: 600; }
    button.secondary { background: transparent; border-color: var(--border); }
    button.danger { background: var(--danger); border-color: var(--danger); }
    button.ok { background: var(--ok); border-color: var(--ok); color: #052e16; }
    main { max-width: 1280px; margin: 20px auto; padding: 0 20px 40px; }
    .kpi-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(210px, 1fr)); gap: 14px; margin-bottom: 20px; }
    .card { background: var(--panel); border: 1px solid var(--border); border-radius: 12px; padding: 16px; }
    .kpi-label { color: var(--muted); font-size: 12px; margin-bottom: 6px; }
    .kpi-val { font-size: 24px; font-weight: 700; }
    .tabs { display: flex; gap: 8px; margin-bottom: 16px; flex-wrap: wrap; }
    .tab-btn.active { background: var(--accent); border-color: var(--accent); }
    .grid-2 { display: grid; grid-template-columns: repeat(auto-fit, minmax(380px, 1fr)); gap: 16px; }
    .item { border: 1px solid var(--border); border-radius: 10px; padding: 12px; margin-bottom: 10px; background: #0f1629; }
    .item-head { display: flex; justify-content: space-between; gap: 8px; align-items: center; margin-bottom: 6px; }
    .muted { color: var(--muted); font-size: 12px; }
    pre { background: #090e1c; padding: 10px; border-radius: 8px; overflow-x: auto; font-size: 12px; color: #cbd5e1; }
    .hidden { display: none; }
  </style>
</head>
<body>
  <header>
    <div style="display:flex;align-items:center;gap:12px;">
      <h1>OPC OS · Founder Console</h1>
      <span id="guardBadge" class="badge badge-ok">ACTIVE</span>
    </div>
    <div class="auth-bar">
      <input id="tokenInput" type="password" placeholder="Founder Bearer Token (opc_...)" style="width:270px;" />
      <button onclick="saveAndLoad()">连接 / 刷新</button>
      <button class="danger" onclick="emergencyStop()">全公司急停</button>
    </div>
  </header>

  <main>
    <div id="statusMsg" class="muted" style="margin-bottom:12px;"></div>
    <div class="kpi-grid">
      <div class="card"><div class="kpi-label">预算已用 / 总额 (micro-USD)</div><div class="kpi-val" id="kpiBudget">—</div></div>
      <div class="card"><div class="kpi-label">本周创始人投入 / 上限 (分钟)</div><div class="kpi-val" id="kpiMinutes">—</div></div>
      <div class="card"><div class="kpi-label">待审批事项 (3级提案 + 候选MCP)</div><div class="kpi-val" id="kpiPending">—</div></div>
      <div class="card"><div class="kpi-label">在途 / 未知外部动作</div><div class="kpi-val" id="kpiActions">—</div></div>
      <div class="card"><div class="kpi-label">经验库 (已成立 / 已撤回)</div><div class="kpi-val" id="kpiExp">—</div></div>
    </div>

    <div class="tabs">
      <button class="secondary tab-btn active" onclick="switchTab('approvals', this)">待审批与告警</button>
      <button class="secondary tab-btn" onclick="switchTab('experiences', this)">运营经验台账</button>
      <button class="secondary tab-btn" onclick="switchTab('digest', this)">每周汇总 (M27)</button>
      <button class="secondary tab-btn" onclick="switchTab('actions', this)">在途外部动作与预算</button>
    </div>

    <section id="tab-approvals" class="grid-2">
      <div class="card">
        <h3 style="margin-top:0;">第 3 级提案 / 第 2 级推广审批</h3>
        <div id="pendingAdjustments"></div>
      </div>
      <div class="card">
        <h3 style="margin-top:0;">外部 MCP 候选审查 (沙盒报告)</h3>
        <div id="pendingMcps"></div>
        <h3>未读通知</h3>
        <div id="notifications"></div>
      </div>
    </section>

    <section id="tab-experiences" class="card hidden">
      <h3 style="margin-top:0;">经验生命周期 (OBSERVING / ESTABLISHED / REVOKED · 不可删除)</h3>
      <div id="experienceList"></div>
    </section>

    <section id="tab-digest" class="card hidden">
      <div style="display:flex;gap:8px;align-items:center;margin-bottom:12px;">
        <h3 style="margin:0;">每周汇总</h3>
        <input id="weekKeyInput" value="2026-W49" style="width:130px;" />
        <button onclick="loadDigest()">拉取周报</button>
      </div>
      <pre id="digestOutput">点击“拉取周报”查看 M27 五项汇总。</pre>
    </section>

    <section id="tab-actions" class="grid-2 hidden">
      <div class="card">
        <h3 style="margin-top:0;">在途与未知外部动作 (AC-M27)</h3>
        <div id="actionList"></div>
      </div>
      <div class="card">
        <h3 style="margin-top:0;">预算账户与任务统计</h3>
        <pre id="budgetDetail"></pre>
      </div>
    </section>
  </main>

  <script>
    let lastOverview = null;
    const tokEl = document.getElementById('tokenInput');
    tokEl.value = sessionStorage.getItem('opc_founder_token') || '';

    function headers() {
      const t = tokEl.value.trim();
      return { 'Authorization': 'Bearer ' + t, 'Content-Type': 'application/json' };
    }
    function setStatus(msg) { document.getElementById('statusMsg').textContent = msg; }
    function switchTab(id, btn) {
      document.querySelectorAll('section').forEach(s => s.classList.add('hidden'));
      document.getElementById('tab-' + id).classList.remove('hidden');
      document.querySelectorAll('.tab-btn').forEach(b => b.classList.remove('active'));
      if (btn) btn.classList.add('active');
    }
    async function saveAndLoad() {
      sessionStorage.setItem('opc_founder_token', tokEl.value.trim());
      await loadOverview();
    }
    async function loadOverview() {
      if (!tokEl.value.trim()) { setStatus('请输入 Founder Bearer Token'); return; }
      const resp = await fetch('/v1/console/overview', { headers: headers() });
      const data = await resp.json();
      if (!resp.ok) { setStatus('加载失败: ' + JSON.stringify(data)); return; }
      lastOverview = data;
      setStatus('已同步 · Company ' + data.company_id);

      const gb = document.getElementById('guardBadge');
      gb.textContent = data.company_guard.stopped ? ('STOPPED · epoch ' + data.company_guard.stop_epoch) : ('ACTIVE · epoch ' + data.company_guard.stop_epoch);
      gb.className = 'badge ' + (data.company_guard.stopped ? 'badge-danger' : 'badge-ok');

      const b0 = data.budgets[0];
      document.getElementById('kpiBudget').textContent = b0 ? `${b0.settled} / ${b0.cap}` : '0 / 0';
      const att = data.attention || {};
      document.getElementById('kpiMinutes').textContent = `${att.total_minutes ?? 0} / ${att.weekly_cap_minutes ?? '∞'}`;
      document.getElementById('kpiPending').textContent = (data.pending_adjustments.length + data.pending_mcps.length);
      document.getElementById('kpiActions').textContent = data.inflight_actions.length;
      const est = data.experiences.filter(e => e.status === 'ESTABLISHED').length;
      const rev = data.experiences.filter(e => e.status === 'REVOKED').length;
      document.getElementById('kpiExp').textContent = `${est} / ${rev}`;

      document.getElementById('pendingAdjustments').innerHTML = data.pending_adjustments.length ? data.pending_adjustments.map(p => `
        <div class="item">
          <div class="item-head"><strong>L${p.level} · ${p.title}</strong><span class="badge badge-warn">${p.status}</span></div>
          <div class="muted">类别: ${p.category} · 周次: ${p.week_key} · 流量占比: ${(p.traffic_ratio_bps/100).toFixed(1)}%</div>
          <div style="margin:6px 0;font-size:13px;">${p.hypothesis || ''}</div>
          <div style="display:flex;gap:8px;margin-top:8px;">
            <button class="ok" onclick="decideAdj('${p.id}', true)">批准</button>
            <button class="danger" onclick="decideAdj('${p.id}', false)">拒绝</button>
          </div>
        </div>`).join('') : '<div class="muted">暂无待审批提案</div>';

      document.getElementById('pendingMcps').innerHTML = data.pending_mcps.length ? data.pending_mcps.map(m => `
        <div class="item">
          <div class="item-head"><strong>${m.capability_ref}@${m.version}</strong><span class="badge badge-info">信任分 ${m.trust_score}</span></div>
          <div class="muted">来源: ${m.source_url || 'N/A'}</div>
          <pre>${JSON.stringify(m.sandbox_report, null, 2)}</pre>
        </div>`).join('') : '<div class="muted">暂无待审批外部 MCP</div>';

      document.getElementById('notifications').innerHTML = data.notifications.length ? data.notifications.map(n => `
        <div class="item">
          <div class="item-head"><strong>[${n.severity}] ${n.title}</strong><span class="muted">${n.category}</span></div>
        </div>`).join('') : '<div class="muted">无未读告警</div>';

      document.getElementById('experienceList').innerHTML = data.experiences.length ? data.experiences.map(e => `
        <div class="item">
          <div class="item-head"><strong>${e.claim}</strong><span class="badge ${e.status==='ESTABLISHED'?'badge-ok':e.status==='REVOKED'?'badge-danger':'badge-warn'}">${e.status}</span></div>
          <div class="muted">L${e.adjustment_level} · 样本 ${e.sample_count} · 变化 ${e.delta_bps} bps · ${e.revoked_reason || e.established_reason || '观察中'}</div>
        </div>`).join('') : '<div class="muted">暂无经验条目</div>';

      document.getElementById('actionList').innerHTML = data.inflight_actions.length ? data.inflight_actions.map(a => `
        <div class="item">
          <div class="item-head"><strong>${a.capability_ref}</strong><span class="badge badge-warn">${a.state}</span></div>
          <div class="muted">Target: ${a.target_ref} · v${a.version}</div>
        </div>`).join('') : '<div class="muted">无在途或未知外部动作</div>';

      document.getElementById('budgetDetail').textContent = JSON.stringify({ budgets: data.budgets, task_counts: data.task_counts }, null, 2);
    }
    async function decideAdj(id, approve) {
      const reason = prompt(approve ? '批准理由:' : '拒绝理由:', approve ? 'founder approved in console' : 'founder rejected');
      if (!reason) return;
      const resp = await fetch(`/v1/evolution/adjustments/${id}:decide`, {
        method: 'POST', headers: headers(), body: JSON.stringify({ approve, reason })
      });
      if (!resp.ok) { alert('操作失败: ' + await resp.text()); return; }
      await loadOverview();
    }
    async function loadDigest() {
      const wk = document.getElementById('weekKeyInput').value.trim();
      const resp = await fetch(`/v1/console/weekly-digest?week_key=${encodeURIComponent(wk)}`, { headers: headers() });
      document.getElementById('digestOutput').textContent = JSON.stringify(await resp.json(), null, 2);
    }
    async function emergencyStop() {
      if (!lastOverview) { alert('请先连接控制台'); return; }
      const reason = prompt('请输入急停原因 (不可为空):', 'founder emergency stop');
      if (!reason) return;
      const resp = await fetch('/v1/stops', {
        method: 'POST', headers: headers(),
        body: JSON.stringify({
          company_id: lastOverview.company_id,
          request_id: crypto.randomUUID(),
          idempotency_key: 'console-stop-' + Date.now(),
          expected_version: lastOverview.company_guard.stop_epoch,
          expected_epoch: lastOverview.company_guard.stop_epoch,
          scope: 'company',
          reason
        })
      });
      alert(resp.ok ? '全公司已急停' : ('急停失败: ' + await resp.text()));
      await loadOverview();
    }
    if (tokEl.value) loadOverview();
  </script>
</body>
</html>
"""
