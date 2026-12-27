export interface ApiOptions {
  method?: "GET" | "POST" | "PUT" | "DELETE";
  tenantId?: string;
  body?: unknown;
  timeoutMs?: number;
}

const REQUEST_TIMEOUT_MS = 8_000;
const GET_RETRY_DELAY_MS = 250;

export class ApiError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string) {
    super(code);
    this.name = "ApiError";
    this.status = status;
    this.code = code;
  }
}

function readCookie(name: string): string | undefined {
  const prefix = `${name}=`;
  const entry = document.cookie
    .split(";")
    .map((item) => item.trim())
    .find((item) => item.startsWith(prefix));
  if (!entry) return undefined;
  try {
    return decodeURIComponent(entry.slice(prefix.length));
  } catch {
    return undefined;
  }
}

export async function api<T>(
  path: string,
  options: ApiOptions = {},
): Promise<T> {
  const method = options.method ?? "GET";
  const headers = new Headers();
  if (options.body !== undefined)
    headers.set("Content-Type", "application/json");
  if (options.tenantId) headers.set("X-Tenant-ID", options.tenantId);
  if (method !== "GET") {
    const csrfToken = readCookie("openpilot_csrf");
    if (csrfToken) headers.set("X-CSRF-Token", csrfToken);
  }

  const timeoutMs = options.timeoutMs ?? REQUEST_TIMEOUT_MS;
  let attempt = 0;
  while (true) {
    let timedOut = false;
    const controller = new AbortController();
    const timeout = globalThis.setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, timeoutMs);

    try {
      const response = await fetch(path, {
        method,
        headers,
        credentials: "same-origin",
        signal: controller.signal,
        ...(options.body === undefined
          ? {}
          : { body: JSON.stringify(options.body) }),
      });
      const text = await response.text();
      let payload: unknown = {};
      if (text) {
        try {
          payload = JSON.parse(text);
        } catch {
          payload = { error: "invalid_server_response" };
        }
      }
      if (!response.ok) {
        const code =
          typeof payload === "object" &&
          payload !== null &&
          "error" in payload &&
          typeof payload.error === "string"
            ? payload.error
            : "request_failed";
        if (
          response.status === 401 &&
          path !== "/auth/me" &&
          path !== "/auth/login" &&
          path !== "/auth/logout"
        ) {
          window.dispatchEvent(new Event("openpilot:session-expired"));
        }
        throw new ApiError(response.status, code);
      }
      return payload as T;
    } catch (error) {
      const normalizedError = timedOut
        ? new ApiError(0, "request_timeout")
        : error instanceof TypeError
          ? new ApiError(0, "network_error")
          : error;
      const retryable =
        normalizedError instanceof ApiError &&
        (normalizedError.status === 0 ||
          normalizedError.status === 429 ||
          normalizedError.status >= 500);
      if (method === "GET" && retryable && attempt === 0) {
        attempt++;
        await new Promise((resolve) =>
          globalThis.setTimeout(resolve, GET_RETRY_DELAY_MS),
        );
        continue;
      }
      throw normalizedError;
    } finally {
      globalThis.clearTimeout(timeout);
    }
  }
}
