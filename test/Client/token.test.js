describe('Odac.token()', () => {
  let mockXhr, mockDocument, mockWindow

  beforeEach(() => {
    jest.resetModules()
    mockXhr = {
      open: jest.fn(),
      setRequestHeader: jest.fn(),
      send: jest.fn(),
      getResponseHeader: jest.fn(),
      status: 200,
      responseText: '{}',
      response: JSON.stringify({token: 'new-token'}),
      onload: null,
      onerror: null
    }
    mockDocument = {
      getElementById: jest.fn(),
      querySelectorAll: jest.fn(() => []),
      querySelector: jest.fn(),
      addEventListener: jest.fn(),
      removeEventListener: jest.fn(),
      dispatchEvent: jest.fn(),
      documentElement: {dataset: {}},
      cookie: 'odac_client=abc',
      readyState: 'complete',
      createElement: jest.fn(() => ({setAttribute: jest.fn(), style: {}, appendChild: jest.fn(), parentNode: {insertBefore: jest.fn()}}))
    }
    mockWindow = {
      location: {protocol: 'http:', host: 'localhost', href: 'http://localhost/'},
      history: {pushState: jest.fn()},
      scrollTo: jest.fn(),
      addEventListener: jest.fn(),
      XMLHttpRequest: jest.fn(() => mockXhr),
      localStorage: {getItem: jest.fn(), setItem: jest.fn(), removeItem: jest.fn()},
      CustomEvent: jest.fn((name, detail) => ({name, detail})),
      setTimeout: jest.fn(),
      clearTimeout: jest.fn(),
      requestAnimationFrame: jest.fn(cb => cb(Date.now())),
      WebSocket: jest.fn(() => ({send: jest.fn(), close: jest.fn(), readyState: 1})),
      FormData: jest.fn()
    }
    mockWindow.window = mockWindow
    mockWindow.document = mockDocument
    mockWindow.WebSocket.OPEN = 1
    mockWindow.WebSocket.CLOSED = 3
    global.window = mockWindow
    global.document = mockDocument
    global.location = mockWindow.location
    global.XMLHttpRequest = mockWindow.XMLHttpRequest
    global.localStorage = mockWindow.localStorage
    global.CustomEvent = mockWindow.CustomEvent
    global.WebSocket = mockWindow.WebSocket
    global.setTimeout = mockWindow.setTimeout
    global.clearTimeout = mockWindow.clearTimeout
    global.requestAnimationFrame = mockWindow.requestAnimationFrame
    global.FormData = mockWindow.FormData
    delete require.cache[require.resolve('../../client/odac.js')]
    require('../../client/odac.js')
  })

  afterEach(() => {
    delete global.window
    delete global.document
    delete global.location
    delete global.XMLHttpRequest
    delete global.localStorage
    delete global.CustomEvent
    delete global.WebSocket
    delete global.setTimeout
    delete global.clearTimeout
    delete global.requestAnimationFrame
    delete global.FormData
    delete global.Odac
  })

  test('should fetch token via sync XHR if hash is empty', () => {
    const token = window.Odac.token()
    expect(window.XMLHttpRequest).toHaveBeenCalled()
    expect(token).toBe('new-token')
  })

  describe('tokenAsync()', () => {
    // Async token requests are answered by hand, in order, so a test controls the race.
    let sent
    const flush = () => new Promise(resolve => setImmediate(resolve))
    const respond = (xhr, body) => {
      xhr.status = 200
      xhr.responseText = JSON.stringify(body)
      xhr.onload()
      if (xhr.onloadend) xhr.onloadend()
    }

    beforeEach(() => {
      sent = []
      global.XMLHttpRequest = jest.fn(() => {
        const xhr = {
          open: jest.fn(),
          setRequestHeader: jest.fn(),
          getResponseHeader: jest.fn(() => 'application/json'),
          send: jest.fn(() => sent.push(xhr)),
          status: 0,
          responseText: ''
        }
        return xhr
      })
    })

    test('gives every concurrent caller its own token on an empty cache', async () => {
      const a = window.Odac.tokenAsync()
      const b = window.Odac.tokenAsync()
      await flush()
      expect(sent).toHaveLength(1) // one shared request in flight

      respond(sent[0], {token: 't1'})
      await flush()
      // The first caller took t1 and the refill went out; the second waits for it.
      expect(sent).toHaveLength(2)
      respond(sent[1], {token: 't2'})

      const tokens = await Promise.all([a, b])
      expect(tokens.sort()).toEqual(['t1', 't2'])
    })

    test('resolves undefined without retrying when the server hands out no token', async () => {
      const a = window.Odac.tokenAsync()
      const b = window.Odac.tokenAsync()
      await flush()
      respond(sent[0], {})
      // Both settle on the one answered request; the only other request is the background
      // reserve refill, still unanswered, so no caller is waiting on a retry.
      const tokens = await Promise.all([a, b])
      expect(tokens).toEqual([undefined, undefined])
      expect(sent.slice(1).every(x => x.status === 0)).toBe(true)
    })

    test('resolves undefined when the token request fails', async () => {
      const a = window.Odac.tokenAsync()
      await flush()
      sent[0].status = 500
      sent[0].onload()
      expect(await a).toBeUndefined()
      expect(sent.slice(1).every(x => x.status === 0)).toBe(true)
    })

    test('concurrent Odac.get calls on a fresh page never send _token=undefined', async () => {
      window.Odac.get('/a', () => {})
      window.Odac.get('/b', () => {})
      await flush()
      respond(sent[0], {token: 't1'})
      await flush()
      respond(sent[1], {token: 't2'})
      await flush()
      // Token requests go to "/"; the rest are the two GETs.
      const urls = sent.map(x => x.open.mock.calls[0][1]).filter(u => u !== '/')
      expect(urls).toHaveLength(2)
      for (const url of urls) {
        expect(url).not.toContain('_token=undefined')
        expect(url).toMatch(/_token=t[12]$/)
      }
    })
  })
})
