/** One Durable Object holds one run: its checkpoints and the events that the page replays. */
import { DurableObject } from "cloudflare:workers";
import { SqliteSaver } from "./checkpoints.ts";
import { faultsFor, type Scenario } from "./faults.ts";
import { runTeam, type TeamEvent } from "./team.ts";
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

export class Run extends DurableObject<Env> {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    ctx.storage.sql.exec("CREATE TABLE IF NOT EXISTS events (n INTEGER PRIMARY KEY, at INTEGER, event TEXT); CREATE TABLE IF NOT EXISTS facts (key TEXT PRIMARY KEY, value TEXT)");
  }

  /** Starts the team and streams its events, one JSON value per line. The run finishes even if the visitor leaves. */
  start(goal: string, scenario: Scenario): ReadableStream<Uint8Array> {
    if (this.fact("goal")) throw new Error("This run already exists.");
    this.set("goal", goal);
    this.set("scenario", scenario);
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
        const tools = { ai: meter.ai, faults: faultsFor(scenario) };
        for await (const event of runTeam(goal, tools, new SqliteSaver(this.ctx.storage.sql), "run")) await publish(event);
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

  saved(): SavedRun | null {
    const goal = this.fact("goal");
    if (!goal) return null;
    const rows = this.ctx.storage.sql.exec<{ at: number; event: string }>("SELECT at, event FROM events ORDER BY n").toArray();
    return { goal, scenario: this.fact("scenario") as Scenario, at: this.fact("at")!, events: rows.map((r) => [r.at, JSON.parse(r.event) as TeamEvent]) };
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
    this.ctx.storage.sql.exec("DELETE FROM events; DELETE FROM facts; DELETE FROM checkpoints; DELETE FROM writes;");
  }

  private fact = (key: string) => this.ctx.storage.sql.exec<{ value: string }>("SELECT value FROM facts WHERE key = ?", key).toArray()[0]?.value;
  private set = (key: string, value: string) => void this.ctx.storage.sql.exec("INSERT OR REPLACE INTO facts VALUES (?, ?)", key, value);
}

/** Counts every request to a model. */
function metered(ai: ModelRunner) {
  let count = 0;
  return { ai: { run: (model: string, input: unknown) => (count++, ai.run(model, input)) } satisfies ModelRunner, calls: () => count };
}
