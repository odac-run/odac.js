'use strict'

const {Readable} = require('node:stream')

// Mock the @clickhouse/client module (not installed as a dependency in this repo).
const mockQuery = jest.fn()
const mockCreateClient = jest.fn(() => ({query: mockQuery, command: jest.fn(), insert: jest.fn(), close: jest.fn()}))

jest.mock('@clickhouse/client', () => ({createClient: mockCreateClient}), {virtual: true})

const ClickHouseAdapter = require('../../../src/Database/ClickHouseAdapter')
const ClickHouseQuery = require('../../../src/Database/ClickHouseQuery')
const DB = require('../../../src/Database')

/**
 * Mimics @clickhouse/client's ResultSet for JSONEachRow: stream() yields arrays of rows, each
 * with a json() decoder, and close() destroys the response stream.
 */
function fakeResultSet(batches) {
  const source = Readable.from(batches.map(batch => batch.map(value => ({json: () => value}))))
  return {
    source,
    stream: jest.fn(() => source),
    close: jest.fn(() => source.destroy()),
    json: jest.fn()
  }
}

describe('ClickHouseAdapter.stream()', () => {
  beforeEach(() => {
    mockQuery.mockReset()
  })

  it('yields every row across chunks without buffering the result', async () => {
    const rs = fakeResultSet([[{id: 1}, {id: 2}], [{id: 3}]])
    mockQuery.mockResolvedValue(rs)
    const a = new ClickHouseAdapter({}, 'k')

    const rows = []
    for await (const row of a.stream('SELECT id FROM t WHERE site = {site:String}', {site: 's'})) rows.push(row)

    expect(rows).toEqual([{id: 1}, {id: 2}, {id: 3}])
    expect(rs.json).not.toHaveBeenCalled()
    expect(rs.close).toHaveBeenCalledTimes(1)
    expect(mockQuery).toHaveBeenCalledWith({
      query: 'SELECT id FROM t WHERE site = {site:String}',
      format: 'JSONEachRow',
      query_params: {site: 's'}
    })
  })

  it('sends nothing until iterated', () => {
    const a = new ClickHouseAdapter({}, 'k')
    a.stream('SELECT 1')
    expect(mockQuery).not.toHaveBeenCalled()
  })

  it('closes the response when the consumer leaves early', async () => {
    const rs = fakeResultSet([[{id: 1}, {id: 2}], [{id: 3}]])
    mockQuery.mockResolvedValue(rs)
    const a = new ClickHouseAdapter({}, 'k')

    for await (const row of a.stream('SELECT id FROM t')) {
      if (row.id === 1) break
    }

    expect(rs.close).toHaveBeenCalledTimes(1)
    expect(rs.source.destroyed).toBe(true)
  })

  it('closes the response when the consumer throws', async () => {
    const rs = fakeResultSet([[{id: 1}]])
    mockQuery.mockResolvedValue(rs)
    const a = new ClickHouseAdapter({}, 'k')

    await expect(
      (async () => {
        for await (const row of a.stream('SELECT id FROM t')) throw new Error(`boom ${row.id}`)
      })()
    ).rejects.toThrow('boom 1')
    expect(rs.close).toHaveBeenCalledTimes(1)
  })

  it('surfaces a mid-stream failure and still closes', async () => {
    const source = new Readable({objectMode: true, read() {}})
    const rs = {stream: () => source, close: jest.fn(() => source.destroy())}
    mockQuery.mockResolvedValue(rs)
    const a = new ClickHouseAdapter({}, 'k')

    const it = a.stream('SELECT id FROM t')
    source.push([{json: () => ({id: 1})}])
    expect((await it.next()).value).toEqual({id: 1})
    source.destroy(new Error('connection reset'))

    await expect(it.next()).rejects.toThrow('connection reset')
    expect(rs.close).toHaveBeenCalledTimes(1)
  })

  it('forwards an AbortSignal to the request', async () => {
    mockQuery.mockResolvedValue(fakeResultSet([]))
    const a = new ClickHouseAdapter({}, 'k')
    const controller = new AbortController()

    for await (const row of a.stream('SELECT 1', undefined, {signal: controller.signal})) void row

    expect(mockQuery.mock.calls[0][0].abort_signal).toBe(controller.signal)
  })

  it('accepts null for options, as bindParams accepts null for params', async () => {
    mockQuery.mockResolvedValue(fakeResultSet([[{id: 1}]]))
    const a = new ClickHouseAdapter({}, 'k')
    const rows = []
    for await (const row of a.stream('SELECT 1', null, null)) rows.push(row)
    expect(rows).toEqual([{id: 1}])
  })

  it('streams a read that starts with a comment', async () => {
    mockQuery.mockResolvedValue(fakeResultSet([[{id: 1}]]))
    const a = new ClickHouseAdapter({}, 'k')
    const rows = []
    for await (const row of a.stream('-- export\n/* all */ SELECT id FROM t')) rows.push(row)
    expect(rows).toEqual([{id: 1}])
  })

  it('rejects statements that return no rows', async () => {
    const a = new ClickHouseAdapter({}, 'k')
    await expect(a.stream('DROP TABLE t').next()).rejects.toThrow(TypeError)
    expect(mockQuery).not.toHaveBeenCalled()
  })

  it('works as a Node Readable source (pipeline cleanup on destroy)', async () => {
    const rs = fakeResultSet([[{id: 1}, {id: 2}, {id: 3}]])
    mockQuery.mockResolvedValue(rs)
    const a = new ClickHouseAdapter({}, 'k')

    const readable = Readable.from(a.stream('SELECT id FROM t'))
    const first = await new Promise(resolve => readable.once('data', resolve))
    readable.destroy()
    await new Promise(resolve => readable.once('close', resolve))

    expect(first).toEqual({id: 1})
    expect(rs.close).toHaveBeenCalledTimes(1)
  })
})

describe('ClickHouseQuery.stream()', () => {
  it('streams the compiled SELECT', async () => {
    const adapter = {stream: jest.fn(async function* () {})}
    const controller = new AbortController()
    const q = new ClickHouseQuery(adapter, 'events').where({site: 'a'}).orderBy('t')

    q.stream({signal: controller.signal})

    expect(adapter.stream).toHaveBeenCalledWith("SELECT * FROM `events` WHERE `site` = 'a' ORDER BY `t` ASC", undefined, {
      signal: controller.signal
    })
  })
})

describe('Odac.DB ClickHouse stream surface', () => {
  afterAll(() => {
    DB.connections = {}
  })

  it('exposes stream() on the connection and on the table builder', async () => {
    mockQuery.mockReset()
    mockQuery.mockImplementation(async () => fakeResultSet([[{id: 1}]]))
    DB.connections = {analytics: new ClickHouseAdapter({}, 'analytics')}

    const viaConnection = []
    for await (const row of DB.analytics.stream('SELECT id FROM t WHERE a = {a:UInt8}', {a: 1})) viaConnection.push(row)
    const viaTable = []
    for await (const row of DB.analytics.events.where({a: 1}).stream()) viaTable.push(row)

    expect(viaConnection).toEqual([{id: 1}])
    expect(viaTable).toEqual([{id: 1}])
    expect(mockQuery.mock.calls[0][0].query_params).toEqual({a: 1})
    expect(mockQuery.mock.calls[1][0].query).toBe('SELECT * FROM `events` WHERE `a` = 1')
  })
})
