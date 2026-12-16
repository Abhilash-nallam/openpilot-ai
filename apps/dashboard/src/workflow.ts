export interface WorkflowCondition {
  stepId: string;
  outputPath: string;
  equals: string | number | boolean | null;
}

export interface WorkflowStepDefinition {
  id: string;
  pluginId: string;
  actionId: string;
  input: Record<string, unknown>;
  condition?: WorkflowCondition;
}

export interface WorkflowDefinition {
  version: 1;
  steps: WorkflowStepDefinition[];
}

const stepIdPattern = /^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/;
const pluginIdPattern = /^[a-z][a-z0-9-]{1,63}$/;
const actionIdPattern = /^[a-z][a-zA-Z0-9]{1,63}$/;
const outputPathPattern = /^[A-Za-z_][A-Za-z0-9_.]*$/;

export function validateWorkflowDefinition(value: unknown): string[] {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return ["Workflow definition must be an object."];
  }
  const definition = value as Record<string, unknown>;
  if (definition.version !== 1) return ["Workflow version must be 1."];
  if (
    !Array.isArray(definition.steps) ||
    definition.steps.length < 1 ||
    definition.steps.length > 50
  ) {
    return ["Add between 1 and 50 sequential action steps."];
  }

  const errors: string[] = [];
  const precedingSteps = new Set<string>();
  definition.steps.forEach((value, index) => {
    if (typeof value !== "object" || value === null || Array.isArray(value)) {
      errors.push(`Step ${index + 1} must be an object.`);
      return;
    }
    const step = value as Record<string, unknown>;
    if (typeof step.id !== "string" || !stepIdPattern.test(step.id)) {
      errors.push(`Step ${index + 1} needs a valid identifier.`);
    } else if (precedingSteps.has(step.id)) {
      errors.push(`Step identifier "${step.id}" is duplicated.`);
    }
    if (
      typeof step.pluginId !== "string" ||
      !pluginIdPattern.test(step.pluginId)
    ) {
      errors.push(`Step ${index + 1} needs a valid plugin identifier.`);
    }
    if (
      typeof step.actionId !== "string" ||
      !actionIdPattern.test(step.actionId)
    ) {
      errors.push(`Step ${index + 1} needs a valid action identifier.`);
    }
    if (
      typeof step.input !== "object" ||
      step.input === null ||
      Array.isArray(step.input)
    ) {
      errors.push(`Input for step ${index + 1} must be a JSON object.`);
    }
    if (step.condition !== undefined) {
      const condition = step.condition;
      if (
        typeof condition !== "object" ||
        condition === null ||
        Array.isArray(condition)
      ) {
        errors.push(`Condition for step ${index + 1} must be an object.`);
      } else {
        const candidate = condition as Record<string, unknown>;
        if (
          typeof candidate.stepId !== "string" ||
          !precedingSteps.has(candidate.stepId)
        ) {
          errors.push(
            `Condition for step ${index + 1} must reference an earlier step.`,
          );
        }
        if (
          typeof candidate.outputPath !== "string" ||
          !outputPathPattern.test(candidate.outputPath)
        ) {
          errors.push(
            `Condition for step ${index + 1} needs a valid output path.`,
          );
        }
        const equals = candidate.equals;
        if (
          equals !== null &&
          !["string", "number", "boolean"].includes(typeof equals)
        ) {
          errors.push(
            `Condition for step ${index + 1} needs a simple comparison value.`,
          );
        }
      }
    }
    if (typeof step.id === "string") precedingSteps.add(step.id);
  });
  return errors;
}
