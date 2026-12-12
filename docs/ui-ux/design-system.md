# OPC OS Design System Specification

- **Visual Direction:** Modern Minimal Enterprise + AI-Native Workspace
- **Default Theme:** Light (`:root`), with full Dark theme (`[data-theme="dark"]`) persisted via `localStorage['opc_console_theme']`.
- **Implementation Root:** `apps/console/src/design-system/`

---

## 1. Design Principles
1. **Calm, low-noise workspace:** Clean neutral surfaces (`#f8fafc` canvas, `#ffffff` cards), hairline borders (`#e2e8f0`), restrained shadows, zero flashy gradients or distracting decoration.
2. **Clear visual hierarchy:** One primary focal point per view; secondary/technical details collapsed behind progressive disclosure.
3. **Chinese-first typography:** `PingFang SC` → `Hiragino Sans GB` → `Microsoft YaHei` → `Noto Sans SC` → system sans; `tabular-nums` for metrics, costs, and timestamps.
4. **Global semantic consistency:** Identical status colors and human-readable Chinese labels across Home, My Tasks, Task Detail, Approvals, Deliverables, and Conversations.
5. **Accessible by default:** Visible focus rings (`--ds-focus-ring`), keyboard `Escape` + focus restoration on dialogs/drawers/dropdowns, `ArrowLeft`/`ArrowRight` on tabs, ARIA landmarks/labels, and zero horizontal overflow down to `390px`.

---

## 2. Semantic Token Architecture (`tokens.css`)
- **Surfaces:** `--ds-bg`, `--ds-surface`, `--ds-surface-secondary`, `--ds-surface-hover`, `--ds-surface-inset`
- **Text:** `--ds-text-primary`, `--ds-text-secondary`, `--ds-text-tertiary`, `--ds-text-inverse`
- **Borders:** `--ds-border`, `--ds-border-strong`, `--ds-border-subtle`
- **Accents & Status:** `--ds-primary`, `--ds-success`, `--ds-warning`, `--ds-danger`, `--ds-info`, `--ds-ops-accent` (each with `-soft`, `-border`, `-text`, `-hover` variants)
- **Spacing:** 4px grid (`--ds-space-1` through `--ds-space-10`)
- **Typography Scale:** `12px`, `13px`, `14px`, `16px`, `18px`, `22px`, `28px`
- **Radii:** `6px` (`sm`), `8px` (`md`), `12px` (`lg`), `16px` (`xl`), `9999px` (`pill`)
- **Legacy Aliases:** Maps `--bg`, `--surface`, `--surface-elevated`, `--border`, `--text`, `--muted`, `--emerald`, `--crimson`, `--amber`, `--sky` directly to `--ds-*` so all migrated AI Operations panels inherit both Light and Dark themes automatically.

---

## 3. Component Catalog (24 Components)
Located in `apps/console/src/design-system/components/` and inspectable live at `#/ops/design-system`:

| Category | Components |
|---|---|
| **Actions & Inputs** | `Button`, `IconButton`, `Input`, `Textarea`, `Select` |
| **Overlays & Navigation** | `Dialog`, `Drawer`, `Dropdown`, `Tabs`, `Tooltip`, `ConfirmDialog` |
| **Status & Data Display** | `Badge`, `StatusIndicator`, `Progress`, `DataTable`, `AgentAvatar`, `Timeline` |
| **Feedback & States** | `EmptyState`, `ErrorState`, `LoadingState` |
| **Workspace Composites** | `FilePreview`, `TaskCard`, `ApprovalCard`, `DeliverableCard` |
