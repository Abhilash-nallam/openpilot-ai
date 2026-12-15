import { describe, expect, it, vi } from "vitest";
import {
  GeminiProvider,
  OpenAiCompatibleProvider,
  ProviderRequestError,
  WorkersAiProvider,
} from "../src/index";

describe("LLM providers", () => {
  it("uses the OpenAI-compatible contract and returns usage metadata", async () => {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(
      Response.json({
        choices: [{ message: { content: '{"ok":true}' } }],
        usage: { prompt_tokens: 7, completion_tokens: 3 },
      }),
    );
    const provider = new OpenAiCompatibleProvider({
      id: "groq",
      baseUrl: "https://api.example.test/v1/",
      model: "test-model",
      apiKey: "test-key",
      fetcher,
    });

    const result = await provider.generate({
      input: "hello",
      instructions: "return json",
      signal: AbortSignal.timeout(1000),
    });

    expect(result).toEqual({
      content: '{"ok":true}',
      inputTokens: 7,
      outputTokens: 3,
    });
    expect(fetcher).toHaveBeenCalledWith(
      "https://api.example.test/v1/chat/completions",
      expect.objectContaining({
        method: "POST",
        headers: expect.any(Headers),
      }),
    );
    const requestHeaders = fetcher.mock.calls[0]?.[1]?.headers;
    expect(new Headers(requestHeaders).get("authorization")).toBe(
      "Bearer test-key",
    );
  });

  it("does not include response bodies or credentials in HTTP errors", async () => {
    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValue(
        new Response("secret error response", { status: 429 }),
      );
    const provider = new OpenAiCompatibleProvider({
      id: "cerebras",
      baseUrl: "https://api.example.test/v1",
      model: "test-model",
      apiKey: "sensitive-key",
      fetcher,
    });

    await expect(
      provider.generate({
        input: "hello",
        instructions: "return json",
        signal: AbortSignal.timeout(1000),
      }),
    ).rejects.toMatchObject({
      name: "ProviderRequestError",
      providerId: "cerebras",
      message: "Provider request failed with status 429.",
    } satisfies Partial<ProviderRequestError>);
  });

  it("parses Gemini JSON responses", async () => {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(
      Response.json({
        candidates: [{ content: { parts: [{ text: '{"valid":true}' }] } }],
        usageMetadata: {
          promptTokenCount: 11,
          candidatesTokenCount: 5,
        },
      }),
    );
    const provider = new GeminiProvider({
      model: "gemini-test",
      apiKey: "test-key",
      fetcher,
    });

    await expect(
      provider.generate({
        input: "hello",
        instructions: "return json",
        signal: AbortSignal.timeout(1000),
      }),
    ).resolves.toEqual({
      content: '{"valid":true}',
      inputTokens: 11,
      outputTokens: 5,
    });
    expect(String(fetcher.mock.calls[0]?.[0])).not.toContain("test-key");
    expect(
      new Headers(fetcher.mock.calls[0]?.[1]?.headers).get("x-goog-api-key"),
    ).toBe("test-key");
  });

  it("accepts Workers AI bindings without exposing the binding to consumers", async () => {
    const run = vi.fn().mockResolvedValue({
      response: '{"intent":"unknown"}',
    });
    const provider = new WorkersAiProvider({ run }, "@cf/test/model");

    await expect(
      provider.generate({
        input: "hello",
        instructions: "return json",
        signal: AbortSignal.timeout(1000),
      }),
    ).resolves.toEqual({ content: '{"intent":"unknown"}' });
    expect(run).toHaveBeenCalledWith(
      "@cf/test/model",
      expect.objectContaining({
        messages: [
          { role: "system", content: "return json" },
          { role: "user", content: "hello" },
        ],
      }),
    );
  });
});
