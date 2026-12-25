export interface ProviderRequest {
  readonly input: string;
  readonly instructions: string;
  readonly signal: AbortSignal;
}

export interface ProviderResult {
  readonly content: string;
  readonly inputTokens?: number;
  readonly outputTokens?: number;
}

export interface LlmProvider {
  readonly id: string;
  generate(request: ProviderRequest): Promise<ProviderResult>;
}

export class ProviderRequestError extends Error {
  constructor(
    readonly providerId: string,
    message: string,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = "ProviderRequestError";
  }
}

interface OpenAiCompatibleOptions {
  readonly id: string;
  readonly baseUrl: string;
  readonly model: string;
  readonly apiKey?: string;
  readonly fetcher?: typeof fetch;
}

export class OpenAiCompatibleProvider implements LlmProvider {
  readonly id: string;
  private readonly baseUrl: string;
  private readonly model: string;
  private readonly apiKey?: string;
  private readonly fetcher: typeof fetch;

  constructor(options: OpenAiCompatibleOptions) {
    this.id = options.id;
    let normalizedBaseUrl = options.baseUrl;
    while (normalizedBaseUrl.endsWith("/")) {
      normalizedBaseUrl = normalizedBaseUrl.slice(0, -1);
    }
    this.baseUrl = normalizedBaseUrl;
    this.model = options.model;
    this.apiKey = options.apiKey;
    this.fetcher = options.fetcher ?? fetch;
  }

  async generate(request: ProviderRequest): Promise<ProviderResult> {
    const headers = new Headers({ "content-type": "application/json" });
    if (this.apiKey) headers.set("authorization", `Bearer ${this.apiKey}`);

    let response: Response;
    try {
      response = await this.fetcher(`${this.baseUrl}/chat/completions`, {
        method: "POST",
        headers,
        signal: request.signal,
        body: JSON.stringify({
          model: this.model,
          messages: [
            { role: "system", content: request.instructions },
            { role: "user", content: request.input },
          ],
        }),
      });
    } catch (error) {
      throw new ProviderRequestError(this.id, "Provider request failed.", {
        cause: error,
      });
    }

    if (!response.ok) {
      throw new ProviderRequestError(
        this.id,
        `Provider request failed with status ${response.status}.`,
      );
    }

    const payload: unknown = await response.json();
    return parseOpenAiResponse(this.id, payload);
  }
}

interface GeminiOptions {
  readonly model: string;
  readonly apiKey: string;
  readonly fetcher?: typeof fetch;
}

export class GeminiProvider implements LlmProvider {
  readonly id = "gemini";
  private readonly model: string;
  private readonly apiKey: string;
  private readonly fetcher: typeof fetch;

  constructor(options: GeminiOptions) {
    this.model = options.model;
    this.apiKey = options.apiKey;
    this.fetcher = options.fetcher ?? fetch;
  }

  async generate(request: ProviderRequest): Promise<ProviderResult> {
    const endpoint = new URL(
      `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(this.model)}:generateContent`,
    );

    let response: Response;
    try {
      response = await this.fetcher(endpoint, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-goog-api-key": this.apiKey,
        },
        signal: request.signal,
        body: JSON.stringify({
          systemInstruction: {
            parts: [{ text: request.instructions }],
          },
          contents: [{ role: "user", parts: [{ text: request.input }] }],
          generationConfig: { responseMimeType: "application/json" },
        }),
      });
    } catch (error) {
      throw new ProviderRequestError(this.id, "Provider request failed.", {
        cause: error,
      });
    }

    if (!response.ok) {
      throw new ProviderRequestError(
        this.id,
        `Provider request failed with status ${response.status}.`,
      );
    }

    const payload: unknown = await response.json();
    return parseGeminiResponse(payload);
  }
}

export interface WorkersAiBinding {
  run(
    model: string,
    input: {
      messages: readonly {
        role: "system" | "user";
        content: string;
      }[];
    },
  ): Promise<unknown>;
}

export class WorkersAiProvider implements LlmProvider {
  readonly id = "cloudflare-workers-ai";
  private readonly binding: WorkersAiBinding;
  private readonly model: string;

  constructor(binding: WorkersAiBinding, model: string) {
    this.binding = binding;
    this.model = model;
  }

  async generate(request: ProviderRequest): Promise<ProviderResult> {
    try {
      const payload = await this.binding.run(this.model, {
        messages: [
          { role: "system", content: request.instructions },
          { role: "user", content: request.input },
        ],
      });
      return parseWorkersAiResponse(payload);
    } catch (error) {
      throw new ProviderRequestError(this.id, "Provider request failed.", {
        cause: error,
      });
    }
  }
}

function parseOpenAiResponse(
  providerId: string,
  payload: unknown,
): ProviderResult {
  if (!isRecord(payload)) {
    throw new ProviderRequestError(
      providerId,
      "Provider returned an invalid response.",
    );
  }
  const choices = payload.choices;
  const firstChoice = Array.isArray(choices) ? choices[0] : undefined;
  const message =
    isRecord(firstChoice) && isRecord(firstChoice.message)
      ? firstChoice.message
      : undefined;
  const content = message?.content;
  if (typeof content !== "string") {
    throw new ProviderRequestError(
      providerId,
      "Provider returned no text content.",
    );
  }

  const usage = isRecord(payload.usage) ? payload.usage : undefined;
  return {
    content,
    inputTokens: finiteNumber(usage?.prompt_tokens),
    outputTokens: finiteNumber(usage?.completion_tokens),
  };
}

function parseGeminiResponse(payload: unknown): ProviderResult {
  const candidate =
    isRecord(payload) && Array.isArray(payload.candidates)
      ? payload.candidates[0]
      : undefined;
  const content =
    isRecord(candidate) && isRecord(candidate.content)
      ? candidate.content
      : undefined;
  const firstPart =
    content && Array.isArray(content.parts) ? content.parts[0] : undefined;
  if (!isRecord(firstPart) || typeof firstPart.text !== "string") {
    throw new ProviderRequestError(
      "gemini",
      "Provider returned no text content.",
    );
  }

  const usage = isRecord(payload) ? payload.usageMetadata : undefined;
  return {
    content: firstPart.text,
    inputTokens: isRecord(usage)
      ? finiteNumber(usage.promptTokenCount)
      : undefined,
    outputTokens: isRecord(usage)
      ? finiteNumber(usage.candidatesTokenCount)
      : undefined,
  };
}

function parseWorkersAiResponse(payload: unknown): ProviderResult {
  if (!isRecord(payload) || typeof payload.response !== "string") {
    throw new ProviderRequestError(
      "cloudflare-workers-ai",
      "Provider returned no text content.",
    );
  }

  return {
    content: payload.response,
    inputTokens: finiteNumber(payload.input_tokens),
    outputTokens: finiteNumber(payload.output_tokens),
  };
}

function finiteNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? value
    : undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}
