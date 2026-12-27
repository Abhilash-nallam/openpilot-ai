import { z } from "zod";

const PluginIdSchema = z.string().regex(/^[a-z][a-z0-9-]{1,63}$/);
const ActionIdSchema = z.string().regex(/^[a-z][a-zA-Z0-9]{1,63}$/);
const PermissionSchema = z.string().regex(/^[a-z][a-z0-9:._-]{1,127}$/);

export interface ActionExecutionContext {
  readonly tenantId: string;
  readonly userId: string;
  readonly requestId: string;
  readonly idempotencyKey: string;
  readonly signal: AbortSignal;
  readonly runtime?: Readonly<Record<string, unknown>>;
}

export interface NativeAction {
  readonly id: string;
  readonly description: string;
  readonly inputSchema: z.ZodType;
  readonly outputSchema: z.ZodType;
  readonly requiredPermissions: readonly string[];
  readonly approvalPolicy: "never" | "always";
  execute(input: unknown, context: ActionExecutionContext): Promise<unknown>;
}

export interface NativePlugin {
  readonly id: string;
  readonly displayName: string;
  readonly version: string;
  readonly description: string;
  readonly permissions: readonly string[];
  readonly actions: readonly NativeAction[];
}

export interface RegisteredAction {
  readonly plugin: NativePlugin;
  readonly action: NativeAction;
}

export class PluginRegistry {
  private readonly plugins = new Map<string, NativePlugin>();
  private readonly actions = new Map<string, RegisteredAction>();

  register(plugin: NativePlugin): void {
    const parsedId = PluginIdSchema.safeParse(plugin.id);
    if (!parsedId.success) {
      throw new Error("Plugin ID must be a lowercase, URL-safe identifier.");
    }
    if (this.plugins.has(plugin.id)) {
      throw new Error(`Plugin "${plugin.id}" is already registered.`);
    }
    if (!plugin.displayName.trim() || !plugin.version.trim()) {
      throw new Error("Plugin display name and version are required.");
    }

    const declaredPermissions = new Set<string>();
    for (const permission of plugin.permissions) {
      if (!PermissionSchema.safeParse(permission).success) {
        throw new Error(
          `Plugin "${plugin.id}" declares an invalid permission.`,
        );
      }
      if (declaredPermissions.has(permission)) {
        throw new Error(
          `Plugin "${plugin.id}" declares a duplicate permission.`,
        );
      }
      declaredPermissions.add(permission);
    }

    const actionIds = new Set<string>();
    for (const action of plugin.actions) {
      if (!ActionIdSchema.safeParse(action.id).success) {
        throw new Error(`Plugin "${plugin.id}" declares an invalid action ID.`);
      }
      if (
        actionIds.has(action.id) ||
        this.actions.has(actionKey(plugin.id, action.id))
      ) {
        throw new Error(
          `Action "${plugin.id}.${action.id}" is already registered.`,
        );
      }
      actionIds.add(action.id);

      for (const permission of action.requiredPermissions) {
        if (!declaredPermissions.has(permission)) {
          throw new Error(
            `Action "${plugin.id}.${action.id}" requires an undeclared permission.`,
          );
        }
      }
    }

    this.plugins.set(plugin.id, plugin);
    for (const action of plugin.actions) {
      this.actions.set(actionKey(plugin.id, action.id), { plugin, action });
    }
  }

  getPlugin(pluginId: string): NativePlugin | undefined {
    return this.plugins.get(pluginId);
  }

  getAction(pluginId: string, actionId: string): RegisteredAction | undefined {
    return this.actions.get(actionKey(pluginId, actionId));
  }

  listPlugins(): readonly NativePlugin[] {
    return [...this.plugins.values()];
  }
}

export function actionKey(pluginId: string, actionId: string): string {
  return `${pluginId}.${actionId}`;
}

export async function executeNativeAction(
  action: NativeAction,
  input: unknown,
  context: ActionExecutionContext,
): Promise<unknown> {
  const parsedInput = action.inputSchema.parse(input);
  const output = await action.execute(parsedInput, context);
  return sanitizeOutput(action.outputSchema.parse(output));
}

function sanitizeOutput(value: unknown): unknown {
  const state = { seen: new WeakSet<object>(), nodes: 0 };
  return sanitizeOutputValue(value, state, 0);
}

function sanitizeOutputValue(
  value: unknown,
  state: { seen: WeakSet<object>; nodes: number },
  depth: number,
): unknown {
  state.nodes += 1;
  if (state.nodes > 10_000 || depth > 16) {
    throw new Error("Action output exceeds supported limits.");
  }
  if (
    value === null ||
    typeof value === "boolean" ||
    (typeof value === "number" && Number.isFinite(value))
  ) {
    return value;
  }
  if (typeof value === "string") {
    if (value.length > 100_000) {
      throw new Error("Action output exceeds supported limits.");
    }
    return value;
  }
  if (Array.isArray(value)) {
    if (state.seen.has(value)) {
      throw new Error("Action output contains a circular reference.");
    }
    state.seen.add(value);
    const result = value.map((item) =>
      sanitizeOutputValue(item, state, depth + 1),
    );
    state.seen.delete(value);
    return result;
  }
  if (typeof value !== "object" || value === null) {
    throw new Error("Action output must contain JSON-compatible values.");
  }
  if (state.seen.has(value)) {
    throw new Error("Action output contains a circular reference.");
  }

  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) {
    throw new Error("Action output must contain plain objects.");
  }

  state.seen.add(value);
  const sanitized: Record<string, unknown> = {};
  for (const [key, nestedValue] of Object.entries(value)) {
    sanitized[key] =
      /token|secret|password|authorization|api[_-]?key|credential/i.test(key)
        ? "[REDACTED]"
        : sanitizeOutputValue(nestedValue, state, depth + 1);
  }
  state.seen.delete(value);
  return sanitized;
}
