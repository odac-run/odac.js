'use strict'

const cluster = require('node:cluster')

// buffer.insert([...rows]) must behave like the same rows passed one call at a time (queue,
// nanoid fill, maxQueueLength, auto-flush) while paying per chunk, not per row.

let db
let writeBuffer

const queued = table => Odac.Ipc.lrange(`wb:q:default:${table}`, 0, -1)

const setup = async (buffer, nanoidColumns = {}) => {
  jest.resetModules()
  db = require('knex')({client: 'sqlite3', connection: {filename: ':memory:'}, useNullAsDefault: true})
  await db.schema.createTable('events', t => {
    t.increments('id')
    t.string('name')
  })
  await db.schema.createTable('hits', t => {
    t.string('id', 12).primary().notNullable()
    t.string('path')
  })

  Object.defineProperty(cluster, 'isPrimary', {value: true, configurable: true})
  const Ipc = require('../../../src/Ipc')
  global.Odac = {
    Config: {buffer: {flushInterval: 999999, checkpointInterval: 999999, maxQueueSize: 100000, ...buffer}},
    Storage: {isReady: () => false, putSync: jest.fn(), removeSync: jest.fn(), getRange: () => []},
    Ipc
  }
  await Ipc.init()
  writeBuffer = require('../../../src/Database/WriteBuffer')
  await writeBuffer.init({default: db}, nanoidColumns)
}

const rows = (n, prefix = 'e') => Array.from({length: n}, (_, i) => ({name: `${prefix}${i}`}))

beforeEach(() => {
  jest.spyOn(console, 'error').mockImplementation(() => {})
})

afterEach(async () => {
  await writeBuffer.close()
  await Odac.Ipc.close()
  await db.destroy()
  delete global.Odac
  jest.restoreAllMocks()
})

describe('WriteBuffer.insert() with an array of rows', () => {
  it('queues every row in order and flushes them', async () => {
    await setup()
    await writeBuffer.insert('default', 'events', rows(3))

    expect(await queued('events')).toEqual(rows(3))
    await writeBuffer.flush()
    expect((await db('events').select('name')).map(r => r.name)).toEqual(['e0', 'e1', 'e2'])
  })

  it('pays one IPC push per 1000-row chunk instead of one per row', async () => {
    await setup({maxQueueLength: 0})
    const rpush = jest.spyOn(Odac.Ipc, 'rpush')
    const sadd = jest.spyOn(Odac.Ipc, 'sadd')

    await writeBuffer.insert('default', 'events', rows(2500))

    expect(rpush).toHaveBeenCalledTimes(3)
    expect(rpush.mock.calls.map(c => c.length - 1)).toEqual([1000, 1000, 500])
    expect(sadd).toHaveBeenCalledTimes(1)
    expect(await queued('events')).toHaveLength(2500)
  })

  it('fills nanoid columns on every row', async () => {
    await setup({}, {default: {hits: [{column: 'id', size: 12}]}})
    await writeBuffer.insert('default', 'hits', [{path: '/a'}, {path: '/b', id: 'keep-me'}])

    const [a, b] = await queued('hits')
    expect(a.id).toHaveLength(12)
    expect(b.id).toBe('keep-me')
  })

  it('treats an empty array as a no-op', async () => {
    await setup()
    const rpush = jest.spyOn(Odac.Ipc, 'rpush')
    await expect(writeBuffer.insert('default', 'events', [])).resolves.toBe(true)
    expect(rpush).not.toHaveBeenCalled()
  })

  it.each([[null], ['row'], [[{name: 'nested'}]]])('rejects a non-object row (%p) and queues nothing', async bad => {
    await setup()
    await expect(writeBuffer.insert('default', 'events', [{name: 'ok'}, bad])).rejects.toThrow(TypeError)
    expect(await queued('events')).toEqual([])
  })

  it('fills the room under maxQueueLength and inserts the rest directly, like single calls', async () => {
    await setup({maxQueueLength: 3})
    await writeBuffer.insert('default', 'events', {name: 'first'})

    await writeBuffer.insert('default', 'events', rows(4))

    expect(await queued('events')).toEqual([{name: 'first'}, {name: 'e0'}, {name: 'e1'}])
    expect((await db('events').select('name')).map(r => r.name)).toEqual(['e2', 'e3'])

    // Overflowing now: the next array goes straight to the database.
    await writeBuffer.insert('default', 'events', rows(2, 'x'))
    expect(await queued('events')).toHaveLength(3)
    expect((await db('events').select('name')).map(r => r.name)).toEqual(['e2', 'e3', 'x0', 'x1'])
  })

  it('rejects when the overflow rows cannot be inserted, keeping the queued ones', async () => {
    await setup({maxQueueLength: 2})
    await expect(writeBuffer.insert('default', 'ghost', rows(3))).rejects.toThrow(/queue for ghost is full/)
    expect(await queued('ghost')).toEqual(rows(2))
  })

  it('inserts no overflow row when a later chunk of the direct insert fails', async () => {
    await setup({maxQueueLength: 1, insertBatchSize: 2})
    const batch = [{id: 'q', path: '/'}, {id: 'a'}, {id: 'b'}, {id: 'c'}, {id: 'a'}]

    await expect(writeBuffer.insert('default', 'hits', batch)).rejects.toThrow(/queue for hits is full/)
    expect(await db('hits').count({n: '*'})).toEqual([{n: 0}])
    expect(await queued('hits')).toEqual([{id: 'q', path: '/'}])
  })

  it('indexes the queue when a later chunk push fails, so the pushed rows are flushed', async () => {
    await setup({maxQueueLength: 0})
    const rpush = Odac.Ipc.rpush.bind(Odac.Ipc)
    let calls = 0
    jest.spyOn(Odac.Ipc, 'rpush').mockImplementation((...args) => (++calls === 2 ? Promise.reject(new Error('ipc down')) : rpush(...args)))

    await expect(writeBuffer.insert('default', 'events', rows(1500))).rejects.toThrow('ipc down')
    expect(await Odac.Ipc.smembers('wb:idx:queues')).toEqual(['default:events'])

    await writeBuffer.flush()
    expect(await db('events').count({n: '*'})).toEqual([{n: 1000}])
  })

  it('keeps concurrent arrays within maxQueueLength and inserts the rest directly', async () => {
    await setup({maxQueueLength: 50})
    await Promise.all(Array.from({length: 8}, (_, i) => writeBuffer.insert('default', 'events', rows(20, `w${i}-`))))

    expect(await queued('events')).toHaveLength(50)
    expect(await db('events').count({n: '*'})).toEqual([{n: 110}])
  })

  it('auto-flushes once the array pushes the queue past maxQueueSize', async () => {
    await setup({maxQueueSize: 5, maxQueueLength: 0})
    await writeBuffer.insert('default', 'events', rows(6))

    await new Promise(resolve => setTimeout(resolve, 50))
    expect(await db('events').count({n: '*'})).toEqual([{n: 6}])
  })
})

describe('Odac.DB table buffer.insert() accepts an array', () => {
  it('routes the array to the write buffer unchanged', async () => {
    await setup()
    const DB = require('../../../src/Database')
    DB.connections = {default: db}

    await DB.events.buffer.insert(rows(2))
    expect(await queued('events')).toEqual(rows(2))
    DB.connections = {}
  })
})
