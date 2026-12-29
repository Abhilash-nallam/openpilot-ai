import { z } from "zod";

export type AuthActor = {
  tenantId: string;
  userId: string;
  role: "owner" | "admin" | "member";
  actorType: "user" | "api_key";
  scopes: readonly string[];
};

export const API_KEY_SCOPES = [
  "workflow:read",
  "workflow:execute",
  "workflow:approve",
  "api-key:manage",
] as const;

export type ApiKeyScope = (typeof API_KEY_SCOPES)[number];

export interface AuthEnv {
  readonly DB?: D1Database;
  readonly SESSION_TTL_SECONDS?: string;
  readonly RATE_LIMIT_WINDOW_SECONDS?: string;
  readonly LOGIN_MAX_ATTEMPTS?: string;
  readonly REQUIRE_EMAIL_VERIFICATION?: string;
  readonly EMAIL_PROVIDER?: string;
  readonly EMAIL_VERIFICATION_PROVIDER?: string;
  readonly EMAIL_PROVIDER_WEBHOOK_URL?: string;
  readonly APP_BASE_URL?: string;
  readonly CORS_ALLOWED_ORIGINS?: string;
  readonly COOKIE_DOMAIN?: string;
  readonly ENVIRONMENT?: string;
  readonly EMAIL_PROVIDER_WEBHOOK_SECRET?: string;
}

export function hasApiKeyScope(actor: AuthActor, scope: ApiKeyScope): boolean {
  return actor.actorType !== "api_key" || actor.scopes.includes(scope);
}

export const EmailSchema = z.string().trim().toLowerCase().email().max(254);
export const PasswordSchema = z
  .string()
  .min(12)
  .max(128)
  .regex(/[a-z]/, "Password must contain a lowercase letter.")
  .regex(/[A-Z]/, "Password must contain an uppercase letter.")
  .regex(/[0-9]/, "Password must contain a digit.");

export function randomSecret(bytes = 32): string {
  return [...crypto.getRandomValues(new Uint8Array(bytes))]
    .map((value) => value.toString(16).padStart(2, "0"))
    .join("");
}

export async function sha256(value: string): Promise<string> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(value),
  );
  return [...new Uint8Array(digest)]
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
}

export async function hashPassword(password: string): Promise<string> {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const key = await pbkdf2(password, salt);
  return `pbkdf2_sha256$100000$${toBase64(salt)}$${toBase64(key)}`;
}

export async function verifyPassword(
  password: string,
  encoded: string,
): Promise<boolean> {
  const parts = encoded.split("$");
  if (parts.length !== 4 || parts[0] !== "pbkdf2_sha256") return false;
  const iterations = Number(parts[1]);
  if (!Number.isSafeInteger(iterations) || iterations < 100_000) return false;
  const salt = fromBase64(parts[2]!);
  const expected = fromBase64(parts[3]!);
  const actual = await pbkdf2(password, salt, iterations);
  if (actual.byteLength !== expected.byteLength) return false;
  let difference = 0;
  for (let index = 0; index < actual.byteLength; index++) {
    difference |= actual[index]! ^ expected[index]!;
  }
  return difference === 0;
}

async function pbkdf2(
  password: string,
  salt: Uint8Array<ArrayBuffer>,
  iterations = 100_000,
): Promise<Uint8Array<ArrayBuffer>> {
  const material = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(password),
    "PBKDF2",
    false,
    ["deriveBits"],
  );
  const bits = await crypto.subtle.deriveBits(
    { name: "PBKDF2", salt, iterations, hash: "SHA-256" },
    material,
    256,
  );
  return new Uint8Array(bits);
}

function toBase64(value: Uint8Array): string {
  let binary = "";
  for (const byte of value) binary += String.fromCharCode(byte);
  return btoa(binary);
}

function fromBase64(value: string): Uint8Array<ArrayBuffer> {
  const binary = atob(value);
  return Uint8Array.from(binary, (character) => character.charCodeAt(0));
}

export function parseCookies(cookieHeader: string | null): Map<string, string> {
  const cookies = new Map<string, string>();
  if (!cookieHeader) return cookies;
  for (const item of cookieHeader.split(";")) {
    const [name, ...rest] = item.trim().split("=");
    if (name) cookies.set(name, rest.join("="));
  }
  return cookies;
}

export function sessionCookie(
  token: string,
  expiresAt: Date,
  env: AuthEnv,
): string {
  return cookie("openpilot_session", token, expiresAt, env);
}

export function csrfCookie(
  token: string,
  expiresAt: Date,
  env: AuthEnv,
): string {
  return cookie("openpilot_csrf", token, expiresAt, env, false);
}

export function clearSessionCookie(env: AuthEnv): string {
  return cookie("openpilot_session", "", new Date(0), env);
}

export function clearCsrfCookie(env: AuthEnv): string {
  return cookie("openpilot_csrf", "", new Date(0), env, false);
}

function cookie(
  name: string,
  value: string,
  expiresAt: Date,
  env: AuthEnv,
  httpOnly = true,
): string {
  const pieces = [
    `${name}=${encodeURIComponent(value)}`,
    "Path=/",
    `Expires=${expiresAt.toUTCString()}`,
    "Secure",
    "SameSite=Lax",
  ];
  if (httpOnly) pieces.splice(4, 0, "HttpOnly");
  if (env.COOKIE_DOMAIN) pieces.push(`Domain=${env.COOKIE_DOMAIN}`);
  return pieces.join("; ");
}

export function correlationId(request: Request): string {
  const supplied = request.headers.get("x-correlation-id");
  if (supplied && /^[A-Za-z0-9._:-]{1,128}$/.test(supplied)) {
    return supplied;
  }
  return crypto.randomUUID();
}

export function securityHeaders(response: Response): Response {
  const headers = new Headers(response.headers);
  headers.set("X-Content-Type-Options", "nosniff");
  headers.set("X-Frame-Options", "DENY");
  headers.set("Referrer-Policy", "no-referrer");
  headers.set(
    "Permissions-Policy",
    "camera=(), microphone=(), geolocation=(), payment=()",
  );
  headers.set("Cross-Origin-Opener-Policy", "same-origin");
  headers.set("Cross-Origin-Resource-Policy", "same-origin");
  headers.set(
    "Content-Security-Policy",
    "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: https://github.com https://githubusercontent.com https://github-production-user-asset-6210df.s3.amazonaws.com; font-src 'self'; connect-src 'self'; base-uri 'self'; form-action 'self'; frame-ancestors 'none'",
  );
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

export function corsHeaders(
  request: Request,
  env: AuthEnv,
): Record<string, string> {
  const origin = request.headers.get("Origin");
  const allowed = (env.CORS_ALLOWED_ORIGINS ?? "")
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);
  if (!origin || !allowed.includes(origin)) return {};
  return {
    "Access-Control-Allow-Origin": origin,
    "Access-Control-Allow-Credentials": "true",
    "Access-Control-Allow-Headers":
      "Content-Type, Authorization, X-CSRF-Token, X-Correlation-ID",
    "Access-Control-Allow-Methods": "GET, POST, PUT, PATCH, DELETE, OPTIONS",
    Vary: "Origin",
  };
}

export function validateOrigin(request: Request, env: AuthEnv): boolean {
  if (
    request.method === "GET" ||
    request.method === "HEAD" ||
    request.method === "OPTIONS"
  ) {
    return true;
  }
  const origin = request.headers.get("Origin");
  if (!origin) return true;
  if (origin === new URL(request.url).origin) return true;
  const allowed = (env.CORS_ALLOWED_ORIGINS ?? "")
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);
  return allowed.includes(origin);
}

export async function audit(
  env: AuthEnv,
  input: {
    tenantId?: string;
    userId?: string;
    actorType: "user" | "api_key" | "system";
    action: string;
    resourceType: string;
    resourceId?: string;
    requestId?: string;
    outcome: "success" | "failure";
    details?: Record<string, unknown>;
    ipHash?: string;
  },
): Promise<void> {
  if (!env.DB) return;
  await env.DB.prepare(
    `INSERT INTO audit_events
      (id, tenant_id, user_id, actor_type, action, resource_type, resource_id,
       request_id, outcome, details_json, ip_hash)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  )
    .bind(
      crypto.randomUUID(),
      input.tenantId ?? null,
      input.userId ?? null,
      input.actorType,
      input.action,
      input.resourceType,
      input.resourceId ?? null,
      input.requestId ?? null,
      input.outcome,
      JSON.stringify(input.details ?? {}),
      input.ipHash ?? null,
    )
    .run();
}
