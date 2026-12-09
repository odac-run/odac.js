'use strict'

const path = require('node:path')
const fs = require('node:fs')
const os = require('node:os')
const knex = require('knex')
const Migration = require('../../../src/Database/Migration')
const {canonicalSqlType} = Migration

// A connection-less PostgreSQL Knex: compiles DDL to SQL without opening a socket.
const pgCompiler = knex({client: 'pg'})

/**
 * Fake PostgreSQL connection for the diff/apply paths: records compiled DDL instead of running it.
 * @param {object} [rawResults] - Map of SQL fragment -> {rows} returned by raw()
 */
function fakePg(rawResults = {}) {
  const ddl = []
  const conn = {
    client: {config: {client: 'pg'}},
    raw: jest.fn(async sql => {
      for (const [fragment, result] of Object.entries(rawResults)) {
        if (sql.includes(fragment)) return result
      }
      return {rows: []}
    }),
    schema: {
      alterTable: async (table, cb) => {
        ddl.push(pgCompiler.schema.alterTable(table, cb).toString())
      }
    }
  }
  return {conn, ddl}
}

afterAll(async () => {
  await pgCompiler.destroy()
})

describe('canonicalSqlType()', () => {
  it.each([
    ['text[]', 'text[]'],
    ['TEXT []', 'text[]'],
    ['int[3][3]', 'integer[]'],
    ['integer ARRAY', 'integer[]'],
    ['integer array[4]', 'integer[]'],
    ['int4', 'integer'],
    ['int2', 'smallint'],
    ['int8', 'bigint'],
    ['float8', 'double precision'],
    ['bool', 'boolean'],
    ['varchar( 64 )[]', 'character varying(64)[]'],
    ['decimal(10,2)', 'numeric(10, 2)'],
    ['timestamptz', 'timestamp with time zone'],
    ['timestamptz(3)', 'timestamp(3) with time zone'],
    ['timestamp (3) WITH  time zone', 'timestamp(3) with time zone'],
    ['timestamp', 'timestamp without time zone'],
    ['timetz', 'time with time zone'],
    ['jsonb', 'jsonb']
  ])('%s -> %s', (input, expected) => {
    expect(canonicalSqlType(input)).toBe(expected)
  })

  it('keeps distinct types distinct', () => {
    expect(canonicalSqlType('text[]')).not.toBe(canonicalSqlType('text'))
    expect(canonicalSqlType('varchar(64)')).not.toBe(canonicalSqlType('varchar(65)'))
    expect(canonicalSqlType('timestamptz')).not.toBe(canonicalSqlType('timestamp'))
  })
})

describe('Migration specificType comparison (PostgreSQL)', () => {
  // information_schema reports every array column as data_type ARRAY; format_type() is exact.
  const arrayColumn = {type: 'ARRAY', rawType: 'text[]', maxLength: null, nullable: true, defaultValue: null}

  it('does not alter an unchanged array column', () => {
    expect(Migration._columnNeedsAlter({type: 'specificType', length: 'text[]'}, arrayColumn)).toBe(false)
    expect(Migration._isNarrowingAlter({type: 'specificType', length: 'text[]'}, arrayColumn)).toBe(false)
  })

  it('does not alter when the schema uses an alias of the stored type', () => {
    const current = {type: 'integer', rawType: 'integer', nullable: true, defaultValue: null}
    expect(Migration._columnNeedsAlter({type: 'specificType', length: 'int4'}, current)).toBe(false)
  })

  it('alters (as narrowing) when the array element type changes', () => {
    const desired = {type: 'specificType', length: 'integer[]'}
    expect(Migration._columnNeedsAlter(desired, arrayColumn)).toBe(true)
    expect(Migration._isNarrowingAlter(desired, arrayColumn)).toBe(true)
  })

  it('reads the declared type of each column through format_type()', async () => {
    const {conn} = fakePg({format_type: {rows: [{name: 'subdomain', type: 'text[]'}]}})
    const types = await Migration._introspectRawTypesPG(conn, 'domain')
    expect(types).toEqual({subdomain: 'text[]'})
    expect(conn.raw.mock.calls[0][1]).toEqual(['domain'])
  })
})

describe('Migration index introspection (PostgreSQL)', () => {
  it('aggregates column names as text[] and skips expression and partial indexes', async () => {
    const {conn} = fakePg({pg_index: {rows: []}})
    await Migration._introspectIndexesPG(conn, 'domain')
    const sql = conn.raw.mock.calls[0][0]
    expect(sql).toContain('a.attname::text ORDER BY k.ord')
    expect(sql).toContain('ix.indexprs IS NULL')
    expect(sql).toContain('ix.indpred IS NULL')
  })

  it('skips covering indexes, whose INCLUDE columns are no part of the key', async () => {
    const {conn} = fakePg({pg_index: {rows: []}})
    await Migration._introspectIndexesPG(conn, 'domain')
    expect(conn.raw.mock.calls[0][0]).toContain('ix.indnkeyatts = ix.indnatts')
  })

  it('marks ownership by the Knex-derived name, including the 63-byte clip', async () => {
    const longCols = ['a_very_long_column_name_one', 'a_very_long_column_name_two']
    const longName = `domain_${longCols.join('_')}_index`.slice(0, 63)
    const {conn} = fakePg({
      pg_index: {
        rows: [
          {index_name: 'domain_app_index', is_unique: false, is_constraint: false, columns: ['app']},
          {index_name: 'domain_app_domain_unique', is_unique: true, is_constraint: true, columns: ['app', 'domain']},
          {index_name: 'domain_app_domain_key', is_unique: true, is_constraint: true, columns: ['app', 'domain']},
          {index_name: longName, is_unique: false, is_constraint: false, columns: longCols}
        ]
      }
    })

    const indexes = await Migration._introspectIndexes(conn, 'domain')
    expect(indexes.map(i => [i.name, i.owned])).toEqual([
      ['domain_app_index', true],
      ['domain_app_domain_unique', true],
      ['domain_app_domain_key', false],
      [longName, true]
    ])
  })
})

describe('Migration._computeDiff() idempotency', () => {
  const columns = {
    id: {type: 'string', maxLength: 21, nullable: false, defaultValue: null},
    app: {type: 'character varying', maxLength: 255, nullable: false, defaultValue: null},
    domain: {type: 'character varying', maxLength: 255, nullable: false, defaultValue: null},
    subdomain: {type: 'ARRAY', rawType: 'text[]', maxLength: null, nullable: true, defaultValue: null}
  }
  const desired = {
    columns: {
      id: {type: 'nanoid', primary: true},
      app: {type: 'string', nullable: false},
      domain: {type: 'string', nullable: false},
      subdomain: {type: 'specificType', length: 'text[]'}
    },
    indexes: [{columns: ['app']}, {columns: ['app', 'domain'], unique: true}]
  }

  it('emits nothing when the database already matches the schema', () => {
    const indexes = [
      {name: 'domain_app_index', columns: ['app'], unique: false, owned: true},
      {name: 'domain_app_domain_unique', columns: ['app', 'domain'], unique: true, owned: true}
    ]
    expect(Migration._computeDiff(desired, columns, indexes, {})).toEqual([])
  })

  it('leaves an undeclared index created out of band alone', () => {
    const indexes = [
      {name: 'domain_app_index', columns: ['app'], unique: false, owned: true},
      {name: 'domain_app_domain_unique', columns: ['app', 'domain'], unique: true, owned: true},
      {name: 'domain_domain_key', columns: ['domain'], unique: true, owned: false}
    ]
    expect(Migration._computeDiff(desired, columns, indexes, {})).toEqual([])
  })

  it('drops an undeclared index ODAC created', () => {
    const stale = {name: 'domain_domain_index', columns: ['domain'], unique: false, owned: true}
    const indexes = [
      {name: 'domain_app_index', columns: ['app'], unique: false, owned: true},
      {name: 'domain_app_domain_unique', columns: ['app', 'domain'], unique: true, owned: true},
      stale
    ]
    expect(Migration._computeDiff(desired, columns, indexes, {})).toEqual([{type: 'drop_index', index: stale}])
  })

  it('leaves an undeclared foreign key created out of band alone, drops one ODAC created', () => {
    const fk = {table: 'apps', column: 'id', onDelete: 'CASCADE', onUpdate: 'NO ACTION'}
    const indexes = [
      {name: 'domain_app_index', columns: ['app'], unique: false, owned: true},
      {name: 'domain_app_domain_unique', columns: ['app', 'domain'], unique: true, owned: true}
    ]
    const foreign = {app: {...fk, constraintName: 'domain_app_fkey', owned: false}}
    expect(Migration._computeDiff(desired, columns, indexes, foreign)).toEqual([])

    const own = {app: {...fk, constraintName: 'domain_app_foreign', owned: true}}
    expect(Migration._computeDiff(desired, columns, indexes, own)).toEqual([
      {type: 'drop_foreign_key', column: 'app', constraintName: 'domain_app_foreign'}
    ])
  })
})

describe('Migration drops by introspected name (PostgreSQL)', () => {
  it('drops a unique constraint, a bare unique index and a plain index by their real names', async () => {
    const {conn, ddl} = fakePg()
    await Migration._applyIndexOp(conn, 't', {
      type: 'drop_index',
      index: {name: 't_a_unique', columns: ['a'], unique: true, constraint: true}
    })
    await Migration._applyIndexOp(conn, 't', {
      type: 'drop_index',
      index: {name: 't_b_unique', columns: ['b'], unique: true, constraint: false}
    })
    await Migration._applyIndexOp(conn, 't', {type: 'drop_index', index: {name: 't_c_index', columns: ['c'], unique: false}})

    expect(ddl).toEqual(['alter table "t" drop constraint "t_a_unique"', 'drop index "t_b_unique"', 'drop index "t_c_index"'])
  })

  it('drops a foreign key by its introspected constraint name', async () => {
    const {conn, ddl} = fakePg()
    await Migration._applyForeignKeyOp(conn, 't', {type: 'drop_foreign_key', column: 'user', constraintName: 't_user_fkey'})
    expect(ddl).toEqual(['alter table "t" drop constraint "t_user_fkey"'])
  })
})

describe('Migration.migrate() is idempotent (SQLite)', () => {
  let db, tmpDir

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'odac-migration-idem-'))
    db = knex({client: 'sqlite3', connection: {filename: ':memory:'}, useNullAsDefault: true})
    Migration.init(tmpDir, {default: db})
  })

  afterEach(async () => {
    await db.destroy()
    fs.rmSync(tmpDir, {recursive: true, force: true})
  })

  function writeSchema(name, content) {
    const dir = path.join(tmpDir, 'schema')
    fs.mkdirSync(dir, {recursive: true})
    fs.writeFileSync(path.join(dir, `${name}.js`), `module.exports = ${JSON.stringify(content, null, 2)}`)
  }

  it('applies nothing on a second run with an unchanged schema', async () => {
    writeSchema('domain', {
      columns: {
        id: {type: 'nanoid', primary: true},
        app: {type: 'string', nullable: false},
        domain: {type: 'string', nullable: false},
        subdomain: {type: 'specificType', length: 'text[]'}
      },
      indexes: [{columns: ['app']}, {columns: ['app', 'domain'], unique: true}]
    })

    await Migration.migrate()
    const second = await Migration.migrate()
    expect(second.default.schema).toEqual([])
  })

  it('keeps an index created out of band and drops an undeclared one ODAC created', async () => {
    writeSchema('tags', {
      columns: {id: {type: 'increments'}, name: {type: 'string', length: 100}, slug: {type: 'string', length: 100}},
      indexes: [{columns: ['name']}]
    })
    await Migration.migrate()
    await db.raw('CREATE INDEX tags_slug_custom ON tags (slug)')

    writeSchema('tags', {
      columns: {id: {type: 'increments'}, name: {type: 'string', length: 100}, slug: {type: 'string', length: 100}},
      indexes: []
    })
    const result = await Migration.migrate()
    expect(result.default.schema.map(op => [op.type, op.index?.name])).toEqual([['drop_index', 'tags_name_index']])

    const remaining = (await db.raw('PRAGMA index_list(tags)')).map(i => i.name)
    expect(remaining).toEqual(['tags_slug_custom'])
    expect((await Migration.migrate()).default.schema).toEqual([])
  })
})
