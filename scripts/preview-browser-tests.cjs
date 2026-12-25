const assert = require("node:assert/strict");
const { randomUUID } = require("node:crypto");
const { chromium } = require("playwright");

const baseUrl = process.env.PREVIEW_URL;
if (
  !baseUrl ||
  !/^https:\/\/openpilot-ai-preview\.[a-z0-9-]+\.workers\.dev$/.test(baseUrl)
) {
  throw new Error(
    "PREVIEW_URL is missing or is not the isolated preview Worker.",
  );
}

async function main() {
  const browser = await chromium.launch({ headless: true });
  const page = await browser.newPage({
    viewport: { width: 1440, height: 1000 },
  });
  const accountEmail = `preview-${randomUUID()}@example.test`;
  const accountPassword = `T${randomUUID()}a9!`;
  const workspaceName = `Preview ${randomUUID().slice(0, 8)}`;
  const workflowName = `Browser check ${randomUUID().slice(0, 8)}`;
  const diagnostics = { consoleErrors: [], failedRequests: [] };
  const safeText = (value) =>
    value
      .replace(/https?:\/\/[^\s"'<>]+/g, (url) => {
        try {
          const parsed = new URL(url);
          return `${parsed.origin}${parsed.pathname.replace(/\/[^/]{40,}/g, "/:redacted")}`;
        } catch {
          return "[url]";
        }
      })
      .replace(
        /\b(?:bearer|password|token|secret|authorization)\s*[:=]\s*\S+/gi,
        "[redacted]",
      )
      .replace(/\bop_[A-Za-z0-9_-]+\b/g, "[redacted-key]")
      .replace(
        /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g,
        "[redacted-email]",
      )
      .slice(0, 400);
  const safePath = (requestUrl) => {
    const url = new URL(requestUrl);
    return url.pathname.replace(/\/[^/]{40,}/g, "/:redacted");
  };
  const selectPage = async (name) => {
    if ((await page.evaluate(() => window.innerWidth)) <= 600) {
      if (!(await page.locator(".sidebar.open").count())) {
        await page.getByRole("button", { name: "Open navigation" }).click();
      }
      await page.locator(".sidebar.open").waitFor();
    }
    await page.getByRole("button", { name, exact: true }).click();
  };

  try {
    page.on("console", (message) => {
      if (message.type() === "error") {
        diagnostics.consoleErrors.push(safeText(message.text()));
      }
    });
    page.on("pageerror", (error) => {
      diagnostics.consoleErrors.push(safeText(error.message));
    });
    page.on("requestfailed", (request) => {
      diagnostics.failedRequests.push({
        method: request.method(),
        path: safePath(request.url()),
        error: safeText(request.failure()?.errorText ?? "request failed"),
      });
    });
    page.on("response", (response) => {
      if (response.status() >= 400) {
        diagnostics.failedRequests.push({
          method: response.request().method(),
          path: safePath(response.url()),
          status: response.status(),
        });
      }
    });

    let authMeFailures = 0;
    await page.route(
      (url) =>
        url.pathname === "/auth/me" && url.origin === new URL(baseUrl).origin,
      async (route) => {
        authMeFailures++;
        if (authMeFailures <= 2) {
          await route.fulfill({
            status: 503,
            contentType: "application/json",
            body: JSON.stringify({ error: "database_unavailable" }),
          });
        } else {
          await route.continue();
        }
      },
    );
    const response = await page.goto(baseUrl, { waitUntil: "networkidle" });
    if (!response?.ok()) {
      throw new Error(
        `Preview page request failed with HTTP ${response?.status() ?? "no response"}.`,
      );
    }
    try {
      await page
        .getByRole("heading", { name: "Welcome back", exact: true })
        .waitFor();
    } catch {
      const pageState = await page.evaluate(() => ({
        url: location.href,
        title: document.title,
        text: document.body.innerText.slice(0, 400),
      }));
      throw new Error(
        `Preview page did not show the sign-in screen: ${JSON.stringify(pageState)}`,
      );
    }
    await page
      .getByText("The service is temporarily unavailable.", { exact: false })
      .waitFor();
    console.log("Browser checkpoint: waiting for auth bootstrap retry.");
    const bootstrapRetry = page.waitForResponse((retryResponse) => {
      const url = new URL(retryResponse.url());
      return (
        url.pathname === "/auth/me" && url.origin === new URL(baseUrl).origin
      );
    });
    await page.getByRole("button", { name: "Retry connection" }).click();
    await page
      .getByRole("button", { name: "Retry connection" })
      .waitFor({ state: "detached" });
    console.log("Browser checkpoint: auth retry response received.");
    assert.equal(
      (await bootstrapRetry).status(),
      401,
      "A retry without a session should resolve to the unauthenticated state.",
    );
    await page.locator(".notice.error").waitFor({ state: "detached" });
    await page
      .getByRole("heading", { name: "Welcome back", exact: true })
      .waitFor();
    await page.unrouteAll();
    assert.equal(
      await page.title(),
      "OpenPilot AI",
      "Dashboard document title should be present.",
    );

    await page.locator('[data-action="toggle-auth"]').click();
    await page.getByLabel("Name (optional)").fill("Preview browser test");
    await page.getByLabel("Email").fill(accountEmail);
    await page.getByLabel("Password").fill(accountPassword);
    await page.getByRole("button", { name: "Create account" }).click();
    await page.getByText("Account created.", { exact: false }).waitFor();

    await page.getByLabel("Email").fill(accountEmail);
    await page.getByLabel("Password").fill(accountPassword);
    await page.getByRole("button", { name: "Sign in" }).click();
    await page
      .getByRole("heading", { name: "Overview", exact: true })
      .waitFor();
    await page.locator("#workspace-select").waitFor();

    const desktopWidth = await page.evaluate(
      () => document.documentElement.scrollWidth,
    );
    assert.ok(
      desktopWidth <= 1440,
      "Dashboard should not overflow horizontally at desktop width.",
    );
    await page.setViewportSize({ width: 390, height: 844 });
    const mobileWidth = await page.evaluate(
      () => document.documentElement.scrollWidth,
    );
    assert.ok(
      mobileWidth <= 390,
      "Dashboard should not overflow horizontally at mobile width.",
    );
    await page.getByRole("button", { name: "Open navigation" }).click();
    assert.ok(
      await page.locator(".sidebar.open").count(),
      "Mobile navigation should open.",
    );
    const mobileWorkspaceNav = page.locator(
      '.sidebar.open [data-page="workspace"]',
    );
    await mobileWorkspaceNav.waitFor({ state: "visible" });
    await mobileWorkspaceNav.evaluate((button) => button.click());
    await page
      .getByRole("heading", { name: "Workspace", exact: true })
      .waitFor();
    await page.getByLabel("Create a shared workspace").fill(workspaceName);
    await page.getByRole("button", { name: "Create workspace" }).click();
    const workspaceOutcome = await Promise.race([
      page
        .getByText("Workspace created.", { exact: true })
        .waitFor()
        .then(() => "success"),
      page
        .locator(".notice.error")
        .waitFor()
        .then(() => "error"),
    ]);
    if (workspaceOutcome === "error") {
      const errorText = await page.locator(".notice.error").allTextContents();
      throw new Error(
        `Workspace creation failed: ${safeText(errorText.join(" | "))}`,
      );
    }

    const workspaceOption = page.locator("#workspace-select option").filter({
      hasText: workspaceName,
    });
    const workspaceId = await workspaceOption.getAttribute("value");
    assert.ok(workspaceId, "Created workspace should be selectable.");
    await page.locator("#workspace-select").selectOption(workspaceId);
    await selectPage("Workflows");
    await page
      .getByRole("heading", { name: "Workflows", exact: true })
      .waitFor();
    await page.getByText("No workflows yet").waitFor();
    await page.setViewportSize({ width: 1440, height: 1000 });

    await page.locator('.page-heading [data-action="new-workflow"]').click();
    await page
      .getByRole("heading", { name: "Workflow builder", exact: true })
      .waitFor();
    const pluginSelect = page.getByLabel("Plugin", { exact: true });
    await pluginSelect
      .locator('option[value="utility"]')
      .waitFor({ state: "attached" });
    await pluginSelect.selectOption("utility");
    const actionSelect = page.getByLabel("Action", { exact: true });
    await actionSelect
      .locator('option[value="echo"]')
      .waitFor({ state: "attached" });
    await actionSelect.selectOption("echo");
    await page.getByLabel("Workflow name").fill(workflowName);
    await page
      .getByLabel("Action input (JSON object)")
      .fill(JSON.stringify({ message: "preview browser test" }));
    await page.getByRole("button", { name: "Validate definition" }).click();
    await page
      .locator("#builder-validation .notice.success")
      .waitFor({ timeout: 5000 });
    await page.getByRole("button", { name: "Save workflow" }).click();
    const workflowOutcome = await Promise.race([
      page
        .getByRole("heading", { name: "Workflows", exact: true })
        .waitFor()
        .then(() => "success"),
      page
        .locator(".notice.error")
        .waitFor()
        .then(() => "error"),
      new Promise((resolve) => setTimeout(() => resolve("timeout"), 5000)),
    ]);
    if (workflowOutcome === "error") {
      const errorText = await page.locator(".notice.error").allTextContents();
      throw new Error(
        `Workflow creation failed: ${safeText(errorText.join(" | "))}`,
      );
    }
    if (workflowOutcome === "timeout") {
      const formState = await page
        .locator('form[data-form="workflow-create"]')
        .evaluate((form) => ({
          valid: form.checkValidity(),
          invalidFields: Array.from(form.querySelectorAll(":invalid")).map(
            (field) => ({
              name: field.getAttribute("name"),
              id: field.id,
              value: field.value,
            }),
          ),
        }));
      const pageText = await page.locator("body").innerText();
      throw new Error(
        `Workflow save did not navigate: ${JSON.stringify({
          formState,
          pageText: safeText(pageText),
        })}`,
      );
    }
    await page.getByText(workflowName, { exact: true }).waitFor();
    await page.getByRole("button", { name: workflowName }).click();
    await page
      .getByRole("heading", { name: workflowName, exact: true })
      .waitFor();
    assert.ok(
      await page.getByRole("button", { name: "Run workflow" }).isEnabled(),
      "Run should be enabled for the registered utility.echo action.",
    );
    await page.getByText("No executions recorded").waitFor();
    const executionResponsePromise = page.waitForResponse(
      (response) =>
        response.request().method() === "POST" &&
        response.url().includes("/workflows/") &&
        response.url().endsWith("/execute"),
    );
    await page.getByRole("button", { name: "Run workflow" }).click();
    const executionResponse = await executionResponsePromise;
    const executionPayload = await executionResponse.json().catch(() => ({}));
    assert.ok(
      executionResponse.ok(),
      `Workflow execution request failed (${executionResponse.status()}): ${JSON.stringify(
        executionPayload,
      )}`,
    );
    assert.ok(
      typeof executionPayload.id === "string" && executionPayload.id.length > 0,
      "The execution endpoint should return a run ID.",
    );
    await page
      .getByRole("status")
      .filter({ hasText: "Workflow queued." })
      .waitFor({ state: "visible", timeout: 3000 })
      .catch(() => {
        // The dashboard toast is transient; the execution response is authoritative.
      });

    let executionCompleted = false;
    for (let attempt = 0; attempt < 15; attempt += 1) {
      await page.waitForTimeout(1000);
      await selectPage("Workflows");
      await page.getByRole("button", { name: workflowName }).click();
      try {
        await page.getByText("completed", { exact: true }).first().waitFor({
          timeout: 2000,
        });
        executionCompleted = true;
        break;
      } catch {
        // The queue consumer may still be processing the workflow.
      }
    }
    assert.ok(
      executionCompleted,
      "The utility.echo workflow should complete through the preview Queue.",
    );
    await page.getByText("preview browser test", { exact: false }).waitFor();

    await selectPage("Approvals");
    await page
      .getByRole("heading", { name: "Approvals", exact: true })
      .waitFor();
    await page.getByText("No pending approvals").waitFor();

    await selectPage("API keys");
    await page
      .getByRole("heading", { name: "API keys", exact: true })
      .waitFor();
    await page.getByLabel("Key name").fill("preview browser test");
    await page.getByLabel("workflow:read").check();
    assert.equal(
      await page
        .locator('form[data-form="key-create"] input[name="scopes"]:checked')
        .count(),
      1,
      "The selected API key scope should be submitted.",
    );
    console.log("Browser checkpoint: waiting for API key creation response.");
    const keyCreationResponse = page.waitForResponse(
      (keyResponse) => {
        const url = new URL(keyResponse.url());
        return (
          keyResponse.request().method() === "POST" &&
          url.pathname === "/api-keys" &&
          url.origin === new URL(baseUrl).origin
        );
      },
      { timeout: 10000 },
    );
    await page.getByRole("button", { name: "Create API key" }).click();
    const createdKeyResponse = await keyCreationResponse;
    assert.equal(
      createdKeyResponse.status(),
      201,
      `API key creation should succeed (HTTP ${createdKeyResponse.status()}).`,
    );
    await page
      .locator(".key-secret")
      .waitFor({ timeout: 5000 })
      .catch(async () => {
        const notices = await page
          .locator('[role="alert"], .toast')
          .allTextContents();
        throw new Error(
          `Created API key response was not rendered (notices: ${safeText(notices.join(" | "))}).`,
        );
      });
    const oneTimeSecret = await page.locator(".key-secret").textContent();
    if (!oneTimeSecret || !oneTimeSecret.startsWith("op_")) {
      throw new Error("API key creation did not show a one-time secret.");
    }
    await page.locator("[data-revoke-key]").click();
    await page.getByText("API key revoked.", { exact: true }).waitFor();
    await page.getByText("Revoked", { exact: true }).waitFor();

    await page.route(
      (url) =>
        url.pathname === "/workflows" && url.origin === new URL(baseUrl).origin,
      async (route) => {
        await new Promise((resolve) => setTimeout(resolve, 500));
        await route.continue();
      },
    );
    await selectPage("Workflows");
    await page.getByText("Loading workspace data…").waitFor();
    console.log("Browser checkpoint: waiting for delayed workflows response.");
    await page.waitForResponse((response) => {
      const url = new URL(response.url());
      return (
        url.pathname === "/workflows" && url.origin === new URL(baseUrl).origin
      );
    });
    await page.unrouteAll();
    await page.route(
      (url) =>
        url.pathname === "/workflows" && url.origin === new URL(baseUrl).origin,
      (route) =>
        route.fulfill({
          status: 503,
          contentType: "application/json",
          body: JSON.stringify({ error: "preview_test_unavailable" }),
        }),
    );
    await selectPage("Overview");
    await selectPage("Workflows");
    await page.getByText("Could not load this view").waitFor();
    await page.unrouteAll();

    await page.getByRole("button", { name: "Sign out" }).click();
    await page
      .getByRole("heading", { name: "Welcome back", exact: true })
      .waitFor();
    await page.getByLabel("Email").fill(accountEmail);
    await page.getByLabel("Password").fill(accountPassword);
    await page.getByRole("button", { name: "Sign in" }).click();
    await page
      .getByRole("heading", { name: "Overview", exact: true })
      .waitFor();
    await page.route(
      (url) =>
        url.pathname === "/workflows" && url.origin === new URL(baseUrl).origin,
      (route) =>
        route.fulfill({
          status: 401,
          contentType: "application/json",
          body: JSON.stringify({ error: "unauthorized" }),
        }),
    );
    await selectPage("Workflows");
    await page
      .getByRole("heading", { name: "Welcome back", exact: true })
      .waitFor();
    await page.getByText("Your session has ended.", { exact: false }).waitFor();
  } finally {
    console.log(`Browser diagnostics: ${JSON.stringify(diagnostics)}`);
    await browser.close();
  }
}

main().catch((error) => {
  console.error(
    error instanceof Error ? error.message : "Browser test failed.",
  );
  process.exitCode = 1;
});
