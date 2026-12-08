const {SETTLE_MS, isBeingWritten} = require('../../src/Route/SourceFile.js')

describe('SourceFile.isBeingWritten()', () => {
  const now = 1_000_000

  it('takes a freshly emptied file for a save in progress', () => {
    expect(isBeingWritten({size: 0, mtimeMs: now - 10}, now)).toBe(true)
  })

  it('takes an empty file stamped in the future (clock skew, mounted volumes) for a save in progress', () => {
    expect(isBeingWritten({size: 0, mtimeMs: now + 500}, now)).toBe(true)
  })

  it('loads a file left empty past the settle window', () => {
    expect(isBeingWritten({size: 0, mtimeMs: now - SETTLE_MS}, now)).toBe(false)
  })

  it('never holds back a file with content', () => {
    expect(isBeingWritten({size: 1, mtimeMs: now}, now)).toBe(false)
  })
})
