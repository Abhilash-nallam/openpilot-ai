import { type NativePlugin } from "@openpilot/plugin-sdk";
import { z } from "zod";

// Pure local actions: no external credentials, network access, or side effects.
// The durable engine handles approval pauses and resumption.
const messageSchema = z
  .object({ message: z.string().min(1).max(10000) })
  .strict();
const resultSchema = z.object({ message: z.string() }).strict();

export const utilityPlugin: NativePlugin = {
  id: "utility",
  displayName: "Workflow utilities",
  version: "1.0.0",
  description: "Local text and approval steps for workflow demonstrations.",
  permissions: [],
  actions: [
    {
      id: "echo",
      description: "Return the supplied message.",
      inputSchema: messageSchema,
      outputSchema: resultSchema,
      requiredPermissions: [],
      approvalPolicy: "never",
      async execute(input) {
        return messageSchema.parse(input);
      },
    },
    {
      id: "requestApproval",
      description:
        "Pause for an owner or admin decision, then return the message.",
      inputSchema: messageSchema,
      outputSchema: resultSchema,
      requiredPermissions: [],
      approvalPolicy: "always",
      async execute(input) {
        return messageSchema.parse(input);
      },
    },
  ],
};
