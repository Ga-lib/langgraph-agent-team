/** One Durable Object holds one run: its checkpoints and the events that the page replays. Others hold one visitor's memory each. */
import { DurableObject } from "cloudflare:workers";
import { SqliteSaver } from "./checkpoints.ts";
import { faultsFor, type Scenario } from "./faults.ts";
import { resumeTeam, runTeam, type Decision, type TeamEvent } from "./team.ts";
import { MEMORY_SIZE, relevantFacts, type Fact } from "./memory.ts";
import { answerAlone } from "./single.ts";
import { EVAL_VERSION, isRight, PLAN, QUESTIONS, summarise, type Mode, type Row } from "./evaluation.ts";
import { OutOfAllowance, type ModelRunner } from "./models.ts";

export interface SavedRun {
  goal: string;
  scenario: Scenario;
  at: string;
  /** Milliseconds from the start, then the event. */
  events: [number, TeamEvent][];
}

export const RUNS_PER_DAY = 20;
const WEEK = 7 * 24 * 60 * 60 * 1000;
const MONTH = 30 * 24 * 60 * 60 * 1000;

export class Run extends DurableObject<Env> {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    ctx.storage.sql.exec("CREATE TABLE IF NOT EXISTS events (n INTEGER PRIMARY KEY, at INTEGER, event TEXT); CREATE TABLE IF NOT EXISTS facts (key TEXT PRIMARY KEY, value TEXT); CREATE TABLE IF NOT EXISTS memory (n INTEGER PRIMARY KEY AUTOINCREMENT, text TEXT UNIQUE, fact TEXT)");
  }

  /** Starts the team and streams its events, one JSON value per line. The run finishes even if the visitor leaves. */
  start(goal: string, scenario: Scenario, owner: string): ReadableStream<Uint8Array> {
    if (this.fact("goal")) throw new Error("This run already exists.");
    this.set("goal", goal);
    this.set("scenario", scenario);
    this.set("owner", owner);
    this.set("at", new Date().toISOString());
    const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>();
    const writer = writable.getWriter();
    const encoder = new TextEncoder();
    const started = Date.now();
    let watching = true;
    const publish = async (event: TeamEvent) => {
      const at = Date.now() - started;
      this.ctx.storage.sql.exec("INSERT INTO events (at, event) VALUES (?, ?)", at, JSON.stringify(event));
      if (watching) await writer.write(encoder.encode(`${JSON.stringify([at, event])}\n`)).catch(() => (watching = false));
    };
    const work = async () => {
      try {
        await this.ctx.storage.setAlarm(started + WEEK);
        const meter = metered(this.env.AI);
        const tools = { ai: meter.ai, faults: faultsFor(scenario), handoff: true };
        const memory = this.memoryOf(owner);
        const recalled = relevantFacts(goal, await memory.recall());
        let waiting = false;
        for await (const event of runTeam(goal, tools, new SqliteSaver(this.ctx.storage.sql), "run", recalled)) {
          if (event.type === "draft") waiting = true;
          if (event.type === "learned") await memory.remember(event.facts);
          await publish(event);
        }
        // Set before the last event is sent, so a quick decision is not turned away.
        if (waiting) this.set("waiting", "yes");
        this.set("calls", String(meter.calls()));
        await publish({ type: "stats", ms: Date.now() - started, calls: meter.calls() });
      } catch (error) {
        console.error(error);
        await publish({ type: "fatal", error: "The run stopped because of an unexpected error." });
      } finally {
        await writer.close().catch(() => undefined);
      }
    };
    this.ctx.waitUntil(work());
    return readable;
  }

  /** Anyone with the link sees the run. Only the visitor who started it sees what came from their memory. */
  saved(visitor = ""): (SavedRun & { mine: boolean; waiting: boolean }) | null {
    const goal = this.fact("goal");
    if (!goal) return null;
    const mine = this.fact("owner") === visitor;
    const rows = this.ctx.storage.sql.exec<{ at: number; event: string }>("SELECT at, event FROM events ORDER BY n").toArray();
    const events = rows.map((r): [number, TeamEvent] => [r.at, JSON.parse(r.event) as TeamEvent]);
    return { goal, scenario: this.fact("scenario") as Scenario, at: this.fact("at")!, mine, waiting: this.fact("waiting") === "yes", events: mine ? events : events.flatMap(([at, event]) => withoutMemory(at, event)) };
  }

  /** Continues a paused run from its checkpoint. Returns the new events. */
  async decide(visitor: string, decision: Decision): Promise<{ error: string; status: 403 | 409 } | { events: [number, TeamEvent][] }> {
    if (this.fact("owner") !== visitor) return { error: "Only the person who started this run can decide.", status: 403 };
    if (this.fact("waiting") !== "yes") return { error: "This run is not waiting for a decision.", status: 409 };
    // No await between the check and this line, so a second decision cannot get in.
    this.set("waiting", "no");
    // The time spent waiting for the person is not counted.
    const before = this.ctx.storage.sql.exec<{ at: number }>("SELECT MAX(at) AS at FROM events").one().at;
    const started = Date.now();
    const events: [number, TeamEvent][] = [];
    const add = (event: TeamEvent) => {
      const at = before + Date.now() - started;
      this.ctx.storage.sql.exec("INSERT INTO events (at, event) VALUES (?, ?)", at, JSON.stringify(event));
      events.push([at, event]);
    };
    try {
      const tools = { ai: this.env.AI, faults: faultsFor("none"), handoff: true, decision };
      for await (const event of resumeTeam(tools, new SqliteSaver(this.ctx.storage.sql), "run")) {
        if (event.type === "learned") await this.memoryOf(visitor).remember(event.facts);
        add(event);
      }
    } catch (error) {
      this.set("waiting", "yes");
      throw error;
    }
    add({ type: "stats", ms: before + Date.now() - started, calls: Number(this.fact("calls") ?? 0) });
    return { events };
  }

  /** The next three are used by a visitor's memory object. It is deleted after 30 days without a new fact. */
  recall(): Fact[] {
    return this.ctx.storage.sql.exec<{ fact: string }>("SELECT fact FROM memory ORDER BY n DESC").toArray().map((r) => JSON.parse(r.fact) as Fact);
  }

  async remember(facts: Fact[]): Promise<void> {
    for (const fact of facts) this.ctx.storage.sql.exec("INSERT OR REPLACE INTO memory (text, fact) VALUES (?, ?)", fact.text, JSON.stringify(fact));
    this.ctx.storage.sql.exec("DELETE FROM memory WHERE n NOT IN (SELECT n FROM memory ORDER BY n DESC LIMIT ?)", MEMORY_SIZE);
    await this.ctx.storage.setAlarm(Date.now() + MONTH);
  }

  forget(): void {
    this.ctx.storage.sql.exec("DELETE FROM memory");
  }

  /** Used by one shared object only. Counts runs, so a busy day cannot use the whole free allowance. */
  spend(): boolean {
    const today = new Date().toISOString().slice(0, 10);
    const [day, used] = (this.fact("spent") ?? "").split(" ");
    const count = day === today ? Number(used) : 0;
    if (count >= RUNS_PER_DAY) return false;
    this.set("spent", `${today} ${count + 1}`);
    return true;
  }

  /**
   * The evaluation lives in one shared object. It is started once for each version of the questions and then
   * asks one question per alarm. After the free allowance runs out, starting it again continues where it stopped.
   */
  async startEvaluation(): Promise<void> {
    const state = this.fact("eval");
    if (state === "running" || state === "done") return;
    this.set("eval", "running");
    this.set("version", EVAL_VERSION);
    await this.ctx.storage.setAlarm(Date.now());
  }

  evaluation() {
    const rows = this.rows();
    return {
      version: EVAL_VERSION,
      status: (this.fact("eval") ?? "idle") as "idle" | "running" | "done" | "stopped",
      done: rows.length,
      total: PLAN.length,
      finished: this.fact("finished") ?? null,
      summary: summarise(rows),
      questions: QUESTIONS.map(({ ask, answer }) => ({ ask, answer })),
      rows,
    };
  }

  private rows(): Row[] {
    this.ctx.storage.sql.exec("CREATE TABLE IF NOT EXISTS rows (i INTEGER PRIMARY KEY, row TEXT)");
    return this.ctx.storage.sql.exec<{ row: string }>("SELECT row FROM rows ORDER BY i").toArray().map((r) => JSON.parse(r.row) as Row);
  }

  private async askNext(): Promise<void> {
    const i = this.rows().length;
    const next = PLAN[i];
    if (next) {
      try {
        const row = await this.answer(next.n, next.mode);
        this.ctx.storage.sql.exec("INSERT OR REPLACE INTO rows VALUES (?, ?)", i, JSON.stringify(row));
      } catch (error) {
        console.error(error);
        if (error instanceof OutOfAllowance) return this.set("eval", "stopped");
        throw error;
      }
    }
    if (i + 1 < PLAN.length) return this.ctx.storage.setAlarm(Date.now() + 1000);
    this.set("eval", "done");
    this.set("finished", new Date().toISOString());
  }

  /** A question that ends in an error counts as wrong. Only a used-up allowance is passed on. */
  private async answer(n: number, mode: Mode): Promise<Row> {
    const question = QUESTIONS[n]!;
    const meter = metered(this.env.AI);
    const started = Date.now();
    let answer = "";
    let sources: Row["sources"] = [];
    try {
      if (mode === "single") ({ text: answer, sources } = await answerAlone(question.ask, meter.ai));
      else {
        for await (const event of runTeam(question.ask, { ai: meter.ai, faults: faultsFor("none") }, new SqliteSaver(this.ctx.storage.sql), `eval-${n}-${started}`)) {
          if (event.type === "report") {
            answer = event.report.sentences.map((s) => s.text).join(" ");
            sources = event.report.sources.map(({ title, url }) => ({ title, url }));
          }
          if (event.type === "fatal") throw new Error(event.error);
        }
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (error instanceof OutOfAllowance || /free model allowance/.test(message)) throw new OutOfAllowance(message);
      answer = `No answer: ${message}`;
      return { n, mode, right: false, ms: Date.now() - started, calls: meter.calls(), answer, sources };
    }
    return { n, mode, right: isRight(question, answer), ms: Date.now() - started, calls: meter.calls(), answer: answer || "No answer: too little research could be used.", sources };
  }

  /** Runs are deleted after a week. The evaluation is kept, and its alarm asks the next question. */
  override async alarm() {
    // An evaluation of older questions or rules stops here.
    if (this.fact("eval")) return this.fact("version") === EVAL_VERSION ? this.askNext() : undefined;
    this.ctx.storage.sql.exec("DELETE FROM events; DELETE FROM facts; DELETE FROM memory; CREATE TABLE IF NOT EXISTS checkpoints (thread TEXT); CREATE TABLE IF NOT EXISTS writes (thread TEXT); DELETE FROM checkpoints; DELETE FROM writes;");
  }

  private memoryOf = (visitor: string) => this.env.RUNS.get(this.env.RUNS.idFromName(`memory-${visitor}`));
  private fact = (key: string) => this.ctx.storage.sql.exec<{ value: string }>("SELECT value FROM facts WHERE key = ?", key).toArray()[0]?.value;
  private set = (key: string, value: string) => void this.ctx.storage.sql.exec("INSERT OR REPLACE INTO facts VALUES (?, ?)", key, value);
}

/** Takes out what came from the visitor's memory. */
function withoutMemory(at: number, event: TeamEvent): [number, TeamEvent][] {
  if (event.type === "memory" || event.type === "learned") return [];
  if (event.type === "report" || event.type === "draft") {
    const report = { ...event.report };
    delete report.used;
    return [[at, { ...event, report }]];
  }
  return [[at, event]];
}

/** Counts every request to a model. */
function metered(ai: ModelRunner) {
  let count = 0;
  return { ai: { run: (model: string, input: unknown) => (count++, ai.run(model, input)) } satisfies ModelRunner, calls: () => count };
}
