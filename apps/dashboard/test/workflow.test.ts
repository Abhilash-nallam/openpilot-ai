import { describe, expect, it } from "vitest";
import { validateWorkflowDefinition } from "../src/workflow";

const validDefinition = {
  version: 1,
  steps: [
    {
      id: "first-step",
      pluginId: "example-plugin",
      actionId: "createTask",
      input: { title: "Review" },
    },
    {
      id: "second-step",
      pluginId: "example-plugin",
      actionId: "notifyOwner",
      input: {},
      condition: {
        stepId: "first-step",
        outputPath: "result.approved",
        equals: true,
      },
    },
  ],
};

describe("sequential workflow validation", () => {
  it("accepts sequential definitions with conditions on earlier output", () => {
    expect(validateWorkflowDefinition(validDefinition)).toEqual([]);
  });

  it("rejects conditions that reference the current or a later step", () => {
    const definition = structuredClone(validDefinition);
    definition.steps[0]!.condition = {
      stepId: "first-step",
      outputPath: "result.approved",
      equals: true,
    };
    expect(validateWorkflowDefinition(definition)).toContain(
      "Condition for step 1 must reference an earlier step.",
    );
  });

  it("rejects duplicate step IDs and an empty definition", () => {
    const duplicate = structuredClone(validDefinition);
    duplicate.steps[1]!.id = duplicate.steps[0]!.id;
    expect(validateWorkflowDefinition(duplicate)).toContain(
      'Step identifier "first-step" is duplicated.',
    );
    expect(validateWorkflowDefinition({ version: 1, steps: [] })).toContain(
      "Add between 1 and 50 sequential action steps.",
    );
  });
});
