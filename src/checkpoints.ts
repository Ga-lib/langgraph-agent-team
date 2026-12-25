/** Keeps LangGraph's checkpoints in the Durable Object's own SQLite database, so a run can continue after a crash. */
import {
  BaseCheckpointSaver, WRITES_IDX_MAP, getCheckpointId,
  type Checkpoint, type CheckpointListOptions, type CheckpointMetadata, type CheckpointTuple, type PendingWrite,
} from "@langchain/langgraph-checkpoint";
import type { RunnableConfig } from "@langchain/core/runnables";

type Row = { id: string; parent: string | null; kind: string; data: ArrayBuffer; meta_kind: string; meta: ArrayBuffer };

const place = (config: RunnableConfig) => {
  const { thread_id, checkpoint_ns = "" } = config.configurable ?? {};
  if (typeof thread_id !== "string" || !thread_id) throw new Error("A checkpoint needs a thread_id.");
  return { thread: thread_id, ns: String(checkpoint_ns) };
};
const address = (thread: string, ns: string, id: string) => ({ configurable: { thread_id: thread, checkpoint_ns: ns, checkpoint_id: id } });

export class SqliteSaver extends BaseCheckpointSaver {
  constructor(private readonly sql: SqlStorage) {
    super();
    sql.exec(`
      CREATE TABLE IF NOT EXISTS checkpoints (thread TEXT, ns TEXT, id TEXT, parent TEXT, kind TEXT, data BLOB, meta_kind TEXT, meta BLOB, PRIMARY KEY (thread, ns, id));
      CREATE TABLE IF NOT EXISTS writes (thread TEXT, ns TEXT, id TEXT, task TEXT, idx INTEGER, channel TEXT, kind TEXT, data BLOB, path TEXT, PRIMARY KEY (thread, ns, id, task, idx));
    `);
  }

  private async tuple(thread: string, ns: string, row: Row): Promise<CheckpointTuple> {
    const writes = this.sql
      .exec<{ task: string; channel: string; kind: string; data: ArrayBuffer }>("SELECT task, channel, kind, data FROM writes WHERE thread = ? AND ns = ? AND id = ? ORDER BY path, task, idx", thread, ns, row.id)
      .toArray();
    return {
      config: address(thread, ns, row.id),
      checkpoint: (await this.serde.loadsTyped(row.kind, new Uint8Array(row.data))) as Checkpoint,
      metadata: (await this.serde.loadsTyped(row.meta_kind, new Uint8Array(row.meta))) as CheckpointMetadata,
      pendingWrites: await Promise.all(writes.map(async (w): Promise<[string, string, unknown]> => [w.task, w.channel, await this.serde.loadsTyped(w.kind, new Uint8Array(w.data))])),
      ...(row.parent ? { parentConfig: address(thread, ns, row.parent) } : {}),
    };
  }

  async getTuple(config: RunnableConfig): Promise<CheckpointTuple | undefined> {
    const { thread, ns } = place(config);
    const id = getCheckpointId(config);
    const [row] = id
      ? this.sql.exec<Row>("SELECT * FROM checkpoints WHERE thread = ? AND ns = ? AND id = ?", thread, ns, id).toArray()
      : this.sql.exec<Row>("SELECT * FROM checkpoints WHERE thread = ? AND ns = ? ORDER BY id DESC LIMIT 1", thread, ns).toArray();
    return row && this.tuple(thread, ns, row);
  }

  async *list(config: RunnableConfig, options: CheckpointListOptions = {}): AsyncGenerator<CheckpointTuple> {
    const { thread, ns } = place(config);
    const before = (options.before?.configurable?.checkpoint_id as string | undefined) ?? "\uffff";
    let left = options.limit ?? Infinity;
    for (const row of this.sql.exec<Row>("SELECT * FROM checkpoints WHERE thread = ? AND ns = ? AND id < ? ORDER BY id DESC", thread, ns, before).toArray()) {
      if (left <= 0) return;
      const tuple = await this.tuple(thread, ns, row);
      const metadata = tuple.metadata as Record<string, unknown> | undefined;
      if (options.filter && !Object.entries(options.filter).every(([key, value]) => metadata?.[key] === value)) continue;
      left--;
      yield tuple;
    }
  }

  async put(config: RunnableConfig, checkpoint: Checkpoint, metadata: CheckpointMetadata): Promise<RunnableConfig> {
    const { thread, ns } = place(config);
    const [[kind, data], [metaKind, meta]] = await Promise.all([this.serde.dumpsTyped(checkpoint), this.serde.dumpsTyped(metadata)]);
    this.sql.exec("INSERT OR REPLACE INTO checkpoints VALUES (?, ?, ?, ?, ?, ?, ?, ?)", thread, ns, checkpoint.id, getCheckpointId(config) || null, kind, bytes(data), metaKind, bytes(meta));
    return address(thread, ns, checkpoint.id);
  }

  async putWrites(config: RunnableConfig, writes: PendingWrite[], task: string, path = ""): Promise<void> {
    const { thread, ns } = place(config);
    const id = getCheckpointId(config);
    const packed = await Promise.all(writes.map(async ([channel, value]) => ({ channel, value: await this.serde.dumpsTyped(value) })));
    packed.forEach(({ channel, value: [kind, data] }, i) => {
      // Special channels, such as errors, have fixed negative numbers and may be replaced. Normal writes are kept as first saved.
      const index = WRITES_IDX_MAP[channel] ?? i;
      this.sql.exec(`INSERT OR ${index < 0 ? "REPLACE" : "IGNORE"} INTO writes VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`, thread, ns, id, task, index, channel, kind, bytes(data), path);
    });
  }

  async deleteThread(thread: string): Promise<void> {
    this.sql.exec("DELETE FROM checkpoints WHERE thread = ?", thread);
    this.sql.exec("DELETE FROM writes WHERE thread = ?", thread);
  }
}

const bytes = (data: Uint8Array): ArrayBuffer => data.slice().buffer as ArrayBuffer;
