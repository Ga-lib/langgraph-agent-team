import { env, exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { within } from "../src/models";
import { relevantText } from "../src/wikipedia";
import type { TeamEvent } from "../src/team";
import type { SavedRun } from "../src/run";

const site = (exports as unknown as { default: Fetcher }).default;
const send = (path: string, body?: unknown) => site.fetch(`https://quorum.test${path}`, body ? { method: "POST", body: JSON.stringify(body) } : {});

/** Starts a real run through the API, with stand-in models, and reads all of its events. */
async function run(scenario: string) {
  const response = await send("/api/runs", { goal: "Why did it close?", scenario });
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
    expect(all("result").map((r) => r.result.findings[0])).toEqual(Array(3).fill({ text: "It closed in 2003.", sources: [1] }));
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

describe("saved runs", () => {
  it("can be opened again with the same events", async () => {
    const { id, events } = await run("lost");
    const saved = (await (await send(`/api/runs/${id}`)).json()) as SavedRun;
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
    for (let i = 0; i < 31; i++) results.push(await counter.spend());
    expect(results.filter(Boolean)).toHaveLength(30);
    expect(results.at(-1)).toBe(false);
  });
});

describe("helpers", () => {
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
