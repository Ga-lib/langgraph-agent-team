import { answerAlone } from "../src/single.ts";
import { MemorySaver } from "@langchain/langgraph/web";
import { faultsFor } from "../src/faults";
import { runDurableObjectAlarm } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { within } from "../src/models";
import { relevantText } from "../src/wikipedia";
import { unknownNumbers } from "../src/check";
import { isRight, PLAN, QUESTIONS, type summarise } from "../src/evaluation";
import { runTeam, type TeamEvent } from "../src/team";
import type { SavedRun } from "../src/run";
import { relevantFacts, type Fact } from "../src/memory";

const site = (exports as unknown as { default: Fetcher }).default;
const send = (path: string, body?: unknown, cookie = "", method = body ? "POST" : "GET") => site.fetch(`https://quorum.test${path}`, { method, headers: { cookie }, ...(body ? { body: JSON.stringify(body) } : {}) });
const newVisitor = () => `quorum_visitor=${crypto.randomUUID()}`;

/** Starts a real run through the API, with stand-in models, and reads all of its events. */
async function run(scenario: string, cookie = newVisitor(), goal = "Why did it close?") {
  const response = await send("/api/runs", { goal, scenario }, cookie);
  expect(response.status).toBe(200);
  const lines = (await response.text()).trim().split("\n").map((l) => JSON.parse(l) as [number, TeamEvent]);
  const events = lines.map(([, e]) => e);
  const all = <T extends TeamEvent["type"]>(type: T) => events.filter((e): e is Extract<TeamEvent, { type: T }> => e.type === type);
  return { id: response.headers.get("x-run-id")!, events, all, report: all("report")[0]?.report, attempts: (worker: number) => all("attempt").filter((a) => a.worker === worker && a.state !== "start").map((a) => `${a.model} ${a.state}`) };
}

describe("when nothing breaks", () => {
  it("plans, works in parallel, judges and reports", async () => {
    const { events, report, all } = await run("none");
    const order = events.filter((e) => e.type === "node").map((e) => `${e.node}${e.worker ?? ""} ${e.state}`);
    expect(order.slice(0, 2)).toEqual(["plan start", "plan end"]);
    // All three start before any of them ends.
    expect(order.slice(2, 5).sort()).toEqual(["worker1 start", "worker2 start", "worker3 start"]);
    expect(order.slice(-4)).toEqual(["judge start", "judge end", "write start", "write end"]);
    expect(all("result").map((r) => r.result.findings[0]!.sources)).toEqual([[1], [1], [1]]);
    expect(all("result").every((r) => /part \d: it closed in 2003\.$/.test(r.result.findings[0]!.text))).toBe(true);
    expect(report).toMatchObject({ outcome: "complete", gaps: [], sentences: [{ sources: [1, 2] }] });
    expect(report!.sources).toHaveLength(3);
  });
});

describe("when something breaks", () => {
  it("tries again after one failed call", async () => {
    const { attempts, report } = await run("blip");
    expect(attempts(2)).toEqual(["main error", "main ok"]);
    expect(report!.outcome).toBe("complete");
  });

  it("changes to the backup model when the main one is down", async () => {
    const { attempts, all, report } = await run("model");
    expect(attempts(2)).toEqual(["main error", "main error", "backup ok"]);
    expect(all("result").find((r) => r.result.id === 2)!.result.model).toBe("backup");
    expect(report!.outcome).toBe("complete");
  });

  it("finishes with two of three workers and names the gap", async () => {
    const { attempts, all, report } = await run("lost");
    expect(attempts(2)).toEqual(["main error", "main error", "backup error"]);
    expect(all("reviews")[0]!.reviews.map((r) => r.verdict)).toEqual(["accepted", "missing", "accepted"]);
    expect(report).toMatchObject({ outcome: "partial", gaps: ["Question 2?"] });
  });

  it("sends unsourced work back once, and only that work", async () => {
    const { all, report } = await run("bad");
    expect(all("reviews")[0]!.reviews[1]).toMatchObject({ verdict: "rejected", reason: "No finding names a source." });
    expect(all("node").filter((n) => n.node === "worker" && n.round === 2 && n.state === "start").map((n) => n.worker)).toEqual([2]);
    expect(all("reviews")[1]!.reviews).toHaveLength(1);
    expect(report!.outcome).toBe("complete");
  });

  it("rejects a finding that misreads its source, and does that part again", async () => {
    const { all, report } = await run("misread");
    const first = all("reviews")[0]!.reviews[1]!;
    expect(first).toMatchObject({ verdict: "rejected", score: 0 });
    // One is caught by code (a number that is not in the text), one by the judge.
    expect(first.dropped!.map((d) => d.why)).toEqual(["The cited text does not contain 1204.", "The text says nothing of the kind."]);
    expect(all("reviews")[1]!.reviews).toMatchObject([{ id: 2, verdict: "accepted" }]);
    expect(report!.outcome).toBe("complete");
    expect(all("result").every((r) => r.result.sources.every((s) => !("text" in s)))).toBe(true);
  });

  it("continues from the checkpoint after a crash without repeating work", async () => {
    const { all, report } = await run("crash");
    expect(all("crash")).toHaveLength(1);
    expect(all("resume")).toEqual([{ type: "resume", kept: 3 }]);
    expect(all("node").filter((n) => n.state === "start").map((n) => n.node)).toEqual(["plan", "worker", "worker", "worker", "judge", "write"]);
    expect(report!.outcome).toBe("complete");
  });

  it("writes no answer when two of three workers are lost", async () => {
    const { all, report } = await run("majority");
    expect(report).toEqual({ outcome: "stopped", sentences: [], sources: [], gaps: ["Question 2?", "Question 3?"] });
    expect(all("node").some((n) => n.node === "write")).toBe(false);
  });
});

describe("when the judge skips a finding", () => {
  it("drops that finding after three tries and still answers", async () => {
    let judged = 0;
    const ai = {
      async run(_model: string, input: unknown) {
        const [system, user] = (input as { messages: { content: string }[] }).messages.map((m) => m.content);
        let reply: object;
        if (system!.includes("planner")) reply = { tasks: [1, 2, 3].map((n) => ({ title: `Part ${n}`, question: `Question ${n}?`, search: "subject" })) };
        else if (system!.includes("one of three researchers")) reply = { findings: [{ text: "It opened.", sources: [1] }, { text: "It closed.", sources: [1] }] };
        else if (system!.includes("You check research work")) {
          judged++;
          // The second finding of every part is never checked.
          reply = { reviews: [1, 2, 3].filter((n) => user!.includes(`Part ${n}:`)).map((part) => ({ part, checks: [{ finding: 1, supported: true, why: "" }], score: 4, reason: "Clear." })) };
        } else reply = { sentences: [{ text: "It opened.", facts: [1] }] };
        return { choices: [{ message: { content: JSON.stringify(reply) } }] };
      },
    };
    const fetcher = (async (url: string | URL | Request) => {
      const query = new URL(String(url)).searchParams;
      return Response.json(query.get("list") === "search" ? { query: { search: [{ title: "Page" }] } } : { query: { pages: [{ title: "Page", extract: "The place opened a very long time ago, and it closed again for good many years later, after the costs rose." }] } });
    }) as typeof fetch;
    const events: TeamEvent[] = [];
    for await (const event of runTeam("Why?", { ai, faults: faultsFor("none"), fetcher, pause: 0 }, new MemorySaver(), "skip")) events.push(event);
    expect(judged).toBe(3);
    expect(events.filter((e) => e.type === "fatal" || e.type === "crash")).toEqual([]);
    const reviews = events.find((e) => e.type === "reviews")!.reviews;
    expect(reviews.map((r) => r.verdict)).toEqual(["accepted", "accepted", "accepted"]);
    expect(reviews[0]!.dropped).toEqual([{ text: "It closed.", why: "The judge did not check this finding." }]);
  });
});

describe("when the judge numbers the parts by their position", () => {
  it("still matches a second round to the right part", async () => {
    const ai = {
      async run(_model: string, input: unknown) {
        const [system, user] = (input as { messages: { content: string }[] }).messages.map((m) => m.content);
        let reply: object;
        if (system!.includes("planner")) reply = { tasks: [1, 2, 3].map((n) => ({ title: `Part ${n}`, question: `Question ${n}?`, search: "subject" })) };
        else if (system!.includes("Suggest one")) reply = { search: "another subject" };
        else if (system!.includes("one of three researchers")) reply = { findings: [{ text: "It opened.", sources: [1] }] };
        else if (system!.includes("You check research work")) {
          // The real model calls the first part it is shown "part 1", whatever its label says.
          const blocks = user!.split(/^(?=Part \d:)/m).filter(Boolean);
          reply = { reviews: blocks.map((block, i) => ({ part: i + 1, checks: [...block.split("Findings:")[1]!.matchAll(/^(\d+)\. (.*)$/gm)].map((m) => ({ finding: Number(m[1]), supported: !m[2]!.includes("under the sea"), why: "" })), score: 4, reason: "Clear." })) };
        } else reply = { sentences: [{ text: "It opened.", facts: [1] }] };
        return { choices: [{ message: { content: JSON.stringify(reply) } }] };
      },
    };
    const fetcher = (async (url: string | URL | Request) => {
      const query = new URL(String(url)).searchParams;
      return Response.json(query.get("list") === "search" ? { query: { search: [{ title: "Page" }] } } : { query: { pages: [{ title: "Page", extract: "The place opened a very long time ago, and it closed again for good many years later, after the costs rose." }] } });
    }) as typeof fetch;
    const events: TeamEvent[] = [];
    for await (const event of runTeam("Why?", { ai, faults: faultsFor("misread"), fetcher, pause: 0 }, new MemorySaver(), "position")) events.push(event);
    const rounds = events.flatMap((e) => (e.type === "reviews" ? [e.reviews] : []));
    expect(rounds[1]).toMatchObject([{ id: 2, verdict: "accepted" }]);
    expect(events.filter((e) => e.type === "attempt" && e.agent === "judge" && e.state === "error")).toEqual([]);
  });
});

describe("saved runs", () => {
  it("can be opened again with the same events", async () => {
    const me = newVisitor();
    const { id, events } = await run("lost", me);
    const saved = (await (await send(`/api/runs/${id}`, undefined, me)).json()) as SavedRun;
    expect(saved).toMatchObject({ goal: "Why did it close?", scenario: "lost" });
    expect(saved.events.map(([, e]) => e)).toEqual(events);
  });

  it("refuses unknown runs and bad input", async () => {
    expect((await send(`/api/runs/${crypto.randomUUID()}`)).status).toBe(404);
    expect((await send("/api/runs/counter")).status).toBe(400);
    expect((await send("/api/runs", { goal: "short" })).status).toBe(400);
    expect((await send("/api/runs", { goal: "A long enough question", scenario: "explode" })).status).toBe(400);
  });

  it("stops at the daily limit", async () => {
    const counter = (env as unknown as Env).RUNS.get((env as unknown as Env).RUNS.idFromName("limit-test"));
    const results = [];
    for (let i = 0; i < 21; i++) results.push(await counter.spend());
    expect(results.filter(Boolean)).toHaveLength(20);
    expect(results.at(-1)).toBe(false);
  });
});

const memoryOf = async (cookie: string) => ((await (await send("/api/memory", undefined, cookie)).json()) as { facts: Fact[] }).facts;
const decide = async (id: string, cookie: string, body: object) => {
  const response = await send(`/api/runs/${id}/decision`, body, cookie);
  const data = (await response.json()) as { events?: [number, TeamEvent][]; error?: string };
  const events = (data.events ?? []).map(([, e]) => e);
  return { status: response.status, error: data.error, events, report: events.find((e) => e.type === "report")?.report };
};

describe("memory", () => {
  it("saves facts from a run, uses them later and says which ones", async () => {
    const me = newVisitor();
    const first = await run("none", me);
    expect(first.all("memory")).toEqual([]);
    expect(first.all("learned")[0]!.facts).toHaveLength(3);
    expect(await memoryOf(me)).toHaveLength(3);

    const second = await run("none", me, "When did it close down?");
    const recalled = second.all("memory")[0]!.facts;
    expect(recalled.map((f) => f.goal)).toEqual(["Why did it close?", "Why did it close?", "Why did it close?"]);
    expect(second.report!.used).toEqual([recalled[0]!.text]);
    expect(second.report!.sentences.at(-1)).toMatchObject({ text: "It was known before." });
    expect(second.report!.sources.map((s) => s.url)).toContain(recalled[0]!.url);
    expect(await memoryOf(me)).toHaveLength(6);
  });

  it("keeps each visitor's memory apart, also in shared run links", async () => {
    const me = newVisitor();
    const other = newVisitor();
    await run("none", me);
    const second = await run("none", me, "When did it close down?");
    const theirs = await run("none", other, "When did it close down?");
    expect(theirs.all("memory")).toEqual([]);
    expect(theirs.report!.used).toBeUndefined();

    const shared = (await (await send(`/api/runs/${second.id}`, undefined, other)).json()) as SavedRun & { mine: boolean };
    expect(shared.mine).toBe(false);
    expect(shared.events.filter(([, e]) => e.type === "memory" || e.type === "learned")).toEqual([]);
    expect(shared.events.find(([, e]) => e.type === "report")![1]).not.toHaveProperty("report.used");

    await send("/api/memory", undefined, other, "DELETE");
    expect(await memoryOf(me)).toHaveLength(6);
    await send("/api/memory", undefined, me, "DELETE");
    expect(await memoryOf(me)).toEqual([]);
  });

  it("gives a new visitor a cookie that page scripts cannot read", async () => {
    const cookie = (await send("/api/memory")).headers.get("set-cookie")!;
    expect(cookie).toMatch(/^quorum_visitor=[0-9a-f-]{36};.*HttpOnly.*Secure.*SameSite=Lax/);
  });

  it("recalls only facts that share words with the question", () => {
    const fact = { text: "Concorde last flew in 2003.", title: "Concorde", url: "u", goal: "Why did the Concorde stop flying?" };
    expect(relevantFacts("Who built the Concorde?", [fact])).toEqual([fact]);
    expect(relevantFacts("How did the Roman Empire fall?", [fact])).toEqual([]);
  });
});

describe("when the judge is unsure", () => {
  it("pauses with a draft, and continues from the checkpoint when the person approves", async () => {
    const me = newVisitor();
    const { id, all, report } = await run("unsure", me);
    expect(report).toBeUndefined();
    expect(all("draft")[0]!.why).toEqual(["Part 2: The judge said it was not sure."]);
    expect(all("learned")).toEqual([]);
    expect(await (await send(`/api/runs/${id}`, undefined, me)).json()).toMatchObject({ mine: true, waiting: true });

    const after = await decide(id, me, { action: "approve" });
    expect(after.report).toMatchObject({ human: "approved", outcome: "complete", sentences: all("draft")[0]!.report.sentences });
    // Only the last step runs: nothing is researched, judged or written again.
    expect(after.events.flatMap((e) => (e.type === "node" || e.type === "attempt" ? [e.type === "node" ? e.node : e.agent] : []))).toEqual(["approve", "approve"]);
    expect(after.events.at(-1)).toMatchObject({ type: "stats", calls: 6 });
    expect(await memoryOf(me)).toHaveLength(3);
    expect(await (await send(`/api/runs/${id}`, undefined, me)).json()).toMatchObject({ waiting: false });
    expect((await decide(id, me, { action: "reject" })).status).toBe(409);
  });

  it("publishes the person's words and keeps sources only on unchanged sentences", async () => {
    const me = newVisitor();
    const { id, all } = await run("unsure", me);
    const kept = all("draft")[0]!.report.sentences[0]!;
    const after = await decide(id, me, { action: "edit", text: `${kept.text} I added this line.` });
    expect(after.report).toMatchObject({ human: "edited", sentences: [kept, { text: "I added this line.", sources: [] }] });
    expect(await memoryOf(me)).toEqual([]);
  });

  it("publishes no answer when the person rejects it", async () => {
    const me = newVisitor();
    const { id } = await run("unsure", me);
    expect((await decide(id, me, { action: "reject" })).report).toMatchObject({ outcome: "rejected", sentences: [], sources: [], human: "rejected" });
    expect(await memoryOf(me)).toEqual([]);
  });

  it("lets only the person who started the run decide, once", async () => {
    const me = newVisitor();
    const { id } = await run("unsure", me);
    expect((await decide(id, newVisitor(), { action: "approve" })).status).toBe(403);
    expect((await decide(id, me, { action: "edit" })).status).toBe(400);
    expect((await decide(id, me, { action: "publish" })).status).toBe(400);
    const both = await Promise.all([decide(id, me, { action: "approve" }), decide(id, me, { action: "reject" })]);
    expect(both.map((b) => b.status).sort()).toEqual([200, 409]);
  });
});

describe("run numbers", () => {
  it("counts the model calls and the time", async () => {
    const { all } = await run("none");
    // Planner, three workers, judge and writer.
    expect(all("stats")).toMatchObject([{ calls: 6 }]);
  });
});

describe("the evaluation", () => {
  it("has a known answer that passes its own check for every question", () => {
    expect(QUESTIONS).toHaveLength(20);
    for (const q of QUESTIONS) expect(isRight(q, q.answer), q.ask).toBe(true);
    expect(isRight(QUESTIONS[0]!, "It flew in 1976.")).toBe(false);
  });

  it("asks every question both ways, one per alarm, and can be started only once", async () => {
    expect(await (await send("/api/eval")).json()).toMatchObject({ status: "idle", done: 0, total: 40 });
    expect(await (await site.fetch("https://quorum.test/api/eval", { method: "POST" })).json()).toMatchObject({ status: "running" });
    const runs = (env as unknown as Env).RUNS;
    const stub = runs.get(runs.idFromName("evaluation-3"));
    for (let i = 0; i < PLAN.length + 5; i++) await runDurableObjectAlarm(stub);
    const done = (await (await send("/api/eval")).json()) as { status: string; done: number; summary: ReturnType<typeof summarise>; rows: { calls: number; mode: string }[] };
    expect(done).toMatchObject({ status: "done", done: 40, summary: { single: { asked: 20, right: 1, calls: 2 }, team: { asked: 20, calls: 6 } } });
    expect(await (await site.fetch("https://quorum.test/api/eval", { method: "POST" })).json()).toMatchObject({ status: "done", done: 40 });
  }, 60_000);
});

describe("helpers", () => {
  it("finds numbers that the source does not have", () => {
    expect(unknownNumbers("It carried 1,200 people in 1976 on 3 decks.", "In 1976 it carried 1200 people.")).toEqual([]);
    expect(unknownNumbers("It closed in 2004.", "It closed in 2003.")).toEqual(["2004"]);
  });

  it("gives up on work that takes too long", async () => {
    await expect(within(20, new Promise(() => undefined))).rejects.toThrow("longer than 0.02 seconds");
    await expect(within(1000, Promise.resolve(5))).resolves.toBe(5);
  });

  it("keeps the introduction and the paragraphs that fit the question", () => {
    const pad = " This sentence only makes the paragraph long enough to be kept by the filter.";
    const page = [`Intro about a plane.${pad}`, `Food on board was good.${pad}`, `Noise rules limited flights over land.${pad}`].join("\n");
    expect(relevantText(page, "What noise rules limited it?", 190)).toMatch(/^Intro[^]*Noise rules/);
    expect(relevantText(page, "What noise rules limited it?", 190)).not.toContain("Food");
  });
});

it("one agent searches again when the first search finds nothing", async () => {
  let searches = 0;
  const fetcher = (async (url: string) => {
    const q = new URL(url).searchParams;
    if (q.get("list") === "search") return Response.json({ query: { search: ++searches === 1 ? [] : [{ title: "Concorde" }] } });
    return Response.json({ query: { pages: [{ title: "Concorde", extract: "Concorde was a supersonic airliner that made its last commercial flight in 2003 after many years." }] } });
  }) as typeof fetch;
  const ai = { run: async (_: string, input: unknown) => ({ choices: [{ message: { content: JSON.stringify(JSON.stringify(input).includes("1 to 7 plain sentences") ? { answer: "It was 2003." } : { search: "Concorde last flight" }) } }] }) };
  const result = await answerAlone("When did Concorde last fly?", ai, fetcher);
  expect(searches).toBe(2);
  expect(result.text).toBe("It was 2003.");
});
