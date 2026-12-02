'use strict'

// Mock the @clickhouse/client module (not installed as a dependency in this repo).
const mockQuery = jest.fn()
const mockCommand = jest.fn()
const mockCreateClient = jest.fn(() => ({query: mockQuery, command: mockCommand, insert: jest.fn(), close: jest.fn()}))

jest.mock('@clickhouse/client', () => ({createClient: mockCreateClient}), {virtual: true})

const ClickHouseAdapter = require('../../../src/Database/ClickHouseAdapter')
const DB = require('../../../src/Database')

describe('ClickHouseAdapter bind parameters', () => {
  beforeEach(() => {
    mockQuery.mockReset()
    mockCommand.mockReset()
    mockQuery.mockResolvedValue({json: async () => [{n: 1}]})
  })

  it('sends values as query_params, never inside the SQL text', async () => {
    const a = new ClickHouseAdapter({}, 'k')
    const sql = 'SELECT count() AS n FROM hits WHERE site = {site:String} AND t >= {from:Int64}'
    const site = "x' OR 1=1 --"

    await a.raw(sql, {site, from: 1700000000000})

    expect(mockQuery).toHaveBeenCalledWith({query: sql, format: 'JSONEachRow', query_params: {site, from: 1700000000000}})
  })

  it('binds commands through exec() and raw()', async () => {
    const a = new ClickHouseAdapter({}, 'k')
    await a.raw('DELETE FROM http_daily WHERE day = {day:Date}', {day: '2026-12-01'})
    await a.exec('ALTER TABLE t DELETE WHERE id = {id:UInt64}', {id: 7})

    expect(mockCommand).toHaveBeenNthCalledWith(1, {
      query: 'DELETE FROM http_daily WHERE day = {day:Date}',
      query_params: {day: '2026-12-01'}
    })
    expect(mockCommand).toHaveBeenNthCalledWith(2, {query: 'ALTER TABLE t DELETE WHERE id = {id:UInt64}', query_params: {id: 7}})
  })

  it('passes arrays and dates through for Array(T) and DateTime placeholders', async () => {
    const a = new ClickHouseAdapter({}, 'k')
    const at = new Date('2026-12-01T10:00:00.123Z')
    await a.query('SELECT 1 WHERE site IN {sites:Array(String)} AND t < {at:DateTime64(3)}', {sites: ['a', 'b'], at})
    expect(mockQuery.mock.calls[0][0].query_params).toEqual({sites: ['a', 'b'], at})
  })

  it('keeps the no-params call unchanged (no query_params key)', async () => {
    const a = new ClickHouseAdapter({}, 'k')
    await a.raw('SELECT 1')
    await a.raw('SELECT 1', {})
    await a.raw('SELECT 1', null)
    for (const call of mockQuery.mock.calls) expect(call[0]).toEqual({query: 'SELECT 1', format: 'JSONEachRow'})
  })

  it('accepts a null-prototype object', async () => {
    const a = new ClickHouseAdapter({}, 'k')
    const params = Object.assign(Object.create(null), {id: 1})
    await a.query('SELECT {id:UInt8}', params)
    expect(mockQuery.mock.calls[0][0].query_params).toBe(params)
  })

  it.each([
    ['a positional array', [1]],
    ['a string', 'x'],
    ['a class instance', new Map([['id', 1]])]
  ])('rejects %s before sending anything', async (_label, params) => {
    const a = new ClickHouseAdapter({}, 'k')
    await expect(a.raw('SELECT {id:UInt8}', params)).rejects.toThrow(TypeError)
    expect(mockQuery).not.toHaveBeenCalled()
  })

  it('rejects parameter names ClickHouse cannot carry', async () => {
    const a = new ClickHouseAdapter({}, 'k')
    await expect(a.query('SELECT 1', {'bad-name': 1})).rejects.toThrow(/invalid parameter name/)
    await expect(a.query('SELECT 1', {'1st': 1})).rejects.toThrow(/invalid parameter name/)
    expect(mockQuery).not.toHaveBeenCalled()
  })
})

describe('Odac.DB ClickHouse surface forwards bind parameters', () => {
  const adapter = new ClickHouseAdapter({}, 'analytics')

  beforeAll(() => {
    DB.connections = {analytics: adapter}
  })

  afterAll(() => {
    DB.connections = {}
  })

  beforeEach(() => {
    mockQuery.mockReset()
    mockQuery.mockResolvedValue({json: async () => []})
  })

  it('connection raw(), run() and query() pass params', async () => {
    await DB.analytics.raw('SELECT {a:UInt8}', {a: 1})
    await DB.analytics.run('SELECT {b:UInt8}', {b: 2})
    await DB.analytics.query('SELECT {c:UInt8}', {c: 3})
    expect(mockQuery.mock.calls.map(c => c[0].query_params)).toEqual([{a: 1}, {b: 2}, {c: 3}])
  })

  it('table raw() and query() pass params', async () => {
    await DB.analytics.hits.raw('SELECT {a:UInt8}', {a: 1})
    await DB.analytics.hits.query('SELECT {b:UInt8}', {b: 2})
    expect(mockQuery.mock.calls.map(c => c[0].query_params)).toEqual([{a: 1}, {b: 2}])
  })
})
