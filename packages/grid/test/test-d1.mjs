import { DatabaseSync } from "node:sqlite";

class PreparedStatement {
  constructor(owner, sql, values = []) {
    this.owner = owner;
    this.sql = sql;
    this.values = values;
  }

  bind(...values) {
    return new PreparedStatement(this.owner, this.sql, values);
  }

  all() {
    return Promise.resolve(this.owner.execute(this));
  }

  first(column) {
    const start = this.owner.clock();
    this.owner.countQuery();
    this.owner.checkParameters(this.values);
    const row = this.owner.db.prepare(this.sql).get(...this.values) || null;
    this.owner.recordRows(row ? [row] : []);
    this.owner.recordDuration(start);
    return Promise.resolve(column && row ? row[column] : row);
  }

  run() {
    return Promise.resolve(this.owner.execute(this));
  }
}

/** Minimal D1-compatible wrapper backed by SQLite. */
export class TestD1 {
  constructor({clock=()=>performance.now()}={}) {
    this.db = new DatabaseSync(":memory:");
    this.clock = clock;
    this.queryCount = 0;
    this.queryLimit = Infinity;
    this.parameterLimit = 100;
    this.resultRows = 0;
    this.resultBytes = 0;
    this.resultRowLimit = Infinity;
    this.resultByteLimit = Infinity;
    this.queryResultByteLimit = 50 * 1024 * 1024;
    this.queryDurationLimitMs = 30_000;
    this.maxQueryBytes = 0;
    this.maxQueryDurationMs = 0;
    this.lastInvocation = { queries: 0, rows: 0, bytes: 0, maxQueryBytes: 0, maxQueryDurationMs: 0 };
  }

  prepare(sql) {
    return new PreparedStatement(this, sql);
  }

  countQuery() {
    this.queryCount++;
    if (this.queryCount > this.queryLimit) {
      throw new Error(`D1 query ceiling exceeded: ${this.queryCount} > ${this.queryLimit}`);
    }
  }

  checkParameters(values) {
    if (values.length > this.parameterLimit) {
      throw new Error(`D1 bound-parameter ceiling exceeded: ${values.length} > ${this.parameterLimit}`);
    }
  }

  recordRows(rows) {
    const bytes = Buffer.byteLength(JSON.stringify(rows), "utf8");
    this.resultRows += rows.length;
    this.resultBytes += bytes;
    this.maxQueryBytes = Math.max(this.maxQueryBytes, bytes);
    if (bytes > this.queryResultByteLimit) {
      throw new Error(`D1 result-size ceiling exceeded: ${bytes} > ${this.queryResultByteLimit}`);
    }
    if (this.resultRows > this.resultRowLimit) {
      throw new Error(`D1 result-row ceiling exceeded: ${this.resultRows} > ${this.resultRowLimit}`);
    }
    if (this.resultBytes > this.resultByteLimit) {
      throw new Error(`D1 result-byte ceiling exceeded: ${this.resultBytes} > ${this.resultByteLimit}`);
    }
  }

  beginInvocation(limit = 50, resultLimits = {}) {
    this.queryCount = 0;
    this.queryLimit = limit;
    this.resultRows = 0;
    this.resultBytes = 0;
    this.resultRowLimit = Number.isFinite(resultLimits.rows) ? resultLimits.rows : Infinity;
    this.resultByteLimit = Number.isFinite(resultLimits.bytes) ? resultLimits.bytes : Infinity;
    this.maxQueryBytes = 0;
    this.maxQueryDurationMs = 0;
  }

  recordDuration(start) {
    const duration = this.clock() - start;
    this.maxQueryDurationMs = Math.max(this.maxQueryDurationMs, duration);
    if (duration > this.queryDurationLimitMs) {
      throw new Error(`D1 query-duration ceiling exceeded: ${duration} > ${this.queryDurationLimitMs}`);
    }
  }

  finishInvocation() {
    const used = this.queryCount;
    this.lastInvocation = { queries: used, rows: this.resultRows, bytes: this.resultBytes,
      maxQueryBytes: this.maxQueryBytes, maxQueryDurationMs: this.maxQueryDurationMs };
    this.queryCount = 0;
    this.queryLimit = Infinity;
    this.resultRows = 0;
    this.resultBytes = 0;
    this.resultRowLimit = Infinity;
    this.resultByteLimit = Infinity;
    return used;
  }

  execute(prepared) {
    const start = this.clock();
    this.countQuery();
    this.checkParameters(prepared.values);
    const statement = this.db.prepare(prepared.sql);
    if (/^\s*(SELECT|WITH|PRAGMA)\b/i.test(prepared.sql)) {
      const results = statement.all(...prepared.values);
      this.recordRows(results);
      this.recordDuration(start);
      return { success: true, results, meta: {} };
    }
    const meta = statement.run(...prepared.values);
    this.recordDuration(start);
    return {
      success: true,
      results: [],
      meta: { changes: Number(meta.changes), last_row_id: Number(meta.lastInsertRowid) }
    };
  }

  async batch(statements) {
    const start = this.clock();
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const results = statements.map(statement => this.execute(statement));
      this.recordDuration(start);
      this.db.exec("COMMIT");
      return results;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  close() {
    this.db.close();
  }
}
