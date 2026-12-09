'use strict'

const cluster = require('node:cluster')

/**
 * Ipc.lclaim() / Ipc.lsettle(): a list consumer claims the head without removing it, and stores
 * its outcome and removes the claimed items in one atomic step.
 */

let Ipc

beforeEach(async () => {
  jest.resetModules()
  Object.defineProperty(cluster, 'isPrimary', {value: true, configurable: true})
  Ipc = require('../../src/Ipc')
  global.Odac = {Config: {}}
  await Ipc.init()
})

afterEach(async () => {
  await Ipc.close()
  delete global.Odac
})

describe('Ipc - lclaim()', () => {
  it('returns the head without removing it, and not items appended later', async () => {
    await Ipc.rpush('q', 1, 2)
    expect(await Ipc.lclaim('q', 'q:c', 'a')).toEqual([1, 2])
    await Ipc.rpush('q', 3)

    expect(await Ipc.lrange('q', 0, -1)).toEqual([1, 2, 3])
    expect(await Ipc.get('q:c')).toEqual({owner: 'a', n: 2})
  })

  it('takes over an earlier claim with the same items', async () => {
    await Ipc.rpush('q', 1, 2)
    await Ipc.lclaim('q', 'q:c', 'a')
    await Ipc.rpush('q', 3)

    expect(await Ipc.lclaim('q', 'q:c', 'b')).toEqual([1, 2])
    expect(await Ipc.get('q:c')).toEqual({owner: 'b', n: 2})
  })

  it('claims nothing on an empty list', async () => {
    expect(await Ipc.lclaim('q', 'q:c', 'a')).toEqual([])
    expect(await Ipc.get('q:c')).toBeNull()
  })
})

describe('Ipc - lsettle()', () => {
  it('removes the claimed head, appends the pushes and releases the claim', async () => {
    await Ipc.rpush('q', 1, 2)
    await Ipc.lclaim('q', 'q:c', 'a')
    await Ipc.rpush('q', 3)

    await expect(Ipc.lsettle('q', 'q:c', 'a', {q: [2], dead: [1], empty: []})).resolves.toBe(true)
    expect(await Ipc.lrange('q', 0, -1)).toEqual([3, 2])
    expect(await Ipc.lrange('dead', 0, -1)).toEqual([1])
    expect(await Ipc.get('q:c')).toBeNull()
    expect(await Ipc.get('empty')).toBeNull()
  })

  it('changes nothing once the claim was taken over', async () => {
    await Ipc.rpush('q', 1)
    await Ipc.lclaim('q', 'q:c', 'a')
    await Ipc.lclaim('q', 'q:c', 'b')

    await expect(Ipc.lsettle('q', 'q:c', 'a', {dead: [1]})).resolves.toBe(false)
    expect(await Ipc.lrange('q', 0, -1)).toEqual([1])
    expect(await Ipc.lrange('dead', 0, -1)).toEqual([])
  })

  it('settles a large outcome without spreading it into one call', async () => {
    const items = Array.from({length: 200_000}, (_, i) => i)
    await Ipc.rpush('q', 'x')
    await Ipc.lclaim('q', 'q:c', 'a')

    await expect(Ipc.lsettle('q', 'q:c', 'a', {dead: items})).resolves.toBe(true)
    expect(await Ipc.llen('dead')).toBe(200_000)
    expect(await Ipc.llen('q')).toBe(0)
  })
})

describe('Ipc redis - lclaim() / lsettle()', () => {
  const mockClient = {
    connect: jest.fn().mockResolvedValue(undefined),
    eval: jest.fn(),
    quit: jest.fn().mockResolvedValue(undefined)
  }

  beforeEach(async () => {
    await Ipc.close()
    jest.resetModules()
    jest.doMock('redis', () => ({createClient: jest.fn(() => mockClient)}), {virtual: true})
    mockClient.eval.mockReset()
    Ipc = require('../../src/Ipc')
    global.Odac = {Config: {ipc: {driver: 'redis'}}}
    await Ipc.init()
  })

  it('claims in one script and parses the items', async () => {
    mockClient.eval.mockResolvedValueOnce(['{"a":1}', '2'])

    await expect(Ipc.lclaim('q', 'q:c', 'o')).resolves.toEqual([{a: 1}, 2])
    expect(mockClient.eval.mock.calls[0][1]).toEqual({keys: ['q', 'q:c'], arguments: ['o']})
  })

  it('settles in one script: counts per target, then the serialised items in target order', async () => {
    mockClient.eval.mockResolvedValueOnce(1)

    await expect(Ipc.lsettle('q', 'q:c', 'o', {q: [{r: 1}], empty: [], dead: ['x', 'y']})).resolves.toBe(true)
    const [script, {keys, arguments: args}] = mockClient.eval.mock.calls[0]
    expect(keys).toEqual(['q', 'q:c', 'q', 'dead'])
    expect(args).toEqual(['o', '1', '2', '{"r":1}', '"x"', '"y"'])
    expect(script).toContain("redis.call('LTRIM', KEYS[1]")
  })
})
