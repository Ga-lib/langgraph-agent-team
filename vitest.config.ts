import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

/** Stands in for Wikipedia. */
function encyclopedia(request: Request): Response {
  const query = new URL(request.url).searchParams;
  if (query.get("list") === "search") return Response.json({ query: { search: [{ title: `${query.get("srsearch")} page` }] } });
  const title = query.get("titles")!;
  return Response.json({ query: { pages: [{ title, extract: `${title} is a well known subject with a long history that many people have written about.\nIt opened in 1976 and it closed in 2003 after costs became too high for the owners.` }] } });
}

/** Stands in for Workers AI. The reply depends only on which agent is asking. */
const fakeModels = `
import { WorkerEntrypoint } from "cloudflare:workers";
export default class extends WorkerEntrypoint {
  async run(model, input) {
    const [system, user] = input.messages.map((m) => m.content);
    let reply;
    if (system.includes("planner")) reply = { tasks: [1, 2, 3].map((n) => ({ title: "Part " + n, question: "Question " + n + "?", search: "subject " + n })) };
    else if (system.includes("Suggest one")) reply = { search: "another subject" };
    else if (system.includes("one of three researchers")) reply = { findings: [{ text: "It closed in 2003 [1].", sources: [1, 7] }] };
    else if (system.includes("You review")) reply = { reviews: [...user.matchAll(/^Part (\\d)/gm)].map((m) => ({ part: Number(m[1]), score: 4, reason: "Clear." })) };
    else reply = { sentences: [{ text: "It closed because of costs.", facts: [1, 2] }] };
    return { choices: [{ message: { content: JSON.stringify(reply) } }] };
  }
}`;

export default defineConfig({
  plugins: [
    cloudflareTest({
      main: "./src/index.ts",
      miniflare: {
        compatibilityDate: "2026-12-01",
        compatibilityFlags: ["nodejs_compat"],
        durableObjects: { RUNS: { className: "Run", useSQLite: true } },
        ratelimits: { LIMITER: { namespace_id: "1", simple: { limit: 1000, period: 60 } } },
        serviceBindings: { AI: "models" },
        outboundService: encyclopedia as never,
        workers: [{ name: "models", modules: true, compatibilityDate: "2026-12-01", script: fakeModels }],
      },
    }),
  ],
  test: { include: ["test/**/*.test.ts"], testTimeout: 20_000 },
});
