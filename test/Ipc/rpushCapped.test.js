'use strict'

const cluster = require('node:cluster')

/**
 * Ipc.rpushCapped(): appends only as many items as fit under a length cap, in one atomic step,
 * so concurrent producers can never push a list past the cap between reading and appending.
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

describe('Ipc - rpushCapped()', () => {
  it('appends every item while there is room', async () => {
    await expect(Ipc.rpushCapped('q', 5, 1, 2, 3)).resolves.toEqual({pushed: 3, length: 3})
    expect(await Ipc.lrange('q', 0, -1)).toEqual([1, 2, 3])
  })

  it('appends only the leading items that fit', async () => {
    await Ipc.rpush('q', 'a', 'b')
    await expect(Ipc.rpushCapped('q', 4, 1, 2, 3)).resolves.toEqual({pushed: 2, length: 4})
    expect(await Ipc.lrange('q', 0, -1)).toEqual(['a', 'b', 1, 2])
  })

  it('appends nothing to a full list, or to one already past the cap', async () => {
    await Ipc.rpush('q', 'a', 'b', 'c')
    await expect(Ipc.rpushCapped('q', 3, 1)).resolves.toEqual({pushed: 0, length: 3})
    await expect(Ipc.rpushCapped('q', 2, 1)).resolves.toEqual({pushed: 0, length: 3})
    expect(await Ipc.llen('q')).toBe(3)
  })

  it('creates no key when nothing is appended', async () => {
    await expect(Ipc.rpushCapped('q', 3)).resolves.toEqual({pushed: 0, length: 0})
    expect(await Ipc.get('q')).toBeNull()
  })

  it('never exceeds the cap under concurrent producers', async () => {
    const results = await Promise.all(Array.from({length: 20}, (_, i) => Ipc.rpushCapped('q', 50, ...Array(10).fill(i))))

    expect(await Ipc.llen('q')).toBe(50)
    expect(results.reduce((sum, r) => sum + r.pushed, 0)).toBe(50)
  })

  it.each([0, -1, 1.5, '10', null, undefined, Infinity])('rejects cap %p with TypeError', async cap => {
    await expect(Ipc.rpushCapped('q', cap, 1)).rejects.toThrow(TypeError)
    expect(await Ipc.llen('q')).toBe(0)
  })
})

describe('Ipc redis - rpushCapped()', () => {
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

  it('runs one script with the cap first, then the serialised items', async () => {
    mockClient.eval.mockResolvedValueOnce([1, 4])

    await expect(Ipc.rpushCapped('q', 4, {a: 1}, 'x')).resolves.toEqual({pushed: 1, length: 4})
    const [script, {keys, arguments: args}] = mockClient.eval.mock.calls[0]
    expect(keys).toEqual(['q'])
    expect(args).toEqual(['4', '{"a":1}', '"x"'])
    expect(script).toContain("redis.call('LLEN', KEYS[1])")
  })

  it('validates the cap before reaching Redis', async () => {
    await expect(Ipc.rpushCapped('q', 0, 1)).rejects.toThrow(TypeError)
    expect(mockClient.eval).not.toHaveBeenCalled()
  })
})
