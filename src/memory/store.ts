import { mkdirSync, unlinkSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { homedir } from 'node:os';
import path from 'node:path';
import type DatabaseType from 'better-sqlite3';
import type { HierarchicalNSW as HierarchicalNSWType } from 'hnswlib-node';
import { chunkText } from '../chunker.js';
import { DEFAULT_MODEL, Embedder } from '../embedder.js';
import {
  extractCursorAgentIdFromSource,
  normalizeCursorAgentId,
} from './cursor-agent-id.js';
import {
  ensureChunksFts,
  FtsSearchBackend,
  HybridSearchBackend,
  VectorSearchBackend,
  type SearchOptions,
} from './search/index.js';

// Both better-sqlite3 and hnswlib-node are CommonJS native addons.
const require = createRequire(import.meta.url);
const Database = require('better-sqlite3') as typeof DatabaseType;
const { HierarchicalNSW } = require('hnswlib-node') as typeof import('hnswlib-node');

const INDEX_FILE = 'index.bin';
const DB_FILE = 'memory.db';
const EMBED_BATCH = 32;

export function defaultHome(): string {
  return process.env.MEMGREP_HOME ?? path.join(homedir(), '.memgrep');
}

export interface ChatInput {
  title: string;
  project: string;
  content: string;
  /** Origin file path; used to detect re-ingestion of a chat that has grown. */
  source?: string;
  /** Which agent tool the chat came from, e.g. "cursor", "claude", "kiro", "copilot", "note". */
  tool?: string;
  /** Cursor SDK agent id when known (for Telegram /open resume). */
  cursorAgentId?: string;
  createdAt?: string;
  /** Last activity timestamp (file mtime); used to rank recency, not stored. */
  modifiedAt?: string;
}

export interface ChatSummary {
  id: number;
  title: string;
  project: string;
  tool: string;
  createdAt: string;
  chars: number;
  /** Present when this chat can be resumed as a live Cursor agent. */
  cursorAgentId?: string;
}

export interface ChatRecord extends ChatSummary {
  content: string;
  source: string | null;
}

export interface MemoryHit extends ChatSummary {
  score: number;
  snippet: string;
}

interface ChatRow {
  id: number;
  title: string;
  project: string;
  source: string | null;
  tool: string | null;
  cursor_agent_id: string | null;
  hash: string;
  content: string;
  created_at: string;
}

/**
 * Global chat memory: SQLite is the source of truth (chats, chunk text,
 * config), the HNSW index is a rebuildable search accelerator for the vectors.
 */
/** Default embedding width for {@link DEFAULT_MODEL}; used before the model is loaded. */
const DEFAULT_DIMENSIONS = 384;

export class MemoryStore {
  private readonly searcher: HybridSearchBackend;

  private constructor(
    private readonly dir: string,
    private readonly db: DatabaseType.Database,
    private readonly model: string,
    private embedder: Embedder | null,
    private hnsw: HierarchicalNSWType,
    private nextLabel: number,
    /** When true, reconcile or rebuild runs on the first vector-touching operation. */
    private healOnFirstVectorOp: boolean,
  ) {
    this.searcher = new HybridSearchBackend(
      new VectorSearchBackend({
        db: this.db,
        hnsw: () => this.hnsw,
        ensureReady: () => this.ensureVectorsReady(),
        chunkCount: () =>
          (this.db.prepare('SELECT COUNT(*) AS n FROM chunks').get() as { n: number }).n,
      }),
      new FtsSearchBackend(this.db),
    );
  }

  /**
   * Open the store. `heal: false` skips index repair and rebuild; use it for
   * commands that never touch vectors (list, show, copy, delete). Search and
   * ingest must open with healing enabled (the default).
   */
  static async open(
    dir: string = defaultHome(),
    options: { heal?: boolean } = {},
  ): Promise<MemoryStore> {
    const heal = options.heal ?? true;
    mkdirSync(dir, { recursive: true });
    const db = new Database(path.join(dir, DB_FILE));
    db.pragma('journal_mode = WAL');
    db.pragma('foreign_keys = ON');
    db.exec(`
      CREATE TABLE IF NOT EXISTS chats (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        title TEXT NOT NULL,
        project TEXT NOT NULL,
        source TEXT UNIQUE,
        hash TEXT NOT NULL,
        content TEXT NOT NULL,
        created_at TEXT NOT NULL,
        ingested_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS chunks (
        label INTEGER PRIMARY KEY,
        chat_id INTEGER NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
        chunk_index INTEGER NOT NULL,
        text TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS idx_chunks_chat ON chunks(chat_id);
      CREATE INDEX IF NOT EXISTS idx_chats_project ON chats(project);
    `);
    migrate(db);
    ensureChunksFts(db);

    const storedModel = getMeta(db, 'model');
    const model = storedModel ?? DEFAULT_MODEL;
    if (!storedModel) setMeta(db, 'model', model);
    const dimensions = Number(getMeta(db, 'dimensions') ?? DEFAULT_DIMENSIONS);

    const indexPath = path.join(dir, INDEX_FILE);
    const hnsw = new HierarchicalNSW('cosine', dimensions);

    const store = new MemoryStore(dir, db, model, null, hnsw, 0, false);
    if (existsSync(indexPath)) {
      try {
        await hnsw.readIndex(indexPath);
        store.deriveNextLabel(hnsw.getCurrentCount());
        if (heal) store.healOnFirstVectorOp = store.indexNeedsRepair();
      } catch (error) {
        // A truncated or foreign index.bin used to abort ingest. SQLite still
        // has the chunks, so drop the cache and rebuild on the first vector op.
        console.error(
          `memgrep: vector index at ${indexPath} could not be read (${
            error instanceof Error ? error.message : error
          }). Rebuilding from the database.`,
        );
        try {
          unlinkSync(indexPath);
        } catch {
          // The next open will try again if the file is still there.
        }
        hnsw.initIndex(1024);
        store.deriveNextLabel(0);
        if (heal) {
          const { n } = db.prepare('SELECT COUNT(*) AS n FROM chunks').get() as { n: number };
          store.healOnFirstVectorOp = n > 0;
        }
      }
    } else {
      hnsw.initIndex(1024);
      store.deriveNextLabel(0);
      if (heal) {
        const { n } = db.prepare('SELECT COUNT(*) AS n FROM chunks').get() as { n: number };
        store.healOnFirstVectorOp = n > 0;
      }
    }
    return store;
  }

  private indexNeedsRepair(): boolean {
    const { n, maxL } = this.chunkLabelStats();
    if (n === 0) return false;
    // Deleted chats leave gaps. A label past the live count is not proof the
    // vector is missing, but a huge gap means the index is sized for ids we
    // no longer use and should be packed.
    if (maxL + 1 > n * 2) return true;
    const indexed = this.indexedLabels();
    const labels = this.db.prepare('SELECT label FROM chunks').all() as { label: number }[];
    return labels.some((row) => !indexed.has(row.label));
  }

  private chunkLabelStats(): { n: number; maxL: number } {
    return this.db
      .prepare('SELECT COUNT(*) AS n, COALESCE(MAX(label), -1) AS maxL FROM chunks')
      .get() as { n: number; maxL: number };
  }

  private indexedLabels(): Set<number> {
    const list = (this.hnsw as HierarchicalNSWType & { getIdsList?: () => number[] }).getIdsList?.() ?? [];
    return new Set(list);
  }

  private vectorForLabel(label: number): number[] | undefined {
    try {
      const point = (this.hnsw as HierarchicalNSWType & { getPoint?: (id: number) => number[] }).getPoint?.(
        label,
      );
      return point && point.length > 0 ? point : undefined;
    } catch {
      return undefined;
    }
  }

  private async ensureEmbedder(): Promise<Embedder> {
    if (this.embedder) return this.embedder;
    this.embedder = await Embedder.create(this.model);
    setMeta(this.db, 'dimensions', String(this.embedder.dimensions));
    return this.embedder;
  }

  /** Heal the on-disk index before any embed. Does not load the model when nothing is missing. */
  private async repairIfNeeded(): Promise<void> {
    if (!this.healOnFirstVectorOp) return;
    this.healOnFirstVectorOp = false;
    const indexPath = path.join(this.dir, INDEX_FILE);
    if (existsSync(indexPath)) {
      await this.reconcile(true);
    } else {
      await this.rebuildFromDb();
    }
  }

  /** Load the embedding model if needed, then heal the index if that was deferred at open. */
  private async ensureVectorsReady(): Promise<Embedder> {
    await this.repairIfNeeded();
    return this.ensureEmbedder();
  }

  private deriveNextLabel(indexCount: number): void {
    const { maxLabel } = this.db
      .prepare('SELECT COALESCE(MAX(label), -1) AS maxLabel FROM chunks')
      .get() as { maxLabel: number };
    this.nextLabel = Math.max(indexCount, maxLabel + 1);
  }

  /**
   * SQLite commits per chat, but the HNSW index is only written on persist().
   * If a previous process died in between, the index on disk lags the
   * database. Labels are not a dense 0..count range (deletes leave gaps), so
   * membership is the HNSW id list, not `label >= count`. A large gap is packed
   * back to 0..n-1, copying vectors that are already stored and embedding only
   * the chunks the index does not have.
   */
  private async reconcile(heal: boolean): Promise<void> {
    const indexCount = this.hnsw.getCurrentCount();
    this.deriveNextLabel(indexCount);
    if (!heal) return;

    const rows = this.db
      .prepare('SELECT label, text FROM chunks ORDER BY chat_id, chunk_index, label')
      .all() as { label: number; text: string }[];
    if (rows.length === 0) return;

    const indexed = this.indexedLabels();
    const missing = rows.filter((row) => !indexed.has(row.label));
    const sparse = this.chunkLabelStats().maxL + 1 > rows.length * 2;
    if (missing.length === 0 && !sparse) return;

    if (sparse) {
      await this.packIndex(rows, indexed);
      return;
    }

    console.error(
      `memgrep: index is behind the database, re-embedding ${missing.length} missing chunk(s)...`,
    );
    const vectors = await this.embedBatched(missing.map((m) => m.text));
    for (let i = 0; i < missing.length; i++) {
      this.growToFit(missing[i].label + 1);
      this.hnsw.addPoint(vectors[i], missing[i].label);
    }
    await this.persist();
  }

  /** Rewrite chunk labels to 0..n-1 and rebuild HNSW at that size. */
  private async packIndex(
    rows: { label: number; text: string }[],
    indexed: Set<number>,
  ): Promise<void> {
    const reused: number[][] = [];
    const embedRows: { index: number; text: string }[] = [];
    for (let i = 0; i < rows.length; i++) {
      const cached = indexed.has(rows[i].label) ? this.vectorForLabel(rows[i].label) : undefined;
      if (cached) reused[i] = Array.from(cached);
      else embedRows.push({ index: i, text: rows[i].text });
    }
    console.error(
      `memgrep: packing vector index (${rows.length} chunks, embedding ${embedRows.length} missing)...`,
    );
    if (embedRows.length > 0) {
      const embedded = await this.embedBatched(embedRows.map((row) => row.text));
      for (let i = 0; i < embedRows.length; i++) reused[embedRows[i].index] = embedded[i];
    }

    const relabel = this.db.prepare('UPDATE chunks SET label = ? WHERE label = ?');
    const packLabels = this.db.transaction(() => {
      for (const row of rows) relabel.run(-1 - row.label, row.label);
      for (let i = 0; i < rows.length; i++) relabel.run(i, -1 - rows[i].label);
      this.db.exec("INSERT INTO chunks_fts(chunks_fts) VALUES('rebuild')");
    });
    packLabels();

    const capacity = Math.max(1024, nextPow2(rows.length));
    const dimensions = Number(getMeta(this.db, 'dimensions') ?? DEFAULT_DIMENSIONS);
    const packed = new HierarchicalNSW('cosine', dimensions);
    packed.initIndex(capacity);
    for (let i = 0; i < rows.length; i++) {
      packed.addPoint(reused[i], i);
    }
    this.hnsw = packed;
    this.nextLabel = rows.length;
    await this.persist();
  }

  /**
   * Add a chat. Returns the chat id, or null when skipped as unchanged.
   * A chat with the same `source` but different content is replaced.
   */
  async addChat(input: ChatInput): Promise<number | null> {
    await this.repairIfNeeded();
    const hash = sha256(input.content);
    const existing = input.source
      ? (this.db.prepare('SELECT id, hash FROM chats WHERE source = ?').get(input.source) as
          | { id: number; hash: string }
          | undefined)
      : (this.db.prepare('SELECT id, hash FROM chats WHERE hash = ?').get(hash) as
          | { id: number; hash: string }
          | undefined);
    if (existing?.hash === hash) return null;

    await this.ensureEmbedder();
    if (existing) this.deleteChat(existing.id);

    const pieces = chunkText(input.content);
    if (pieces.length === 0) return null;
    const vectors = await this.embedBatched(pieces);

    const now = new Date().toISOString();
    const cursorAgentId =
      normalizeCursorAgentId(input.cursorAgentId) ??
      extractCursorAgentIdFromSource(input.source);
    const { lastInsertRowid } = this.db
      .prepare(
        'INSERT INTO chats (title, project, source, tool, cursor_agent_id, hash, content, created_at, ingested_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
      )
      .run(
        input.title,
        input.project,
        input.source ?? null,
        input.tool ?? null,
        cursorAgentId ?? null,
        hash,
        input.content,
        input.createdAt ?? now,
        now,
      );
    const chatId = Number(lastInsertRowid);

    const insertChunk = this.db.prepare(
      'INSERT INTO chunks (label, chat_id, chunk_index, text) VALUES (?, ?, ?, ?)',
    );
    for (let i = 0; i < pieces.length; i++) {
      const label = this.nextLabel++;
      this.growToFit(this.nextLabel);
      this.hnsw.addPoint(vectors[i], label);
      insertChunk.run(label, chatId, i, pieces[i]);
    }
    return chatId;
  }

  listChats(project?: string): ChatSummary[] {
    const rows = (
      project
        ? this.db
            .prepare('SELECT * FROM chats WHERE project = ? ORDER BY created_at DESC')
            .all(project)
        : this.db.prepare('SELECT * FROM chats ORDER BY created_at DESC').all()
    ) as ChatRow[];
    return rows.map(toSummary);
  }

  getChat(id: number): ChatRecord | undefined {
    const row = this.db.prepare('SELECT * FROM chats WHERE id = ?').get(id) as ChatRow | undefined;
    if (!row) return undefined;
    return {
      ...toSummary(row),
      content: row.content,
      source: row.source,
    };
  }

  /** Persist / refresh the Cursor SDK agent id for a remembered chat. */
  setCursorAgentId(chatId: number, agentId: string): boolean {
    const normalized = normalizeCursorAgentId(agentId);
    if (!normalized) return false;
    const { changes } = this.db
      .prepare('UPDATE chats SET cursor_agent_id = ? WHERE id = ?')
      .run(normalized, chatId);
    return changes > 0;
  }

  /** How a candidate chat relates to what is stored, keyed by its source path. */
  sourceStatus(source: string, content: string): 'new' | 'ingested' | 'changed' {
    const row = this.db.prepare('SELECT hash FROM chats WHERE source = ?').get(source) as
      | { hash: string }
      | undefined;
    if (!row) return 'new';
    return row.hash === sha256(content) ? 'ingested' : 'changed';
  }

  deleteChat(id: number): boolean {
    const labels = this.db.prepare('SELECT label FROM chunks WHERE chat_id = ?').all(id) as {
      label: number;
    }[];
    for (const { label } of labels) {
      try {
        this.hnsw.markDelete(label);
      } catch {
        // Label may be missing if the index was rebuilt; SQLite remains authoritative.
      }
    }
    const { changes } = this.db.prepare('DELETE FROM chats WHERE id = ?').run(id);
    return changes > 0;
  }

  /**
   * Hybrid recall: HNSW semantic neighbors + FTS5/BM25 keyword hits, fused with
   * reciprocal rank fusion. Exact ids and error strings benefit from the keyword
   * path; meaning-based queries still ride the vector path.
   *
   * Pass `{ mode: 'vector' | 'keyword' }` to force a single backend (tests / debug).
   */
  async search(query: string, k = 5, options: SearchOptions = {}): Promise<MemoryHit[]> {
    const chatCount = (this.db.prepare('SELECT COUNT(*) AS n FROM chats').get() as { n: number }).n;
    if (chatCount === 0) return [];

    const mode = options.mode ?? 'hybrid';
    // Keyword-only can skip loading the embedding model.
    if (mode !== 'keyword') {
      await this.ensureVectorsReady();
    }

    const fetchK = Math.min(Math.max(k * 4, k), chatCount);
    const hits = await this.searcher.searchWithMode(query, fetchK, mode);
    return hits.slice(0, k).map((hit) => ({
      id: hit.chatId,
      title: hit.title,
      project: hit.project,
      tool: hit.tool,
      createdAt: hit.createdAt,
      chars: hit.chars,
      score: hit.score,
      snippet: hit.snippet,
    }));
  }

  /** Delete every chat and reset the vector index. Returns the number of chats removed. */
  deleteAll(): number {
    const { n } = this.db.prepare('SELECT COUNT(*) AS n FROM chats').get() as { n: number };
    this.db.exec('DELETE FROM chats'); // cascades to chunks
    this.hnsw.initIndex(1024);
    this.nextLabel = 0;
    return n;
  }

  /** Persist a small piece of CLI state (e.g. last recall results). */
  setState(key: string, value: string): void {
    setMeta(this.db, `state:${key}`, value);
  }

  getState(key: string): string | undefined {
    return getMeta(this.db, `state:${key}`);
  }

  /** Write the HNSW index to disk. Call after mutations. */
  async persist(): Promise<void> {
    await this.hnsw.writeIndex(path.join(this.dir, INDEX_FILE));
  }

  close(): void {
    this.db.close();
  }

  /** Re-embed every chunk in SQLite into a fresh HNSW index. */
  private async rebuildFromDb(): Promise<void> {
    const rows = this.db.prepare('SELECT label, text FROM chunks ORDER BY label').all() as {
      label: number;
      text: string;
    }[];
    if (rows.length === 0) return;
    const vectors = await this.embedBatched(rows.map((r) => r.text));
    for (let i = 0; i < rows.length; i++) {
      this.nextLabel = Math.max(this.nextLabel, rows[i].label + 1);
      this.growToFit(rows[i].label + 1);
      this.hnsw.addPoint(vectors[i], rows[i].label);
    }
    await this.persist();
  }

  private async embedBatched(texts: string[]): Promise<number[][]> {
    const embedder = await this.ensureEmbedder();
    const vectors: number[][] = [];
    for (let i = 0; i < texts.length; i += EMBED_BATCH) {
      vectors.push(...(await embedder.embed(texts.slice(i, i + EMBED_BATCH))));
    }
    return vectors;
  }

  /**
   * Grow the index so it can hold `needed` elements. Always asks the index
   * for its true capacity rather than tracking it separately; a tracked
   * number can drift from reality if a previous process died before persist.
   */
  private growToFit(needed: number): void {
    const max = this.hnsw.getMaxElements();
    if (needed > max) {
      this.hnsw.resizeIndex(Math.max(max * 2, needed));
    }
  }
}

function toSummary(row: ChatRow & { chars?: number }): ChatSummary {
  const cursorAgentId =
    normalizeCursorAgentId(row.cursor_agent_id) ?? extractCursorAgentIdFromSource(row.source);
  return {
    id: row.id,
    title: row.title,
    project: row.project,
    tool: row.tool ?? 'unknown',
    createdAt: row.created_at,
    chars: row.chars ?? row.content.length,
    ...(cursorAgentId ? { cursorAgentId } : {}),
  };
}

/** Additive schema migrations for stores created by older versions. */
function migrate(db: DatabaseType.Database): void {
  const columns = db.prepare("PRAGMA table_info('chats')").all() as { name: string }[];
  if (!columns.some((c) => c.name === 'tool')) {
    db.exec("ALTER TABLE chats ADD COLUMN tool TEXT");
    // Everything ingested before multi-tool support came from Cursor transcripts.
    db.exec("UPDATE chats SET tool = 'cursor' WHERE source IS NOT NULL");
  }
  if (!columns.some((c) => c.name === 'cursor_agent_id')) {
    db.exec('ALTER TABLE chats ADD COLUMN cursor_agent_id TEXT');
    const rows = db
      .prepare(
        "SELECT id, source FROM chats WHERE source IS NOT NULL AND (cursor_agent_id IS NULL OR cursor_agent_id = '')",
      )
      .all() as { id: number; source: string }[];
    const update = db.prepare('UPDATE chats SET cursor_agent_id = ? WHERE id = ?');
    for (const row of rows) {
      const agentId = extractCursorAgentIdFromSource(row.source);
      if (agentId) update.run(agentId, row.id);
    }
  }
}

function nextPow2(n: number): number {
  let capacity = 1;
  while (capacity < n) capacity *= 2;
  return capacity;
}

function sha256(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

function getMeta(db: DatabaseType.Database, key: string): string | undefined {
  const row = db.prepare('SELECT value FROM meta WHERE key = ?').get(key) as
    | { value: string }
    | undefined;
  return row?.value;
}

function setMeta(db: DatabaseType.Database, key: string, value: string): void {
  db.prepare('INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(
    key,
    value,
  );
}
