import { z } from "zod";

const PluginIdSchema = z.string().regex(/^[a-z][a-z0-9-]{1,63}$/);
const ActionIdSchema = z.string().regex(/^[a-z][a-zA-Z0-9]{1,63}$/);
const PermissionSchema = z.string().regex(/^[a-z][a-z0-9:._-]{1,127}$/);

export interface ActionExecutionContext {
  readonly tenantId: string;
  readonly userId: string;
  readonly requestId: string;
  readonly signal: AbortSignal;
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
