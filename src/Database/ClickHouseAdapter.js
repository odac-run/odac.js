'use strict'

const {DIALECT, quoteIdent} = require('./ClickHouse')

// A statement that returns rows, after any leading whitespace and comments. The alternatives
// start with different characters and a block comment ends at its first `*/`, so the pattern
// has one way to match and stays linear on any input.
const LEADING_READ = /^(?:\s|--[^\n]*(?:\n|$)|\/\*(?:[^*]|\*(?!\/))*\*\/)*(?:select|show|describe|desc|exists|with)\b/i

/**
 * Thin connection adapter over `@clickhouse/client` for ODAC.
 *
 * Why not Knex: Knex has no first-party ClickHouse dialect, and ClickHouse's OLAP model
 * (no row-level UPDATE/DELETE transactions, no FK, batch-insert-oriented writes) does not
 * map onto the SQL query builder. Rather than fake a full Knex surface, this adapter exposes
 * the narrow, honest set of operations ODAC actually needs against ClickHouse:
 *   - raw(sql, params?)        → run any statement (auto-routes reads vs. DDL/commands)
 *   - query(sql, params?)      → SELECT/SHOW/DESCRIBE returning rows
 *   - stream(sql, params?, {signal}?) → async iterator of rows, never buffers the result
 *   - exec(sql, params?)       → DDL / commands with no result set
 *   - insert(table, rows)      → batch INSERT (the one write pattern ClickHouse is built for)
 *   - hasTable(name) / columnInfo(name) → introspection for the migration engine
 *
 * Marked with `_odacDialect = 'clickhouse'` so Database.js, Migration and WriteBuffer can
 * branch away from their SQL/Knex code paths. The client is created lazily on first use so
 * merely constructing the adapter (e.g. in tests) never opens a socket.
 *
 * Parameters use ClickHouse's native server-side binding: typed `{name:Type}` placeholders in
 * the SQL and a plain object of values, sent as `query_params`. The server parses each value as
 * its declared type, so values never become SQL text.
 */
class ClickHouseAdapter {
  /**
   * @param {object} config - Normalized connection config {url, host, port, user, password, database, ...}
   * @param {string} key - Connection key (e.g. 'analytics')
   */
  constructor(config, key) {
    this._config = config
    this._client = null
    this._odacDialect = DIALECT
    this._odacConnectionKey = key
    // Mirrors the shape Knex exposes (knex.client.config.client) so dialect checks that read
    // `.client.config.client` still resolve for adapters that slip through a generic code path.
    this.client = {config: {client: DIALECT}}
  }

  /**
   * Lazily constructs the underlying @clickhouse/client instance.
   * @returns {object} ClickHouse client
   */
  _conn() {
    if (this._client) return this._client

    let createClient
    try {
      ;({createClient} = require('@clickhouse/client'))
    } catch {
      throw new Error('Database driver "@clickhouse/client" is not installed. Run: npm install @clickhouse/client')
    }

    const c = this._config
    const options = {
      username: c.user || c.username || 'default',
      password: c.password || '',
      database: c.database || 'default'
    }

    // Accept either an explicit url, or host/port assembled into an HTTP endpoint (CH default 8123).
    if (c.url) {
      options.url = c.url
    } else {
      const protocol = c.protocol || 'http'
      const host = c.host || '127.0.0.1'
      const port = c.port || 8123
      options.url = `${protocol}://${host}:${port}`
    }

    if (c.request_timeout || c.requestTimeout) options.request_timeout = c.request_timeout || c.requestTimeout

    this._client = createClient(options)
    return this._client
  }

  /**
   * Detects whether a statement returns rows (SELECT/SHOW/DESCRIBE/EXISTS/WITH) vs. a command.
   * Leading `--` and block comments are skipped, so a commented read is not sent to exec(),
   * which would return no rows.
   * @param {string} sql
   * @returns {boolean}
   */
  _isRead(sql) {
    return LEADING_READ.test(sql)
  }

  /**
   * Runs any SQL statement, auto-routing reads to query() and everything else to exec().
   * Mirrors the `knex.raw(sql, bindings)` entry point used across ODAC (connection test, seeds,
   * tracking). Bind values with typed placeholders:
   *   raw('SELECT count() AS n FROM hits WHERE site = {site:String} AND t >= {from:DateTime64(3)}', {site, from})
   * @param {string} sql
   * @param {Object<string, *>} [params] - Values for the `{name:Type}` placeholders
   * @returns {Promise<Array<object>|void>} Rows for reads; undefined for commands
   */
  async raw(sql, params) {
    return this._isRead(sql) ? this.query(sql, params) : this.exec(sql, params)
  }

  /**
   * Executes a read query and returns rows as plain objects.
   * @param {string} sql
   * @param {Object<string, *>} [params] - Values for the `{name:Type}` placeholders
   * @returns {Promise<Array<object>>}
   */
  async query(sql, params) {
    const resultSet = await this._conn().query({query: sql, format: 'JSONEachRow', ...bindParams(params)})
    return resultSet.json()
  }

  /**
   * Streams the rows of a read query one at a time, without holding the result in memory.
   * Why: query() buffers the whole result set; an export or a backfill over millions of rows
   * would hold all of them at once. Rows are decoded as they arrive (JSONEachRow).
   *
   * The query is sent on the first iteration. Leaving the loop early (break, return, throw)
   * closes the response, which releases the socket. `signal` cancels the request while it is
   * in flight, e.g. when the client that asked for an export disconnects.
   *
   *   for await (const row of Odac.DB.analytics.stream('SELECT * FROM hits WHERE site = {s:String}', {s})) { ... }
   *   Readable.from(Odac.DB.analytics.stream(sql, params)).pipe(transform).pipe(res)
   * @param {string} sql - A read statement (SELECT / WITH / SHOW / DESCRIBE / EXISTS)
   * @param {Object<string, *>} [params] - Values for the `{name:Type}` placeholders
   * @param {{signal?: AbortSignal}} [options]
   * @returns {AsyncGenerator<object>} Row objects
   */
  async *stream(sql, params, options = {}) {
    if (!this._isRead(sql)) throw new TypeError('ODAC ClickHouse: stream() takes a read statement (SELECT, WITH, SHOW, DESCRIBE, EXISTS).')
    const request = {query: sql, format: 'JSONEachRow', ...bindParams(params)}
    if (options?.signal) request.abort_signal = options.signal

    const resultSet = await this._conn().query(request)
    try {
      for await (const rows of resultSet.stream()) {
        for (const row of rows) yield row.json()
      }
    } finally {
      // Idempotent after a full read; on an early exit it destroys the response stream.
      resultSet.close()
    }
  }

  /**
   * Executes a DDL statement or command with no result set.
   * @param {string} sql
   * @param {Object<string, *>} [params] - Values for the `{name:Type}` placeholders
   * @returns {Promise<void>}
   */
  async exec(sql, params) {
    await this._conn().command({query: sql, ...bindParams(params)})
  }

  /**
   * Batch-inserts rows into a table — the write pattern ClickHouse is optimized for.
   * @param {string} table
   * @param {Array<object>} rows
   * @returns {Promise<void>}
   */
  async insert(table, rows) {
    if (!Array.isArray(rows) || rows.length === 0) return
    await this._conn().insert({table, values: rows, format: 'JSONEachRow'})
  }

  /**
   * Checks whether a table exists in the connection's database.
   * @param {string} tableName
   * @returns {Promise<boolean>}
   */
  async hasTable(tableName) {
    const rows = await this.query(`EXISTS TABLE ${quoteIdent(tableName)}`)
    return rows.length > 0 && Number(Object.values(rows[0])[0]) === 1
  }

  /**
   * Introspects a table's columns via system.columns, returning a Knex-columnInfo-shaped map
   * so the migration diff engine can compare desired vs. current column sets.
   * @param {string} tableName
   * @returns {Promise<Object<string, {type: string, nullable: boolean, defaultValue: *}>>}
   */
  async columnInfo(tableName) {
    const rows = await this.query(
      `SELECT name, type, default_expression FROM system.columns ` +
        `WHERE database = currentDatabase() AND table = ${literal(tableName)} ORDER BY position`
    )

    const info = {}
    for (const row of rows) {
      const rawType = String(row.type || '')
      const nullable = /^Nullable\(/.test(rawType)
      info[row.name] = {
        type: nullable ? rawType.replace(/^Nullable\((.*)\)$/, '$1') : rawType,
        nullable,
        defaultValue: row.default_expression || null
      }
    }
    return info
  }

  /**
   * Lists user tables in the connection's database (excludes system schemas).
   * @returns {Promise<string[]>}
   */
  async listTables() {
    const rows = await this.query(`SELECT name FROM system.tables WHERE database = currentDatabase()`)
    return rows.map(r => r.name)
  }

  /**
   * Closes the underlying client. Safe to call when the client was never opened.
   * @returns {Promise<void>}
   */
  async destroy() {
    if (this._client) {
      await this._client.close()
      this._client = null
    }
  }
}

// ClickHouse sends each value as an HTTP `param_<name>` field; the server accepts only these names.
const PARAM_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/

/**
 * Validates bind parameters and shapes them for @clickhouse/client.
 * Why: a positional array (Knex `?` style) or a mistyped name would otherwise reach the server
 * as an unset substitution, or silently be ignored. Failing here names the fix.
 * @param {Object<string, *>|undefined|null} params
 * @returns {{query_params?: Object<string, *>}}
 */
function bindParams(params) {
  if (params === undefined || params === null) return {}
  const proto = typeof params === 'object' ? Object.getPrototypeOf(params) : undefined
  if (proto !== Object.prototype && proto !== null) {
    throw new TypeError(
      'ODAC ClickHouse: parameters must be a plain object for typed placeholders, e.g. ' +
        "raw('SELECT * FROM t WHERE id = {id:UInt64}', {id: 42}). Positional ? bindings are not supported."
    )
  }
  const names = Object.keys(params)
  if (names.length === 0) return {}
  for (const name of names) {
    if (!PARAM_NAME.test(name)) throw new TypeError(`ODAC ClickHouse: invalid parameter name ${JSON.stringify(name)}.`)
  }
  return {query_params: params}
}

/**
 * Local single-quote literal helper for introspection queries (adapter-internal).
 * @param {string} value
 * @returns {string}
 */
function literal(value) {
  return "'" + String(value).replace(/\\/g, '\\\\').replace(/'/g, "''") + "'"
}

module.exports = ClickHouseAdapter
module.exports.bindParams = bindParams
