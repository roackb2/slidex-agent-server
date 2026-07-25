import assert from "node:assert/strict";

/**
 * In-memory stand-in for the PostgREST surface this adapter uses.
 *
 * Shared by the adapter's own tests and by the Heddle conformance suite so both
 * exercise the same query semantics. Ordering follows Heddle's documented
 * canonical catalog order -- pinned descending, updatedAt descending, then id
 * ascending under binary collation.
 */
export type AgentSessionRecord = {
  session_id: string;
  user_id: string;
  revision: number;
  name: string;
  workspace_id: string | null;
  retention: string | null;
  pinned: boolean;
  archived_at: string | null;
  session_created_at: string;
  session_updated_at: string;
  catalog: unknown;
  record: unknown;
  record_format: number;
};

export type QueryResult = {
  data: unknown;
  error: { code?: string; message: string } | null;
};

type Filter = {
  column: keyof AgentSessionRecord;
  kind: "eq" | "is-null" | "not-null";
  value?: unknown;
};

export class InMemoryAgentSessionDatabase {
  readonly rows = new Map<string, AgentSessionRecord>();
  unscopedQueryCount = 0;

  from(table: string): InMemoryQuery {
    assert.equal(table, "agent_session_records");
    return new InMemoryQuery(this);
  }
}

class InMemoryQuery implements PromiseLike<QueryResult> {
  private operation: "select" | "insert" | "update" | "delete" = "select";
  private payload?: Partial<AgentSessionRecord>;
  private readonly filters: Filter[] = [];
  private cursorFilter?: string;
  private rowLimit?: number;

  constructor(private readonly database: InMemoryAgentSessionDatabase) {}

  select(_columns: string): this {
    return this;
  }

  insert(row: AgentSessionRecord): this {
    this.operation = "insert";
    this.payload = row;
    return this;
  }

  update(row: Partial<AgentSessionRecord>): this {
    this.operation = "update";
    this.payload = row;
    return this;
  }

  delete(): this {
    this.operation = "delete";
    return this;
  }

  eq(column: keyof AgentSessionRecord, value: unknown): this {
    this.filters.push({ column, kind: "eq", value });
    return this;
  }

  is(column: keyof AgentSessionRecord, value: null): this {
    assert.equal(value, null);
    this.filters.push({ column, kind: "is-null" });
    return this;
  }

  not(column: keyof AgentSessionRecord, operator: "is", value: null): this {
    assert.equal(operator, "is");
    assert.equal(value, null);
    this.filters.push({ column, kind: "not-null" });
    return this;
  }

  or(filter: string): this {
    this.cursorFilter = filter;
    return this;
  }

  order(_column: keyof AgentSessionRecord, _options: { ascending: boolean }): this {
    return this;
  }

  limit(limit: number): this {
    this.rowLimit = limit;
    return this;
  }

  maybeSingle(): Promise<QueryResult> {
    return this.execute().then((result) => {
      const rows = Array.isArray(result.data) ? result.data : [];
      return { ...result, data: rows[0] ?? null };
    });
  }

  then<TResult1 = QueryResult, TResult2 = never>(
    onfulfilled?: ((value: QueryResult) => TResult1 | PromiseLike<TResult1>) | null,
    onrejected?: ((reason: unknown) => TResult2 | PromiseLike<TResult2>) | null
  ): Promise<TResult1 | TResult2> {
    return this.execute().then(onfulfilled, onrejected);
  }

  private async execute(): Promise<QueryResult> {
    await Promise.resolve();
    if (this.operation === "insert") {
      return this.executeInsert();
    }

    this.assertUserScope();
    const matched = [...this.database.rows.values()].filter((row) => (
      this.matchesFilters(row) && this.matchesCursor(row)
    ));
    if (this.operation === "update") {
      return this.executeUpdate(matched);
    }
    if (this.operation === "delete") {
      return this.executeDelete(matched);
    }

    const ordered = matched.sort(compareRows);
    return {
      data: this.rowLimit === undefined
        ? ordered
        : ordered.slice(0, this.rowLimit),
      error: null
    };
  }

  private executeInsert(): QueryResult {
    const row = this.payload as AgentSessionRecord | undefined;
    if (!row?.user_id) {
      this.database.unscopedQueryCount += 1;
      throw new Error("Insert omitted its verified user scope");
    }
    if (this.database.rows.has(row.session_id)) {
      return {
        data: null,
        error: { code: "23505", message: "duplicate key" }
      };
    }
    this.database.rows.set(row.session_id, structuredClone(row));
    return { data: null, error: null };
  }

  private executeUpdate(rows: AgentSessionRecord[]): QueryResult {
    const updated = rows.map((row) => {
      const next = { ...row, ...structuredClone(this.payload ?? {}) };
      this.database.rows.set(next.session_id, next);
      return next;
    });
    return { data: updated, error: null };
  }

  private executeDelete(rows: AgentSessionRecord[]): QueryResult {
    rows.forEach((row) => this.database.rows.delete(row.session_id));
    return { data: rows, error: null };
  }

  private assertUserScope(): void {
    if (!this.filters.some(({ column, kind }) => (
      column === "user_id" && kind === "eq"
    ))) {
      this.database.unscopedQueryCount += 1;
      throw new Error("Query omitted its verified user scope");
    }
  }

  private matchesFilters(row: AgentSessionRecord): boolean {
    return this.filters.every((filter) => {
      if (filter.kind === "is-null") {
        return row[filter.column] === null;
      }
      if (filter.kind === "not-null") {
        return row[filter.column] !== null;
      }
      return row[filter.column] === filter.value;
    });
  }

  private matchesCursor(row: AgentSessionRecord): boolean {
    if (!this.cursorFilter) {
      return true;
    }
    const pinned = this.cursorFilter.includes("pinned.eq.true");
    const updatedAt = captureLiteral(
      this.cursorFilter,
      /session_updated_at\.eq\."([^"]+)"/
    );
    const id = captureLiteral(this.cursorFilter, /session_id\.gt\."([^"]+)"/);
    // Comparisons use the same binary collation as the ordering above. JS
    // string operators compare UTF-16 code units, which disagrees with UTF-8
    // byte order for astral characters and would make the fake's filter and
    // its sort contradict each other.
    return (
      row.pinned === pinned
      && row.session_updated_at === updatedAt
      && compareBinary(row.session_id, id) > 0
    ) || (
      row.pinned === pinned
      && compareBinary(row.session_updated_at, updatedAt) < 0
    ) || (
      pinned && row.pinned === false
    );
  }
}

function captureLiteral(value: string, pattern: RegExp): string {
  const match = pattern.exec(value);
  assert.ok(match?.[1], `Expected ${pattern} in ${value}`);
  return match[1];
}

function compareRows(left: AgentSessionRecord, right: AgentSessionRecord): number {
  if (left.pinned !== right.pinned) {
    return left.pinned ? -1 : 1;
  }
  return compareBinary(right.session_updated_at, left.session_updated_at)
    || compareBinary(left.session_id, right.session_id);
}

/**
 * Heddle's canonical catalog order is defined under binary/C collation, not the
 * host locale. `localeCompare` agrees for ASCII identifiers and diverges for
 * UTF-8 ones, which is exactly the tie the conformance suite exercises.
 */
function compareBinary(left: string, right: string): number {
  return Buffer.compare(Buffer.from(left, "utf8"), Buffer.from(right, "utf8"));
}

