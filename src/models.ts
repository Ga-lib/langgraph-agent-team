/** Model calls. All models are on the free Workers AI allowance. */

export const MODELS = {
  /** Plans, researches and writes. */
  main: "@cf/google/gemma-4-26b-a4b-it",
  /** Judges the work, and takes over when the main model fails. A different family on purpose. */
  backup: "@cf/openai/gpt-oss-20b",
} as const;

export type ModelName = keyof typeof MODELS;

/** The part of the Workers AI binding this app uses. Tests pass a stand-in. */
export interface ModelRunner {
  run(model: string, input: unknown): Promise<unknown>;
}

/** The daily allowance is gone. Trying again cannot help, so nothing retries this. */
export class OutOfAllowance extends Error {
  override name = "OutOfAllowance";
}

/** Rejects when the work takes longer than the limit. */
export async function within<T>(ms: number, work: Promise<T>, what = "The model"): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | null = null;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${what} took longer than ${ms / 1000} seconds.`)), ms);
  });
  try {
    return await Promise.race([work, late]);
  } finally {
    clearTimeout(timer);
  }
}

/** Asks for JSON that follows a schema. Throws when the call fails, is late or cannot be read. */
export async function askJson<T>(ai: ModelRunner, name: ModelName, system: string, user: string, schema: object, { timeout = 15_000, maxTokens = 1100 } = {}): Promise<T> {
  let result: { choices?: { message?: { content?: string } }[] };
  try {
    result = (await within(timeout, ai.run(MODELS[name], {
      messages: [{ role: "system", content: system }, { role: "user", content: user }],
      max_tokens: maxTokens,
      temperature: 0.2,
      ...(name === "backup" ? { reasoning_effort: "low" } : { chat_template_kwargs: { enable_thinking: false } }),
      response_format: { type: "json_schema", json_schema: { name: "reply", schema } },
    }))) as typeof result;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (/neurons|daily free allocation|4006/i.test(message)) throw new OutOfAllowance("Today's free model allowance is used up. It resets at 00:00 UTC.");
    throw new Error(message.slice(0, 160), { cause: error });
  }
  const content = result.choices?.[0]?.message?.content ?? "";
  try {
    return JSON.parse(content.slice(content.indexOf("{"), content.lastIndexOf("}") + 1)) as T;
  } catch {
    throw new Error("The model's reply was not valid JSON.");
  }
}
