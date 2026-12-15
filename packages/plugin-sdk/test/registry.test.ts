import { describe, expect, it, vi } from "vitest";
import { PluginRegistry, type NativePlugin } from "../src/index";
import { z } from "zod";

function createPlugin(id = "sample-plugin"): NativePlugin {
  return {
    id,
    displayName: "Sample",
    version: "1.0.0",
    description: "Test plugin",
    permissions: ["sample:read"],
    actions: [
      {
        id: "readItem",
        description: "Read a sample item",
        inputSchema: z.object({ id: z.string() }).strict(),
        outputSchema: z.object({ name: z.string() }).strict(),
        requiredPermissions: ["sample:read"],
        approvalPolicy: "never",
        execute: vi.fn().mockResolvedValue({ name: "item" }),
      },
    ],
  };
}

describe("PluginRegistry", () => {
  it("registers plugins and indexes their actions", () => {
    const registry = new PluginRegistry();
    const plugin = createPlugin();

    registry.register(plugin);

    expect(registry.getPlugin(plugin.id)).toBe(plugin);
    expect(registry.getAction(plugin.id, "readItem")?.action).toBe(
      plugin.actions[0],
    );
    expect(registry.listPlugins()).toEqual([plugin]);
  });

  it("rejects duplicate plugin identifiers", () => {
    const registry = new PluginRegistry();
    registry.register(createPlugin());

    expect(() => registry.register(createPlugin())).toThrow(
      'Plugin "sample-plugin" is already registered.',
    );
  });

  it("rejects actions requiring permissions not declared by the plugin", () => {
    const registry = new PluginRegistry();
    const plugin = createPlugin();
    const invalid = {
      ...plugin,
      actions: [
        {
          ...plugin.actions[0]!,
          requiredPermissions: ["sample:write"],
        },
      ],
    };

    expect(() => registry.register(invalid)).toThrow(
      "requires an undeclared permission",
    );
    expect(registry.getPlugin(plugin.id)).toBeUndefined();
  });
});
