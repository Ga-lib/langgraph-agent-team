import { Hono, type Context } from "hono";
import { getCookie, setCookie } from "hono/cookie";
import { z } from "zod";
import { Run, RUNS_PER_DAY } from "./run.ts";
import { SCENARIOS, type Scenario } from "./faults.ts";
import { EVAL_VERSION } from "./evaluation.ts";

export { Run };

const app = new Hono<{ Bindings: Env }>();
const order = z.object({
  goal: z.string().trim().min(8, "Write a longer question.").max(300, "Keep the question under 300 characters."),
  scenario: z.enum(Object.keys(SCENARIOS) as [Scenario, ...Scenario[]]).default("none"),
});

app.use("/api/*", async (c, next) => {
  if (Number(c.req.header("content-length") ?? 0) > 5000) return c.json({ error: "This request is too large." }, 413);
  await next();
  c.header("cache-control", "no-store");
});

app.get("/api/health", (c) => c.json({ ok: true }));

/**
 * A random id in a cookie that page scripts cannot read. Each visitor's memory is kept under their own id,
 * and only that visitor can decide on their paused run.
 */
function visitor(c: Context<{ Bindings: Env }>): string {
  const known = z.uuid().safeParse(getCookie(c, "quorum_visitor"));
  const id = known.success ? known.data : crypto.randomUUID();
  setCookie(c, "quorum_visitor", id, { path: "/", maxAge: 30 * 24 * 60 * 60, httpOnly: true, secure: true, sameSite: "Lax" });
  return id;
}
const memory = (c: Context<{ Bindings: Env }>) => c.env.RUNS.get(c.env.RUNS.idFromName(`memory-${visitor(c)}`));

app.get("/api/memory", async (c) => c.json({ facts: await memory(c).recall() }, 200, { "cache-control": "no-store" }));

app.delete("/api/memory", async (c) => {
  await memory(c).forget();
  return c.json({ facts: [] });
});

app.post("/api/runs", async (c) => {
  const { goal, scenario } = order.parse(await c.req.json());
  if (!(await c.env.LIMITER.limit({ key: c.req.header("cf-connecting-ip") ?? "local" })).success) {
    return c.json({ error: "You can start five runs per minute. Wait a moment and try again." }, 429);
  }
  if (!(await c.env.RUNS.get(c.env.RUNS.idFromName("counter")).spend())) {
    return c.json({ error: `Today's ${RUNS_PER_DAY} free runs are used up. They return at 00:00 UTC (6 am in Dhaka). The saved runs still play.` }, 429);
  }
  const id = crypto.randomUUID();
  const stream = await c.env.RUNS.get(c.env.RUNS.idFromName(id)).start(goal, scenario, visitor(c));
  return c.body(stream, 200, { "content-type": "application/x-ndjson; charset=utf-8", "x-run-id": id, "cache-control": "no-store", "content-encoding": "identity" });
});

app.get("/api/runs/:id", async (c) => {
  const id = z.uuid("There is no such run.").parse(c.req.param("id"));
  const saved = await c.env.RUNS.get(c.env.RUNS.idFromName(id)).saved(visitor(c));
  return saved ? c.json(saved) : c.json({ error: "This run does not exist. Runs are deleted after a week." }, 404);
});

const decision = z
  .object({ action: z.enum(["approve", "edit", "reject"], "Choose approve, edit or reject."), text: z.string().trim().max(3000, "Keep the answer under 3000 characters.").optional() })
  .refine((d) => d.action !== "edit" || Boolean(d.text), "Write the new answer first.");

app.post("/api/runs/:id/decision", async (c) => {
  const id = z.uuid("There is no such run.").parse(c.req.param("id"));
  const choice = decision.parse(await c.req.json());
  const result = await c.env.RUNS.get(c.env.RUNS.idFromName(id)).decide(visitor(c), choice);
  return "error" in result ? c.json({ error: result.error }, result.status) : c.json(result);
});

const evaluation = (env: Env) => env.RUNS.get(env.RUNS.idFromName(`evaluation-${EVAL_VERSION}`));

app.get("/api/eval", async (c) => c.json(await evaluation(c.env).evaluation()));

app.post("/api/eval", async (c) => {
  if (!(await c.env.LIMITER.limit({ key: c.req.header("cf-connecting-ip") ?? "local" })).success) return c.json({ error: "Wait a moment and try again." }, 429);
  await evaluation(c.env).startEvaluation();
  return c.json(await evaluation(c.env).evaluation());
});

app.all("/api/*", (c) => c.json({ error: "There is no such address." }, 404));

app.onError((error, c) => {
  if (error instanceof z.ZodError) return c.json({ error: error.issues[0]?.message ?? "Check the request." }, 400);
  if (error instanceof SyntaxError) return c.json({ error: "Send the request as JSON." }, 400);
  console.error(error);
  return c.json({ error: "Something went wrong. Please try again." }, 500);
});

export default app;
