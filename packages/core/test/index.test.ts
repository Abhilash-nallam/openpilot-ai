import { describe, expect, it } from "vitest";
import { healthResponse, projectName } from "../src/index";

describe("core package", () => {
  it("exports the project identity and health response contract", () => {
    expect(projectName).toBe("OpenPilot AI");
    expect(healthResponse).toEqual({
      status: "ok",
      service: "openpilot-api",
    });
  });
});
