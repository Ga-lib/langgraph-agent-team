/** One Durable Object holds one run: its checkpoints and the events that the page replays. */
import { DurableObject } from "cloudflare:workers";
import { SqliteSaver } from "./checkpoints.ts";
import { faultsFor, type Scenario } from "./faults.ts";
import { runTeam, type TeamEvent } from "./team.ts";

export interface SavedRun {
  goal: string;
  scenario: Scenario;
  at: string;
  /** Milliseconds from the start, then the event. */
  events: [number, TeamEvent][];
}

export const RUNS_PER_DAY = 30;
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
        const tools = { ai: this.env.AI, faults: faultsFor(scenario) };
        for await (const event of runTeam(goal, tools, new SqliteSaver(this.ctx.storage.sql), "run")) await publish(event);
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

  /** Runs are deleted after a week. */
  override alarm() {
    this.ctx.storage.sql.exec("DELETE FROM events; DELETE FROM facts; DELETE FROM checkpoints; DELETE FROM writes;");
  }

  private fact = (key: string) => this.ctx.storage.sql.exec<{ value: string }>("SELECT value FROM facts WHERE key = ?", key).toArray()[0]?.value;
  private set = (key: string, value: string) => void this.ctx.storage.sql.exec("INSERT OR REPLACE INTO facts VALUES (?, ?)", key, value);
}
