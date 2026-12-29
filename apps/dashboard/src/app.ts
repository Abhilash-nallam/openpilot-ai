import { api, ApiError } from "./api.js";
import {
  validateWorkflowDefinition,
  type WorkflowDefinition,
  type WorkflowStepDefinition,
} from "./workflow.js";

interface PluginInfo {
  id: string;
  displayName: string;
  version: string;
  description: string;
  permissions: string[];
  actions: {
    id: string;
    description: string;
    requiredPermissions: string[];
    approvalPolicy: "never" | "always";
  }[];
}
interface Trigger {
  id: string;
  workflow_id: string;
  trigger_type: "webhook" | "schedule" | "app_event";
  event_name: string | null;
  interval_minutes: number | null;
  next_run_at: string | null;
  enabled: number;
  last_fired_at: string | null;
  created_at: string;
}
interface User {
  id: string;
  email: string;
  display_name: string | null;
  email_verified: number;
}
interface Actor {
  tenantId: string;
  role: string;
  actorType: string;
  scopes: string[];
}
interface Workspace {
  id: string;
  name: string;
  role: string;
}
interface Workflow {
  id: string;
  name: string;
  definition_json: string;
  created_at?: string;
}
interface Run {
  id: string;
  workflow_id?: string;
  status: string;
  created_at?: string;
  updated_at?: string;
  current_step_index?: number;
}
interface RunStep {
  step_index: number;
  step_key: string;
  plugin_id: string;
  action_id: string;
  status: string;
  attempt_count: number;
  output_json?: string | null;
  error_message?: string | null;
}
interface Approval {
  id: string;
  workflow_run_id: string;
  status: string;
  created_at: string;
  expires_at: string;
}

const root = document.querySelector<HTMLDivElement>("#app");
if (!root) throw new Error("Dashboard mount element is missing.");

const theme = localStorage.getItem("openpilot-theme");
if (theme === "dark") document.documentElement.dataset.theme = "dark";
const state: {
  user?: User;
  actor?: Actor;
  workspaces: Workspace[];
  tenantId?: string;
  page: string;
  authMode: "login" | "register";
  workflows: Workflow[];
  plugins: PluginInfo[];
  triggers: Trigger[];
  oneTimeWebhookSecret?: string;
  loading: boolean;
  error?: string;
  selectedWorkflow?: Workflow;
  selectedRun?: { run: Run; steps: RunStep[] };
  approvals: Approval[];
  apiKeys: Record<string, unknown>[];
  oneTimeSecret?: string;
  workflowSearch: string;
  draftSteps: WorkflowStepDefinition[];
  notice?: { message: string; kind: string };
  bootstrapFailed: boolean;
} = {
  workspaces: [],
  page: "overview",
  authMode: "login",
  workflows: [],
  plugins: [],
  triggers: [],
  loading: false,
  approvals: [],
  apiKeys: [],
  workflowSearch: "",
  draftSteps: [],
  bootstrapFailed: false,
};
let noticeTimer: number | undefined;

const navItems = [
  ["overview", "Overview", "◫"],
  ["workflows", "Workflows", "▤"],
  ["triggers", "Event triggers", "⚡"],
  ["approvals", "Approvals", "✓"],
  ["integrations", "Integrations", "⌘"],
  ["providers", "AI providers", "✳"],
  ["workspace", "Workspace", "⌂"],
  ["api-keys", "API keys", "⌑"],
  ["account", "Account", "◉"],
] as const;

function esc(value: unknown): string {
  return String(value ?? "").replace(
    /[&<>"']/g,
    (character) =>
      ({
        "&": "&amp;",
        "<": "&lt;",
        ">": "&gt;",
        '"': "&quot;",
        "'": "&#39;",
      })[character] ?? character,
  );
}

function showNotice(message: string, kind = "success"): void {
  if (noticeTimer !== undefined) window.clearTimeout(noticeTimer);
  state.notice = { message, kind };
  render();
  noticeTimer = window.setTimeout(() => {
    state.notice = undefined;
    noticeTimer = undefined;
    render();
  }, 4200);
}

function errorMessage(error: unknown): string {
  if (error instanceof ApiError) {
    const messages: Record<string, string> = {
      unauthorized: "Your session has ended. Sign in again to continue.",
      forbidden: "Your account does not have permission for this action.",
      csrf_validation_failed:
        "Security check failed. Refresh the page and try again.",
      database_unavailable:
        "The service is temporarily unavailable. Try again shortly.",
      invalid_credentials: "Email or password is incorrect.",
      invalid_registration:
        "Check your email and use a password of 12–128 characters with a lowercase letter, uppercase letter, and digit.",
      registration_unavailable:
        "Registration is unavailable for this email. Try signing in if you already have an account.",
      email_verification_required:
        "Verify your email address before signing in.",
      request_timeout:
        "The request timed out. Check your connection and try again.",
      network_error:
        "Could not reach the service. Check your connection and try again.",
      invalid_workflow:
        "The workflow is invalid. Review the step configuration.",
      workflow_bindings_unavailable:
        "Workflow execution is not configured in this environment.",
    };
    return (
      messages[error.code] ??
      `Request failed (${error.status}): ${error.code.replaceAll("_", " ")}`
    );
  }
  return error instanceof Error
    ? error.message
    : "Something went wrong. Please try again.";
}

function statusPill(status: unknown): string {
  const value = String(status ?? "unknown").toLowerCase();
  const css = [
    "completed",
    "failed",
    "cancelled",
    "pending",
    "running",
    "waiting_approval",
  ].includes(value)
    ? value === "running"
      ? "active"
      : value
    : "";
  return `<span class="status ${css}">${esc(value.replaceAll("_", " "))}</span>`;
}

function date(value: unknown): string {
  if (typeof value !== "string" || !value) return "—";
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime())
    ? "—"
    : new Intl.DateTimeFormat(undefined, {
        dateStyle: "medium",
        timeStyle: "short",
      }).format(parsed);
}

function toastMarkup(): string {
  return state.notice
    ? `<div class="toast ${esc(state.notice.kind)}" role="status">${esc(state.notice.message)}</div>`
    : "";
}

function setPage(page: string): void {
  state.page = page;
  state.error = undefined;
  state.oneTimeSecret = undefined;
  state.selectedWorkflow = undefined;
  state.selectedRun = undefined;
  document.querySelector(".sidebar")?.classList.remove("open");
  render();
  void loadPageData();
}

async function bootstrap(): Promise<void> {
  state.bootstrapFailed = false;
  try {
    const response = await api<{ user: User; actor: Actor }>("/auth/me");
    state.user = response.user;
    state.actor = response.actor;
    state.page = "overview";
    state.error = undefined;
    state.tenantId = response.actor.tenantId;
    await loadWorkspaces();
    render();
    await loadPageData();
    state.bootstrapFailed = false;
  } catch (error) {
    if (error instanceof ApiError && error.status === 401) {
      state.user = undefined;
      state.actor = undefined;
      state.tenantId = undefined;
      state.workspaces = [];
      state.workflows = [];
      state.approvals = [];
      state.apiKeys = [];
      state.selectedWorkflow = undefined;
      state.selectedRun = undefined;
      state.loading = false;
      state.authMode = "login";
      overviewRuns = [];
      state.error = undefined;
      state.bootstrapFailed = false;
      render();
      return;
    }
    state.bootstrapFailed = true;
    state.error = errorMessage(error);
    render();
  }
}

async function loadWorkspaces(): Promise<void> {
  const response = await api<{ workspaces: Workspace[] }>("/workspaces");
  state.workspaces = response.workspaces;
  if (!state.workspaces.some((workspace) => workspace.id === state.tenantId)) {
    state.tenantId = state.workspaces[0]?.id;
  }
}

async function loadPageData(): Promise<void> {
  if (!state.user || !state.tenantId) return;
  state.loading = true;
  state.error = undefined;
  render();
  try {
    if (["overview", "workflows", "builder", "triggers"].includes(state.page)) {
      const response = await api<{ workflows: Workflow[] }>("/workflows", {
        tenantId: state.tenantId,
      });
      state.workflows = response.workflows;
    }
    if (state.page === "triggers") {
      const response = await api<{ triggers: Trigger[] }>("/triggers", {
        tenantId: state.tenantId,
      });
      state.triggers = response.triggers;
    }
    if (["integrations", "builder"].includes(state.page)) {
      const response = await api<{ plugins: PluginInfo[] }>("/plugins", {
        tenantId: state.tenantId,
      });
      state.plugins = response.plugins;
    }
    if (state.page === "approvals") {
      const response = await api<{ approvals: Approval[] }>(
        "/workflows/approvals",
        { tenantId: state.tenantId },
      );
      state.approvals = response.approvals;
    }
    if (state.page === "api-keys") {
      const response = await api<{ apiKeys: Record<string, unknown>[] }>(
        "/api-keys",
        { tenantId: state.tenantId },
      );
      state.apiKeys = response.apiKeys;
    }
    state.loading = false;
    render();
    if (state.page === "overview") void loadOverviewRuns();
  } catch (error) {
    state.loading = false;
    state.error = errorMessage(error);
    render();
  }
}

async function loadOverviewRuns(): Promise<void> {
  const recent = state.workflows.slice(0, 8);
  try {
    const histories = await Promise.all(
      recent.map(async (workflow) => {
        const result = await api<{ runs: Run[] }>(
          `/workflows/${encodeURIComponent(workflow.id)}/runs`,
          { tenantId: state.tenantId },
        );
        return result.runs.map((run) => ({
          ...run,
          workflow_name: workflow.name,
        }));
      }),
    );
    overviewRuns = histories
      .flat()
      .sort((left, right) =>
        (right.created_at ?? "").localeCompare(left.created_at ?? ""),
      )
      .slice(0, 8);
    render();
  } catch (error) {
    overviewRuns = [];
    state.error = errorMessage(error);
    render();
  }
}

let overviewRuns: (Run & { workflow_name: string })[] = [];

function authPage(): string {
  if (state.page === "verify") {
    return `<main class="auth-page"><section class="auth-aside"><div class="brand"><img class="brand-mark" src="https://github.com/user-attachments/assets/7c427939-aa1c-4212-96e8-f3f358ed7b1c" alt="" /><span>Event-X<small>Event reminders</small></span></div><div class="auth-copy"><h1>One last step.</h1><p>Submit the single-use verification token from your email provider to confirm your address.</p></div><div class="auth-foot">Your session and provider secrets stay on the server.</div></section><section class="auth-main"><div class="auth-card"><h2>Verify your email</h2><p>Verification is required only when enabled for this environment.</p>${state.error ? `<div class="notice error" role="alert">${esc(state.error)}</div>` : ""}<form class="form-grid" data-form="verify"><div class="form-field"><label for="verify-token">Verification token</label><input id="verify-token" name="token" autocomplete="one-time-code" required /></div><button class="button primary" type="submit">Verify email</button></form><p class="auth-switch"><button data-action="auth-login">Back to sign in</button></p></div></section></main>`;
  }
  const registering = state.authMode === "register";
  return `<main class="auth-page"><section class="auth-aside"><div class="brand"><img class="brand-mark" src="https://github.com/user-attachments/assets/7c427939-aa1c-4212-96e8-f3f358ed7b1c" alt="" /><span>Event-X<small>Event reminders</small></span></div><div class="auth-copy"><h1>Make work flow.</h1><p>Build and operate tenant-scoped AI workflows with a clear view of every run, approval, and workspace.</p></div><div class="auth-foot">Secure sessions · Workspace-scoped access · Cloudflare Workers</div></section><section class="auth-main"><div class="auth-card"><h2>${registering ? "Create your account" : "Welcome back"}</h2><p>${registering ? "Start with a personal workspace. You can invite collaborators later." : "Sign in to continue to your workspace."}</p>${state.error ? `<div class="notice error" role="alert">${esc(state.error)}</div>` : ""}${state.bootstrapFailed && !state.user ? `<button class="button" data-action="retry-bootstrap">Retry connection</button>` : ""}<form class="form-grid" data-form="${registering ? "register" : "login"}">${registering ? `<div class="form-field"><label for="display-name">Name <span class="muted">(optional)</span></label><input id="display-name" name="displayName" autocomplete="name" maxlength="100" /></div>` : ""}<div class="form-field"><label for="email">Email</label><input id="email" name="email" type="email" autocomplete="email" maxlength="254" required /></div><div class="form-field"><label for="password">Password</label><input id="password" name="password" type="password" autocomplete="${registering ? "new-password" : "current-password"}" minlength="${registering ? "12" : "1"}" maxlength="128" required />${registering ? `<span class="form-hint">Use 12–128 characters with a lowercase letter, uppercase letter, and digit.</span>` : ""}</div><button class="button primary" type="submit">${registering ? "Create account" : "Sign in"}</button></form><p class="auth-switch">${registering ? "Already have an account?" : "New to Event-X?"} <button data-action="toggle-auth">${registering ? "Sign in" : "Create an account"}</button></p><p class="auth-switch"><button data-action="verify-page">Email verification</button></p></div></section></main>`;
}

function shell(pageContent: string): string {
  const initials = (state.user?.display_name || state.user?.email || "U")
    .slice(0, 1)
    .toUpperCase();
  return `<div class="shell"><aside class="sidebar" aria-label="Main navigation"><div class="brand"><img class="brand-mark" src="https://github.com/user-attachments/assets/7c427939-aa1c-4212-96e8-f3f358ed7b1c" alt="" /><span>Event-X<small>Event reminders</small></span></div><div class="nav-label">Workspace</div><nav class="nav">${navItems.map(([id, label, icon]) => `<button data-page="${id}" ${state.page === id ? 'aria-current="page"' : ""}><span class="nav-icon" aria-hidden="true">${icon}</span>${label}</button>`).join("")}</nav><div class="sidebar-bottom"><p>Secure workspace operations</p><p class="workspace-badge">${esc(state.actor?.role ?? "member")} access · ${esc(state.actor?.actorType ?? "user")}</p></div></aside><section class="main-area"><header class="topbar"><div class="topbar-left"><button class="icon-button mobile-menu" data-action="menu" aria-label="Open navigation">☰</button><label class="small-text" for="workspace-select">Workspace</label><select id="workspace-select" aria-label="Select workspace">${state.workspaces.map((workspace) => `<option value="${esc(workspace.id)}" ${workspace.id === state.tenantId ? "selected" : ""}>${esc(workspace.name)} · ${esc(workspace.role)}</option>`).join("")}</select></div><div class="topbar-actions"><button class="icon-button" data-action="theme" aria-label="Toggle dark or light theme" title="Toggle theme">◐</button><div class="user-chip"><span class="avatar" aria-hidden="true">${esc(initials)}</span><span class="user-email">${esc(state.user?.email)}</span></div><button class="button small" data-action="logout">Sign out</button></div></header><main class="content">${state.error && state.page !== "overview" ? `<div class="notice error" role="alert">${esc(state.error)}</div><div style="height:14px"></div>` : ""}${pageContent}</main></section></div>${toastMarkup()}`;
}

function pageHeading(title: string, subtitle: string, action = ""): string {
  return `<div class="page-heading"><div><h1>${esc(title)}</h1><p>${esc(subtitle)}</p></div>${action ? `<div class="heading-actions">${action}</div>` : ""}</div>`;
}

function loadingOrError(): string {
  if (state.loading)
    return `<div class="loading-state" role="status">Loading workspace data…</div>`;
  if (state.error)
    return `<div class="error-state" role="alert"><strong>Could not load this view</strong><p>${esc(state.error)}</p><button class="button" data-action="retry">Try again</button></div>`;
  return "";
}

function runRows(runs: (Run & { workflow_name?: string })[]): string {
  if (!runs.length)
    return `<div class="empty-state"><strong>No execution activity yet</strong><p>Runs will appear here after a workflow is executed.</p></div>`;
  return `<div class="table-wrap"><table><thead><tr><th>Workflow</th><th>Status</th><th>Started</th><th></th></tr></thead><tbody>${runs.map((run) => `<tr><td><span class="workflow-name">${esc(run.workflow_name ?? run.workflow_id ?? "Workflow")}</span><span class="workflow-meta">${esc(run.id.slice(0, 8))}</span></td><td>${statusPill(run.status)}</td><td>${date(run.created_at)}</td><td><button class="button small" data-run="${esc(run.id)}">Details</button></td></tr>`).join("")}</tbody></table></div>`;
}

function workflowTable(workflows: Workflow[]): string {
  if (!workflows.length)
    return `<div class="empty-state"><strong>No workflows yet</strong><p>Create a sequential workflow definition to begin. Choose from the server-registered plugin actions in the builder, then run it or attach an event trigger.</p><button class="button primary" data-action="new-workflow">Create workflow</button></div>`;
  return `<div class="table-wrap"><table><thead><tr><th>Name</th><th>Steps</th><th>Created</th><th>Actions</th></tr></thead><tbody>${workflows
    .map((workflow) => {
      let count = "—";
      try {
        count = String(
          (JSON.parse(workflow.definition_json) as WorkflowDefinition).steps
            .length,
        );
      } catch {
        count = "Invalid";
      }
      return `<tr><td><button class="text-link workflow-name" data-workflow="${esc(workflow.id)}">${esc(workflow.name)}</button><span class="workflow-meta">${esc(workflow.id.slice(0, 8))}</span></td><td>${esc(count)} sequential</td><td>${date(workflow.created_at)}</td><td><button class="button small" data-workflow="${esc(workflow.id)}">History</button></td></tr>`;
    })
    .join("")}</tbody></table></div>`;
}

function overviewPage(): string {
  const active = overviewRuns.filter((run) =>
    ["PENDING", "RUNNING", "WAITING_APPROVAL"].includes(run.status),
  ).length;
  const successful = overviewRuns.filter(
    (run) => run.status === "COMPLETED",
  ).length;
  const failed = overviewRuns.filter((run) => run.status === "FAILED").length;
  const action = `<button class="button primary" data-action="new-workflow">＋ New workflow</button>`;
  return `${pageHeading("Overview", "A current view of your workflows and recent execution activity.", action)}${loadingOrError()}<div class="stats-grid"><article class="card stat"><div><div class="stat-label">Workflows</div><div class="stat-value">${state.loading ? "—" : state.workflows.length}</div><div class="stat-hint">Available in this workspace</div></div><span class="stat-mark">▤</span></article><article class="card stat"><div><div class="stat-label">Active executions</div><div class="stat-value">${state.loading ? "—" : active}</div><div class="stat-hint">From recent workflow histories</div></div><span class="stat-mark">◷</span></article><article class="card stat"><div><div class="stat-label">Successful</div><div class="stat-value">${state.loading ? "—" : successful}</div><div class="stat-hint">Observed in loaded history</div></div><span class="stat-mark">✓</span></article><article class="card stat"><div><div class="stat-label">Failed</div><div class="stat-value">${state.loading ? "—" : failed}</div><div class="stat-hint">Observed in loaded history</div></div><span class="stat-mark">!</span></article></div><div class="dashboard-grid"><section class="card"><div class="card-header"><div><h2>Recent activity</h2><p class="card-subtitle">Latest runs from up to 8 workflows.</p></div><button class="text-link" data-page="workflows">View workflows</button></div>${state.loading ? `<div class="loading-state">Loading recent history…</div>` : runRows(overviewRuns)}</section><aside class="stack"><section class="card"><h2>Provider usage</h2><p class="card-subtitle">Usage totals are not persisted by the current backend, so no estimates are shown.</p><div class="notice info" style="margin-top:16px">No reliable provider usage data is available.</div></section><section class="card"><h2>Workspace status</h2><p class="card-subtitle">Your requests are scoped to the selected workspace.</p><p class="small-text">${esc(state.workspaces.find((item) => item.id === state.tenantId)?.name ?? "Workspace")} · ${esc(state.actor?.role ?? "member")}</p>${state.user?.email_verified ? `<span class="status completed">Email verified</span>` : `<span class="status pending">Email not verified</span>`}</section></aside></div><p class="small-text" style="margin-top:14px">Execution totals are based on recent histories from up to 8 workflows; the API does not provide global run analytics.</p>`;
}

function workflowsPage(): string {
  const action = `<button class="button primary" data-action="new-workflow">＋ Create workflow</button>`;
  const query = state.workflowSearch.trim().toLowerCase();
  const filtered = state.workflows.filter((workflow) =>
    workflow.name.toLowerCase().includes(query),
  );
  return `${pageHeading("Workflows", "Create sequential definitions and inspect execution history.", action)}${loadingOrError()}<section class="card"><div class="card-header"><div><h2>All workflows</h2><p class="card-subtitle">The API returns at most 100 workflows per workspace.</p></div><input class="search-input" style="max-width:250px" id="workflow-search" type="search" value="${esc(state.workflowSearch)}" placeholder="Search workflows" aria-label="Search workflows" /></div>${state.loading ? "" : workflowTable(filtered)}</section><div class="notice" style="margin-top:14px">The API has no workflow update, delete, or enable/disable endpoint. Saved workflows are read-only here; create a new definition to change behavior.</div>`;
}

function builderPage(): string {
  const steps = state.draftSteps.length ? state.draftSteps : [newStep(1)];
  state.draftSteps = steps;
  return `${pageHeading("Workflow builder", "Arrange actions in the order the backend executes them.", `<button class="button" data-action="cancel-builder">Cancel</button>`)}<div class="stack"><div class="notice">Workflow steps execute sequentially. Configure webhook, application-event, or scheduled starts separately on the Event triggers page. Registered server-side actions enforce their own permissions and approval policies.</div><section class="card"><form class="form-grid" data-form="workflow-create"><div class="form-field"><label for="workflow-name">Workflow name</label><input id="workflow-name" name="name" maxlength="100" required placeholder="e.g. Review new support requests" /></div><div class="card-header" style="margin:0"><div><h2>Sequential action steps</h2><p class="card-subtitle">Each step maps to an existing plugin action in the backend.</p></div><button type="button" class="button small" data-action="add-step">＋ Add step</button></div><div class="step-list">${steps.map((step, index) => stepEditor(step, index)).join("")}</div><div id="builder-validation" aria-live="polite"></div><div class="button-row"><button class="button primary" type="submit">Save workflow</button><button type="button" class="button" data-action="validate-builder">Validate definition</button></div></form></section><section class="card"><h2>What this builder supports</h2><p class="card-subtitle">Version 1 workflow definitions are sequential action lists with optional conditions against an earlier step's output. Manage webhook, app-event, and scheduled triggers from the Event triggers page. Parallel branches are not represented by this API.</p></section></div>`;
}

function newStep(index: number): WorkflowStepDefinition {
  return { id: `step-${index}`, pluginId: "", actionId: "", input: {} };
}

function stepEditor(step: WorkflowStepDefinition, index: number): string {
  const condition = step.condition;
  return `<article class="step-card"><span class="step-index" aria-label="Step ${index + 1}">${index + 1}</span><div><div class="step-title"><div><strong>Sequential action</strong> <small>runs ${index === 0 ? "first" : `after step ${index}`}</small></div>${state.draftSteps.length > 1 ? `<button type="button" class="button small danger" data-remove-step="${index}" aria-label="Remove step ${index + 1}">Remove</button>` : ""}</div><div class="step-fields"><div class="form-field"><label for="plugin-${index}">Plugin</label><select id="plugin-${index}" data-step="${index}" data-key="pluginId" required><option value="">Choose a registered plugin</option>${state.plugins.map((plugin) => `<option value="${esc(plugin.id)}" ${plugin.id === step.pluginId ? "selected" : ""}>${esc(plugin.displayName)} (${esc(plugin.id)})</option>`).join("")}</select></div><div class="form-field"><label for="action-${index}">Action</label><select id="action-${index}" data-step="${index}" data-key="actionId" required><option value="">Choose an action</option>${(state.plugins.find((plugin) => plugin.id === step.pluginId)?.actions ?? []).map((action) => `<option value="${esc(action.id)}" ${action.id === step.actionId ? "selected" : ""}>${esc(action.id)} — ${esc(action.description)}</option>`).join("")}</select></div><div class="form-field wide"><label for="input-${index}">Action input (JSON object)</label><textarea id="input-${index}" data-step="${index}" data-key="input" spellcheck="false" required>${esc(JSON.stringify(step.input, null, 2))}</textarea></div><div class="form-field wide"><label class="checkbox-row"><input type="checkbox" data-step="${index}" data-key="condition-enabled" ${condition ? "checked" : ""} ${index === 0 ? "disabled" : ""} />Run only when an earlier output matches</label>${index === 0 ? `<span class="form-hint">Conditions must refer to an earlier step.</span>` : ""}</div>${
    condition
      ? `<div class="form-field"><label for="condition-step-${index}">Earlier step</label><select id="condition-step-${index}" data-step="${index}" data-key="condition-step">${state.draftSteps
          .slice(0, index)
          .map(
            (prior) =>
              `<option value="${esc(prior.id)}" ${prior.id === condition.stepId ? "selected" : ""}>${esc(prior.id)}</option>`,
          )
          .join(
            "",
          )}</select></div><div class="form-field"><label for="condition-path-${index}">Output path</label><input id="condition-path-${index}" data-step="${index}" data-key="condition-path" value="${esc(condition.outputPath)}" placeholder="result.status" /></div><div class="form-field wide"><label for="condition-equals-${index}">Equals (JSON value)</label><input id="condition-equals-${index}" data-step="${index}" data-key="condition-equals" value="${esc(JSON.stringify(condition.equals))}" placeholder='"approved"' /></div>`
      : ""
  }</div></div></article>`;
}

function triggersPage(): string {
  const rows = state.triggers.length
    ? `<div class="table-wrap"><table><thead><tr><th>Workflow</th><th>Trigger ID</th><th>Type</th><th>Event / schedule</th><th>Status</th><th>Last fired</th><th>Actions</th></tr></thead><tbody>${state.triggers.map((trigger) => `<tr><td>${esc(state.workflows.find((item) => item.id === trigger.workflow_id)?.name ?? trigger.workflow_id)}</td><td><code class="trigger-id">${esc(trigger.id)}</code><div class="button-row"><button class="button small secondary" data-copy-trigger-id="${esc(trigger.id)}">Copy ID</button>${trigger.trigger_type === "webhook" ? `<button class="button small secondary" data-copy-trigger-url="${esc(trigger.id)}">Copy webhook URL</button>` : ""}</div></td><td>${esc(trigger.trigger_type)}</td><td>${esc(trigger.event_name ?? (trigger.interval_minutes ? `Every ${trigger.interval_minutes} min` : (trigger.next_run_at ?? "One-time")))}</td><td>${trigger.enabled ? "Enabled" : "Completed"}</td><td>${date(trigger.last_fired_at)}</td><td><button class="button small danger" data-delete-trigger="${esc(trigger.id)}">Delete</button></td></tr>`).join("")}</tbody></table></div>`
    : `<div class="empty-state"><strong>No event triggers yet</strong><p>Create a webhook, app event, or scheduled trigger for a saved workflow.</p></div>`;
  return `${pageHeading("Event triggers", "Start workflows from webhooks, application events, or recurring schedules.")}${loadingOrError()}
    ${state.oneTimeWebhookSecret ? `<div class="notice success">Copy this webhook secret now. It is shown only once: <code>${esc(state.oneTimeWebhookSecret)}</code></div>` : ""}
    <div class="two-col"><section class="card"><h2>Create trigger</h2><form class="form-grid" data-form="trigger-create">
      <div class="form-field"><label for="trigger-workflow">Workflow</label><select id="trigger-workflow" name="workflowId" required><option value="">Choose workflow</option>${state.workflows.map((workflow) => `<option value="${esc(workflow.id)}">${esc(workflow.name)}</option>`).join("")}</select></div>
      <div class="form-field"><label for="trigger-type">Trigger type</label><select id="trigger-type" name="triggerType"><option value="webhook">Webhook (Telegram / Discord / external)</option><option value="app_event">Application event (email / form / record)</option><option value="schedule">Schedule</option></select></div>
      <div class="form-field"><label for="trigger-event">Event name</label><input id="trigger-event" name="eventName" value="message.received" maxlength="100" /></div>
      <div class="form-field"><label for="trigger-interval">Repeat interval (minutes)</label><input id="trigger-interval" name="intervalMinutes" type="number" min="1" max="525600" placeholder="60" /></div>
      <div class="form-field"><label for="trigger-runat">Or run once at</label><input id="trigger-runat" name="runAt" type="datetime-local" /></div>
      <button class="button primary" type="submit" ${state.workflows.length ? "" : "disabled"}>Create trigger</button>
    </form><p class="small-text">Webhook secrets are stored as hashes and returned once. Schedule checks run through the existing one-minute Cloudflare cron.</p></section>
    <section class="card"><h2>How to send an event</h2><p class="card-subtitle">Webhook requests use the generated secret as a Bearer token.</p><pre class="code-block">POST /events/webhooks/{triggerId}
Authorization: Bearer {webhookSecret}
Content-Type: application/json

{"event":"message.received","data":{}}</pre><p class="card-subtitle">Authenticated app events use <code>POST /events/ingest</code> with <code>eventName</code>, optional <code>eventId</code>, and <code>payload</code>.</p></section></div>
    <section class="card"><h2>Configured triggers</h2>${rows}</section>`;
}

async function deleteTrigger(id: string): Promise<void> {
  try {
    await api(`/triggers/${encodeURIComponent(id)}`, {
      method: "DELETE",
      tenantId: state.tenantId,
    });
    state.triggers = state.triggers.filter((trigger) => trigger.id !== id);
    render();
    showNotice("Trigger deleted.");
  } catch (error) {
    showNotice(errorMessage(error), "error");
  }
}

async function executeWorkflow(id: string): Promise<void> {
  try {
    const response = await api<{ id: string }>(
      `/workflows/${encodeURIComponent(id)}/execute`,
      {
        method: "POST",
        tenantId: state.tenantId,
        body: {},
      },
    );
    showNotice(`Workflow queued. Run ${response.id.slice(0, 8)}.`);
    await openWorkflow(id);
  } catch (error) {
    showNotice(errorMessage(error), "error");
  }
}

function approvalsPage(): string {
  const rows = state.approvals.length
    ? `<div class="table-wrap"><table><thead><tr><th>Approval</th><th>Run</th><th>Created</th><th>Expires</th><th>Decision</th></tr></thead><tbody>${state.approvals.map((approval) => `<tr><td>${esc(approval.id.slice(0, 8))}</td><td>${esc(approval.workflow_run_id.slice(0, 8))}</td><td>${date(approval.created_at)}</td><td>${date(approval.expires_at)}</td><td><div class="button-row"><button class="button small primary" data-approval="${esc(approval.id)}" data-decision="approve">Approve</button><button class="button small danger" data-approval="${esc(approval.id)}" data-decision="reject">Reject</button></div></td></tr>`).join("")}</tbody></table></div>`
    : `<div class="empty-state"><strong>No pending approvals</strong><p>Approval items appear when a registered action pauses for review.</p></div>`;
  return `${pageHeading("Approvals", "Review steps paused by an action's approval policy.")}${loadingOrError()}<section class="card"><div class="card-header"><div><h2>Pending approvals</h2><p class="card-subtitle">Approval decisions require owner or admin access.</p></div></div>${rows}</section>`;
}

function integrationsPage(): string {
  const cards = state.plugins
    .map(
      (plugin) =>
        `<article class="card"><div class="card-header"><div><h2>${esc(plugin.displayName)}</h2><p class="card-subtitle">${esc(plugin.description)}</p></div><span class="status completed">Registered</span></div><p class="small-text">ID: <code>${esc(plugin.id)}</code> · Version ${esc(plugin.version)}</p><div class="table-wrap"><table><thead><tr><th>Action</th><th>Description</th><th>Approval</th></tr></thead><tbody>${plugin.actions.map((action) => `<tr><td><code>${esc(plugin.id)}.${esc(action.id)}</code></td><td>${esc(action.description)}</td><td>${action.approvalPolicy === "always" ? "Required" : "Not required"}</td></tr>`).join("")}</tbody></table></div></article>`,
    )
    .join("");
  return `${pageHeading("Integrations", "Discover the native plugins and actions currently registered by the server.")}${loadingOrError()}${cards || `<section class="card"><div class="empty-state"><strong>No native plugins are registered</strong><p>Register a trusted server-side plugin before it can be used in workflows.</p></div></section>`}<div class="notice info" style="margin-top:14px">Only server-registered actions are available. API keys and third-party credentials must never be entered into the workflow builder.</div>`;
}

function providersPage(): string {
  return `${pageHeading("AI providers", "Provider adapters are available in the backend package, but configuration is not exposed here.")}<div class="stack"><div class="notice">No authenticated provider configuration endpoint exists. Do not paste credentials here: the dashboard has nowhere secure to submit or store them.</div>${["Gemini", "Cloudflare Workers AI", "OpenAI-compatible BYOK"].map((name) => `<section class="card"><div class="card-header"><div><h2>${esc(name)}</h2><p class="card-subtitle">Adapter available in the backend codebase; server-side configuration status is not queryable.</p></div><span class="status">Unsupported configuration</span></div><p class="small-text">No provider secret is requested, stored in the browser, or exposed in the page.</p></section>`).join("")}<section class="card"><h2>Usage</h2><p class="card-subtitle">The current backend does not persist or expose provider usage totals.</p></section></div>`;
}

function workspacePage(): string {
  return `${pageHeading("Workspace", "Switch between personal and shared workspaces or invite collaborators.")}<div class="two-col"><section class="card"><div class="card-header"><div><h2>Your workspaces</h2><p class="card-subtitle">Memberships returned by the authenticated workspace API.</p></div></div>${state.workspaces.length ? `<div class="stack">${state.workspaces.map((workspace) => `<div class="card" style="padding:13px"><strong>${esc(workspace.name)}</strong><p class="small-text">${esc(workspace.role)} · ${workspace.id === state.tenantId ? "Selected" : "Available"}</p></div>`).join("")}</div>` : `<div class="empty-state"><strong>No workspace available</strong></div>`}<form class="form-grid" data-form="workspace-create" style="margin-top:16px"><div class="form-field"><label for="workspace-name">Create a shared workspace</label><input id="workspace-name" name="name" maxlength="100" required placeholder="Workspace name" /></div><button class="button" type="submit">Create workspace</button></form></section><section class="card"><h2>Invite a member</h2><p class="card-subtitle">Owners and admins can invite members. Delivery status comes from the API.</p><form class="form-grid" data-form="invite" style="margin-top:16px"><div class="form-field"><label for="invite-email">Email</label><input id="invite-email" name="email" type="email" required maxlength="254" /></div><div class="form-field"><label for="invite-role">Role</label><select id="invite-role" name="role"><option value="member">Member</option><option value="admin">Admin</option></select></div><button class="button primary" type="submit" ${["owner", "admin"].includes(state.actor?.role ?? "") ? "" : "disabled"}>Send invitation</button></form><div class="notice info" style="margin-top:16px">The API does not list workspace members or pending invitations, and it has no role-change UI data endpoint. Invitation tokens are never returned by the API.</div></section></div>`;
}

const keyScopes = [
  "workflow:read",
  "workflow:execute",
  "workflow:approve",
  "api-key:manage",
];
function apiKeysPage(): string {
  const rows = state.apiKeys.length
    ? `<div class="table-wrap"><table><thead><tr><th>Name</th><th>Prefix</th><th>Scopes</th><th>Expires</th><th></th></tr></thead><tbody>${state.apiKeys.map((key) => `<tr><td><strong>${esc(key.name)}</strong><span class="workflow-meta">${esc(key.revoked_at ? "Revoked" : "Active")}</span></td><td><span class="inline-code">${esc(key.key_prefix)}</span></td><td>${esc(Array.isArray(key.scopes) ? key.scopes.join(", ") : key.scopes)}</td><td>${date(key.expires_at)}</td><td>${key.revoked_at ? "" : `<button class="button small danger" data-revoke-key="${esc(key.id)}">Revoke</button>`}</td></tr>`).join("")}</tbody></table></div>`
    : `<div class="empty-state"><strong>No API keys yet</strong><p>Create a scoped key; the secret is shown only once.</p></div>`;
  return `${pageHeading("API keys", "Manage workspace-scoped credentials with explicit capabilities.")} ${loadingOrError()}${state.oneTimeSecret ? `<div class="stack" style="margin-bottom:14px"><div class="notice success">Copy this secret now. It is returned only once and is held in page memory only.</div><div class="key-secret" role="status">${esc(state.oneTimeSecret)}</div></div>` : ""}<div class="two-col"><section class="card"><h2>Create a key</h2><p class="card-subtitle">Only owners and admins can manage keys. Choose the minimum required scopes.</p><form class="form-grid" data-form="key-create" style="margin-top:16px"><div class="form-field"><label for="key-name">Key name</label><input id="key-name" name="name" maxlength="100" required /></div><div class="form-field"><label for="key-expiry">Expiry</label><select id="key-expiry" name="expiresInDays"><option value="">No expiry</option><option value="30">30 days</option><option value="90">90 days</option><option value="365">365 days</option></select></div><div class="checkbox-grid">${keyScopes.map((scope) => `<label class="checkbox-row"><input type="checkbox" name="scopes" value="${scope}" />${scope}</label>`).join("")}</div><button class="button primary" type="submit" ${["owner", "admin"].includes(state.actor?.role ?? "") ? "" : "disabled"}>Create API key</button></form></section><section class="card"><h2>Existing keys</h2><p class="card-subtitle">The list never includes stored secret values.</p><div style="margin-top:12px">${rows}</div></section></div>`;
}

function accountPage(): string {
  return `${pageHeading("Account", "Your current account and authentication status.")}<div class="two-col"><section class="card"><h2>Profile</h2><div class="stack" style="margin-top:15px"><div><span class="small-text">Name</span><div>${esc(state.user?.display_name || "Not provided")}</div></div><div><span class="small-text">Email</span><div>${esc(state.user?.email)}</div></div><div><span class="small-text">Email verification</span><div>${state.user?.email_verified ? `<span class="status completed">Verified</span>` : `<span class="status pending">Not verified</span>`}</div></div><div><span class="small-text">Current role</span><div>${esc(state.actor?.role)} · ${esc(state.actor?.actorType)}</div></div></div></section><section class="card"><h2>Session security</h2><p class="card-subtitle">Authentication uses the backend's Secure, HttpOnly session cookie. Mutating requests use the CSRF cookie/header mechanism. Session tokens are never read by this application.</p><div class="notice info" style="margin-top:16px">Profile updates and session-list/revocation endpoints are not available in the current API.</div><button class="button" style="margin-top:14px" data-action="theme">Toggle dark/light theme</button></section></div>`;
}

function runDetailPage(): string {
  const detail = state.selectedRun;
  if (!detail)
    return `${pageHeading("Execution detail", "Step-by-step status and retry information.")}${loadingOrError() || `<div class="loading-state">Loading run details…</div>`}`;
  return `${pageHeading("Execution detail", `Run ${detail.run.id}`, `<button class="button" data-action="back-history">Back to history</button>`)}<section class="card"><div class="card-header"><div><h2>Run status</h2><p class="card-subtitle">Updated ${date(detail.run.updated_at)}</p></div>${statusPill(detail.run.status)}</div>${detail.run.status === "RUNNING" || detail.run.status === "PENDING" || detail.run.status === "WAITING_APPROVAL" ? `<button class="button danger" data-cancel-run="${esc(detail.run.id)}">Cancel execution</button>` : ""}${detail.steps.length ? `<div class="table-wrap" style="margin-top:14px"><table><thead><tr><th>Step</th><th>Action</th><th>Status</th><th>Attempts</th><th>Error / output</th></tr></thead><tbody>${detail.steps.map((step) => `<tr><td>${esc(step.step_key)}</td><td>${esc(step.plugin_id)}.${esc(step.action_id)}</td><td>${statusPill(step.status)}</td><td>${esc(step.attempt_count)}</td><td>${step.error_message ? `<span style="color:var(--danger)">${esc(step.error_message)}</span>` : step.output_json ? `<details><summary>View output</summary><pre class="code-block">${esc(step.output_json)}</pre></details>` : "—"}</td></tr>`).join("")}</tbody></table></div>` : `<div class="empty-state" style="margin-top:14px"><strong>No steps recorded yet</strong><p>Queued executions may not have started.</p></div>`}</section>`;
}

function workflowHistoryPage(): string {
  const workflow = state.selectedWorkflow;
  const runs = workflowRuns;
  const actionsEnabled = true;
  return `${pageHeading(workflow?.name ?? "Workflow history", workflow ? `Created ${date(workflow.created_at)} · ${workflow.id}` : "Execution history for the selected workflow.", `<button class="button" data-action="back-workflows">Back to workflows</button>`)}${workflow ? `<section class="card" style="margin-bottom:14px"><div class="card-header"><div><h2>Definition</h2><p class="card-subtitle">Owner/admin can safely update this workflow definition.</p></div><div class="button-row"><button class="button" data-action="configure-telegram-message">Use Telegram message as input</button><button class="button primary" data-execute-workflow="${esc(workflow.id)}">Run workflow</button></div></div><pre class="code-block">${esc(prettyDefinition(workflow.definition_json))}</pre><p class="small-text">Runs execute registered plugin actions through the durable queue and approval engine.</p></section>` : ""}${loadingOrError()}<section class="card"><div class="card-header"><div><h2>Execution history</h2><p class="card-subtitle">Includes recorded retries and step-level errors in the run detail.</p></div></div>${actionsEnabled ? "" : ""}${runs.length ? runRows(runs.map((run) => ({ ...run, workflow_name: workflow?.name }))) : `<div class="empty-state"><strong>No executions recorded</strong><p>Execution history appears here when runs exist.</p></div>`}</section>`;
}

let workflowRuns: Run[] = [];

function render(): void {
  if (!root) return;
  if (!state.user) {
    root.innerHTML = `${authPage()}${toastMarkup()}`;
    return;
  }
  let content = "";
  if (state.page === "overview") content = overviewPage();
  else if (state.page === "workflows") content = workflowsPage();
  else if (state.page === "builder") content = builderPage();
  else if (state.page === "triggers") content = triggersPage();
  else if (state.page === "approvals") content = approvalsPage();
  else if (state.page === "integrations") content = integrationsPage();
  else if (state.page === "providers") content = providersPage();
  else if (state.page === "workspace") content = workspacePage();
  else if (state.page === "api-keys") content = apiKeysPage();
  else if (state.page === "account") content = accountPage();
  else if (state.page === "history") content = workflowHistoryPage();
  else if (state.page === "run-detail") content = runDetailPage();
  else content = overviewPage();
  root.innerHTML = shell(content);
}

function prettyDefinition(value: string): string {
  try {
    return JSON.stringify(JSON.parse(value), null, 2);
  } catch {
    return value;
  }
}

function readBuilder(): WorkflowDefinition {
  syncStepInputs();
  return { version: 1, steps: state.draftSteps };
}

function syncStepInputs(): void {
  const inputs = root?.querySelectorAll<
    HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement
  >("[data-step]");
  inputs?.forEach((element) => {
    const index = Number(element.dataset.step);
    const key = element.dataset.key;
    const step = state.draftSteps[index];
    if (!step || !key) return;
    if (key === "condition-enabled") {
      if (
        (element as HTMLInputElement).checked &&
        index > 0 &&
        !step.condition
      ) {
        step.condition = {
          stepId: state.draftSteps[index - 1]?.id ?? "",
          outputPath: "result",
          equals: true,
        };
      } else if (!(element as HTMLInputElement).checked) {
        delete step.condition;
      }
    } else if (key === "input") {
      try {
        const parsed: unknown = JSON.parse(element.value);
        if (
          typeof parsed === "object" &&
          parsed !== null &&
          !Array.isArray(parsed)
        )
          step.input = parsed as Record<string, unknown>;
      } catch {
        /* Reported by the validator on submit. */
      }
    } else if (key === "condition-step" && step.condition) {
      step.condition.stepId = element.value;
    } else if (key === "condition-path" && step.condition) {
      step.condition.outputPath = element.value;
    } else if (key === "condition-equals" && step.condition) {
      try {
        step.condition.equals = JSON.parse(element.value) as
          string | number | boolean | null;
      } catch {
        step.condition.equals = element.value;
      }
    } else if (key === "pluginId" || key === "actionId") {
      step[key] = element.value;
    }
  });
}

root?.addEventListener("input", (event) => {
  const target = event.target;
  if (target instanceof HTMLInputElement && target.id === "workflow-search") {
    state.workflowSearch = target.value;
    const section = target.closest(".card");
    if (section) {
      const filtered = state.workflows.filter((workflow) =>
        workflow.name.toLowerCase().includes(target.value.trim().toLowerCase()),
      );
      const table = section.querySelector(".table-wrap");
      if (table) table.outerHTML = workflowTable(filtered);
    }
  }
  if (
    target instanceof HTMLInputElement ||
    target instanceof HTMLTextAreaElement ||
    target instanceof HTMLSelectElement
  ) {
    if (
      target.dataset.step !== undefined &&
      target.dataset.key !== "condition-enabled"
    )
      syncStepInputs();
  }
});

root?.addEventListener("change", (event) => {
  const target = event.target;
  if (target instanceof HTMLSelectElement && target.id === "workspace-select") {
    state.tenantId = target.value;
    const workspace = state.workspaces.find((item) => item.id === target.value);
    state.actor =
      state.actor && workspace
        ? { ...state.actor, tenantId: target.value, role: workspace.role }
        : state.actor;
    state.workflows = [];
    state.approvals = [];
    state.apiKeys = [];
    overviewRuns = [];
    void loadPageData();
  }
  if (
    target instanceof HTMLInputElement &&
    target.dataset.key === "condition-enabled"
  ) {
    syncStepInputs();
    render();
  }
  if (
    target instanceof HTMLSelectElement &&
    target.dataset.key === "pluginId"
  ) {
    syncStepInputs();
    const index = Number(target.dataset.step);
    if (state.draftSteps[index]) state.draftSteps[index].actionId = "";
    render();
    return;
  }
  if (
    target instanceof HTMLInputElement ||
    target instanceof HTMLTextAreaElement ||
    target instanceof HTMLSelectElement
  ) {
    if (target.dataset.step !== undefined) syncStepInputs();
  }
});

root?.addEventListener("click", async (event) => {
  const target = event.target;
  if (!(target instanceof Element)) return;
  const button = target.closest<HTMLElement>(
    "[data-action], [data-page], [data-workflow], [data-execute-workflow], [data-run], [data-approval], [data-revoke-key], [data-cancel-run], [data-remove-step], [data-delete-trigger], [data-copy-trigger-id], [data-copy-trigger-url]",
  );
  if (!button) return;
  const copyTriggerId = button.dataset.copyTriggerId;
  const copyTriggerUrl = button.dataset.copyTriggerUrl;
  if (copyTriggerId || copyTriggerUrl) {
    const triggerId = copyTriggerId ?? copyTriggerUrl!;
    const value = copyTriggerUrl
      ? new URL(
          `/events/webhooks/${encodeURIComponent(triggerId)}`,
          window.location.origin,
        ).toString()
      : triggerId;
    try {
      await navigator.clipboard.writeText(value);
      showNotice(copyTriggerUrl ? "Webhook URL copied." : "Trigger ID copied.");
    } catch {
      showNotice(
        "Clipboard access was blocked. Select and copy the trigger ID shown in the table.",
        "error",
      );
    }
    return;
  }
  const deleteTriggerId = button.dataset.deleteTrigger;
  if (deleteTriggerId) {
    await deleteTrigger(deleteTriggerId);
    return;
  }
  const page = button.dataset.page;
  if (page) {
    setPage(page);
    return;
  }
  const action = button.dataset.action;
  if (action === "toggle-auth") {
    state.authMode = state.authMode === "login" ? "register" : "login";
    state.error = undefined;
    state.bootstrapFailed = false;
    render();
  } else if (action === "auth-login") {
    state.authMode = "login";
    state.page = "login";
    state.error = undefined;
    state.bootstrapFailed = false;
    render();
  } else if (action === "verify-page") {
    state.page = "verify";
    state.error = undefined;
    state.bootstrapFailed = false;
    render();
  } else if (action === "menu")
    document.querySelector(".sidebar")?.classList.toggle("open");
  else if (action === "theme") {
    const dark = document.documentElement.dataset.theme !== "dark";
    if (dark) document.documentElement.dataset.theme = "dark";
    else delete document.documentElement.dataset.theme;
    localStorage.setItem("openpilot-theme", dark ? "dark" : "light");
  } else if (action === "logout") {
    try {
      await api("/auth/logout", { method: "POST", body: {} });
    } catch (error) {
      state.error = errorMessage(error);
    }
    state.user = undefined;
    state.actor = undefined;
    state.tenantId = undefined;
    state.workspaces = [];
    state.workflows = [];
    state.approvals = [];
    state.apiKeys = [];
    state.selectedWorkflow = undefined;
    state.selectedRun = undefined;
    state.loading = false;
    state.authMode = "login";
    overviewRuns = [];
    state.page = "login";
    render();
  } else if (action === "new-workflow") {
    state.draftSteps = [newStep(1)];
    setPage("builder");
  } else if (action === "add-step") {
    syncStepInputs();
    state.draftSteps.push(newStep(state.draftSteps.length + 1));
    render();
  } else if (action === "remove-step") {
    const index = Number(button.dataset.removeStep);
    syncStepInputs();
    state.draftSteps.splice(index, 1);
    state.draftSteps.forEach((step, i) => {
      step.id = `step-${i + 1}`;
    });
    render();
  } else if (action === "configure-telegram-message") {
    await configureTelegramMessageInput();
  } else if (action === "validate-builder") {
    validateBuilder();
  } else if (action === "cancel-builder" || action === "back-workflows") {
    setPage("workflows");
  } else if (action === "back-history") {
    state.page = "history";
    state.selectedRun = undefined;
    render();
  } else if (action === "retry") {
    if (state.bootstrapFailed) void bootstrap();
    else void loadPageData();
  } else if (action === "retry-bootstrap") {
    state.error = undefined;
    state.bootstrapFailed = false;
    render();
    void bootstrap();
  }

  const executeWorkflowId = button.dataset.executeWorkflow;
  if (executeWorkflowId) await executeWorkflow(executeWorkflowId);
  const workflowId = button.dataset.workflow;
  if (workflowId) await openWorkflow(workflowId);
  const runId = button.dataset.run;
  if (runId) await openRun(runId);
  const approvalId = button.dataset.approval;
  if (approvalId && button.dataset.decision)
    await decideApproval(approvalId, button.dataset.decision);
  const keyId = button.dataset.revokeKey;
  if (keyId) await revokeKey(keyId);
  const cancelRunId = button.dataset.cancelRun;
  if (cancelRunId) await cancelRun(cancelRunId);
});

async function configureTelegramMessageInput(): Promise<void> {
  const workflow = state.selectedWorkflow;
  if (!workflow || !state.tenantId) return;
  let definition: WorkflowDefinition;
  try {
    definition = JSON.parse(workflow.definition_json) as WorkflowDefinition;
  } catch {
    showNotice("Workflow definition is not valid JSON.", "error");
    return;
  }
  const echoStep = definition.steps.find(
    (step) => step.pluginId === "utility" && step.actionId === "echo",
  );
  if (!echoStep) {
    showNotice("This workflow has no utility.echo step to configure.", "error");
    return;
  }
  echoStep.input = { ...echoStep.input, message: "{{event.message}}" };
  try {
    const response = await api<{ definition: WorkflowDefinition }>(
      `/workflows/${encodeURIComponent(workflow.id)}`,
      { method: "PUT", tenantId: state.tenantId, body: { definition } },
    );
    workflow.definition_json = JSON.stringify(response.definition);
    showNotice("Workflow now echoes the incoming Telegram message.");
    render();
  } catch (error) {
    showNotice(errorMessage(error), "error");
  }
}

function validateBuilder(): WorkflowDefinition | undefined {
  const definition = readBuilder();
  const inputErrors = Array.from(
    root?.querySelectorAll<HTMLTextAreaElement>('textarea[data-key="input"]') ??
      [],
  ).flatMap((element, index) => {
    try {
      const value: unknown = JSON.parse(element.value);
      return typeof value === "object" &&
        value !== null &&
        !Array.isArray(value)
        ? []
        : [`Input for step ${index + 1} must be a JSON object.`];
    } catch {
      return [`Input for step ${index + 1} is not valid JSON.`];
    }
  });
  const errors = [...validateWorkflowDefinition(definition), ...inputErrors];
  const container = root?.querySelector<HTMLDivElement>("#builder-validation");
  if (container)
    container.innerHTML = errors.length
      ? `<div class="notice error" role="alert"><div><strong>Fix these issues before saving</strong><ul>${errors.map((error) => `<li>${esc(error)}</li>`).join("")}</ul></div></div>`
      : `<div class="notice success" role="status">Definition shape is valid. The API will still reject unknown plugin actions during execution.</div>`;
  return errors.length ? undefined : definition;
}

async function openWorkflow(id: string): Promise<void> {
  state.page = "history";
  state.selectedWorkflow = undefined;
  workflowRuns = [];
  state.loading = true;
  render();
  try {
    const [workflowResponse, runsResponse] = await Promise.all([
      api<{ workflow: Workflow }>(`/workflows/${encodeURIComponent(id)}`, {
        tenantId: state.tenantId,
      }),
      api<{ runs: Run[] }>(`/workflows/${encodeURIComponent(id)}/runs`, {
        tenantId: state.tenantId,
      }),
    ]);
    state.selectedWorkflow = workflowResponse.workflow;
    workflowRuns = runsResponse.runs;
  } catch (error) {
    state.error = errorMessage(error);
  }
  state.loading = false;
  render();
}

async function openRun(id: string): Promise<void> {
  state.page = "run-detail";
  state.selectedRun = undefined;
  state.loading = true;
  state.error = undefined;
  render();
  try {
    const response = await api<{ run: Run; steps: RunStep[] }>(
      `/workflows/runs/${encodeURIComponent(id)}`,
      { tenantId: state.tenantId },
    );
    state.selectedRun = { run: response.run, steps: response.steps };
  } catch (error) {
    state.error = errorMessage(error);
  }
  state.loading = false;
  render();
}

async function decideApproval(id: string, decision: string): Promise<void> {
  try {
    await api(`/workflows/approvals/${encodeURIComponent(id)}/${decision}`, {
      method: "POST",
      tenantId: state.tenantId,
      body: {},
    });
    showNotice(`Approval ${decision}d.`);
    await loadPageData();
  } catch (error) {
    showNotice(errorMessage(error), "error");
  }
}

async function cancelRun(id: string): Promise<void> {
  try {
    await api(`/workflows/runs/${encodeURIComponent(id)}/cancel`, {
      method: "POST",
      tenantId: state.tenantId,
      body: {},
    });
    showNotice("Cancellation requested.");
    await openRun(id);
  } catch (error) {
    showNotice(errorMessage(error), "error");
  }
}

async function revokeKey(id: string): Promise<void> {
  if (!state.tenantId) return;
  try {
    await api(`/api-keys/${encodeURIComponent(id)}/revoke`, {
      method: "POST",
      tenantId: state.tenantId,
      body: {},
    });
    showNotice("API key revoked.");
    await loadPageData();
  } catch (error) {
    showNotice(errorMessage(error), "error");
  }
}

root?.addEventListener("submit", async (event) => {
  const form = event.target;
  if (!(form instanceof HTMLFormElement)) return;
  event.preventDefault();
  state.error = undefined;
  const data = new FormData(form);
  const value = (key: string) => String(data.get(key) ?? "");
  const action = form.dataset.form;
  try {
    if (action === "login") {
      await api("/auth/login", {
        method: "POST",
        body: { email: value("email"), password: value("password") },
      });
      state.page = "overview";
      await bootstrap();
    } else if (action === "register") {
      const result = await api<{ provider_status: string }>("/auth/register", {
        method: "POST",
        body: {
          email: value("email"),
          password: value("password"),
          displayName: value("displayName") || undefined,
        },
      });
      state.authMode = "login";
      state.page = "login";
      state.error = undefined;
      render();
      showNotice(
        `Account created. Email provider status: ${result.provider_status}. Sign in to continue.`,
        result.provider_status === "failed" ? "error" : "success",
      );
    } else if (action === "verify") {
      await api("/auth/verify-email", {
        method: "POST",
        body: { token: value("token") },
      });
      state.page = "login";
      state.error = undefined;
      render();
      showNotice("Email address verified.");
    } else if (action === "workflow-create") {
      const definition = validateBuilder();
      if (!definition) return;
      const response = await api<{ name: string }>("/workflows", {
        method: "POST",
        tenantId: state.tenantId,
        body: { name: value("name"), definition },
      });
      showNotice(`Workflow “${response.name}” created.`);
      setPage("workflows");
    } else if (action === "trigger-create") {
      const triggerType = value("triggerType");
      const body: Record<string, unknown> = {
        workflowId: value("workflowId"),
        triggerType,
      };
      if (triggerType === "webhook" || triggerType === "app_event")
        body.eventName = value("eventName");
      if (triggerType === "schedule") {
        if (value("intervalMinutes"))
          body.intervalMinutes = Number(value("intervalMinutes"));
        else if (value("runAt"))
          body.runAt = new Date(value("runAt")).toISOString();
      }
      const response = await api<{ webhookSecret?: string }>("/triggers", {
        method: "POST",
        tenantId: state.tenantId,
        body,
      });
      state.oneTimeWebhookSecret = response.webhookSecret;
      const loaded = await api<{ triggers: Trigger[] }>("/triggers", {
        tenantId: state.tenantId,
      });
      state.triggers = loaded.triggers;
      render();
      showNotice("Event trigger created.");
    } else if (action === "workspace-create") {
      await api("/workspaces", {
        method: "POST",
        body: { name: value("name") },
      });
      await loadWorkspaces();
      showNotice("Workspace created.");
      setPage("workspace");
    } else if (action === "invite") {
      const response = await api<{ invitation: { provider_status: string } }>(
        `/workspaces/${encodeURIComponent(state.tenantId ?? "")}/invitations`,
        {
          method: "POST",
          body: { email: value("email"), role: value("role") },
        },
      );
      showNotice(
        `Invitation created. Email provider status: ${response.invitation.provider_status}.`,
        response.invitation.provider_status === "failed" ? "error" : "success",
      );
    } else if (action === "key-create") {
      const scopes = data.getAll("scopes").map(String);
      if (!scopes.length) {
        showNotice("Choose at least one API key scope.", "error");
        return;
      }
      const expiry = value("expiresInDays");
      const response = await api<{ secret: string }>("/api-keys", {
        method: "POST",
        tenantId: state.tenantId,
        body: {
          name: value("name"),
          scopes,
          ...(expiry ? { expiresInDays: Number(expiry) } : {}),
        },
      });
      state.oneTimeSecret = response.secret;
      await loadPageData();
      showNotice("API key created. Copy the secret before navigating away.");
    }
  } catch (error) {
    state.error = errorMessage(error);
    render();
  }
});

root?.addEventListener("click", (event) => {
  const target = event.target;
  if (target instanceof Element && target.closest("[data-page], [data-action]"))
    return;
  if (
    target instanceof Element &&
    !target.closest(".sidebar") &&
    window.innerWidth <= 760
  ) {
    document.querySelector(".sidebar")?.classList.remove("open");
  }
});

window.addEventListener("openpilot:session-expired", () => {
  state.user = undefined;
  state.actor = undefined;
  state.tenantId = undefined;
  state.workspaces = [];
  state.workflows = [];
  state.approvals = [];
  state.apiKeys = [];
  overviewRuns = [];
  state.selectedWorkflow = undefined;
  state.selectedRun = undefined;
  state.loading = false;
  state.authMode = "login";
  state.page = "login";
  state.error = "Your session expired. Sign in again to continue.";
  render();
});

bootstrap();
