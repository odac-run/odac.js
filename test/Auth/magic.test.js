const cluster = require('node:cluster')
const Auth = require('../../src/Auth.js')

// magic() mails a link that carries a login token. Its address must not come from a
// client-controlled Host header, or the token is delivered to whoever chose that host.

describe('Auth.magic()', () => {
  let Ipc
  let sent
  let inserted

  const makeRequest = overrides => ({
    fromTrustedProxy: true,
    header: () => 'TestBrowser',
    host: 'app.example.com',
    ip: '203.0.113.9',
    session: () => null,
    ssl: true,
    ...overrides
  })

  const table = () => {
    const query = {
      delete: () => Promise.resolve(0),
      first: () => Promise.resolve(null),
      insert: row => {
        inserted.push(row)
        return Promise.resolve([1])
      },
      schema: () => Promise.resolve(),
      then: (resolve, reject) => Promise.resolve([]).then(resolve, reject),
      where: () => query
    }
    return query
  }

  const sha256 = value => require('crypto').createHash('sha256').update(value).digest('hex')
  const emailKey = email => `auth:magic:email:${sha256(email)}`
  const ipKey = ip => `auth:magic:ip:${ip}`

  const linkFor = async (request, options) => {
    const result = await new Auth(request).magic('victim@example.com', options)
    return {result, link: sent[0]?.link}
  }

  beforeEach(async () => {
    jest.resetModules()
    Object.defineProperty(cluster, 'isPrimary', {value: true, configurable: true})
    Ipc = require('../../src/Ipc')
    sent = []
    inserted = []
    const mail = {
      from: () => mail,
      lang: () => mail,
      send: data => {
        sent.push(data)
        return Promise.resolve(true)
      },
      subject: () => mail,
      to: () => mail
    }
    global.Odac = {
      Config: {auth: {}},
      DB: new Proxy({fn: {now: () => new Date()}}, {get: (target, prop) => (prop in target ? target[prop] : table())}),
      Ipc,
      Mail: () => mail,
      Var: () => ({hash: () => '$scrypt$salt$hash'})
    }
    await Ipc.init()
    jest.spyOn(console, 'error').mockImplementation(() => {})
  })

  afterEach(async () => {
    jest.restoreAllMocks()
    await Ipc.close()
    delete global.Odac
  })

  it('uses the configured url instead of the Host header', async () => {
    global.Odac.Config.url = 'https://www.example.com/'
    const {result, link} = await linkFor(makeRequest({host: 'evil.example'}))

    expect(result.success).toBe(true)
    expect(link.startsWith('https://www.example.com/_odac/magic-verify?token=')).toBe(true)
    expect(sent[0].network).toBe('www.example.com')
  })

  it('prefers auth.magicLinkUrl and keeps a path prefix', async () => {
    global.Odac.Config.url = 'https://www.example.com'
    global.Odac.Config.auth.magicLinkUrl = 'https://login.example.com/app/'
    const {link} = await linkFor(makeRequest())

    expect(link.startsWith('https://login.example.com/app/_odac/magic-verify?')).toBe(true)
  })

  it('falls back to the Host header when the request came through a trusted proxy', async () => {
    const {link} = await linkFor(makeRequest())

    expect(link.startsWith('https://app.example.com/_odac/magic-verify?')).toBe(true)
  })

  it('carries the success and error pages in the link', async () => {
    global.Odac.Config.url = 'https://www.example.com'
    const {link} = await linkFor(makeRequest(), {redirect: '/dashboard', errorRedirect: '/login?tab=magic'})
    const params = new URL(link).searchParams

    expect(params.get('redirect_url')).toBe('/dashboard')
    expect(params.get('error_url')).toBe('/login?tab=magic')
  })

  it('leaves the error page out of the link when none is given', async () => {
    global.Odac.Config.url = 'https://www.example.com'
    const {link} = await linkFor(makeRequest())
    expect(new URL(link).searchParams.has('error_url')).toBe(false)
  })

  it('refuses to build a link from the Host of a direct, untrusted connection', async () => {
    const {result} = await linkFor(makeRequest({fromTrustedProxy: false, host: 'evil.example'}))

    expect(result.success).toBe(false)
    expect(sent).toHaveLength(0)
    expect(inserted).toHaveLength(0)
  })

  it.each(['app.example.com:@evil.example', 'evil.example/app.example.com', 'app.example.com evil', ''])(
    'refuses the unsafe Host %p',
    async host => {
      const {result} = await linkFor(makeRequest({host}))

      expect(result.success).toBe(false)
      expect(sent).toHaveLength(0)
    }
  )

  it('reports a failed delivery instead of "Magic link sent!" and drops the stored link', async () => {
    global.Odac.Config.url = 'https://www.example.com'
    const deleted = []
    const mail = {from: () => mail, send: () => Promise.resolve(false), subject: () => mail, to: () => mail}
    global.Odac.Mail = () => mail
    global.Odac.DB = new Proxy(
      {fn: {now: () => new Date()}},
      {
        get: (target, prop) => {
          if (prop in target) return target[prop]
          const query = table()
          query.where = (...args) => {
            const scoped = table()
            scoped.delete = () => {
              deleted.push(args)
              return Promise.resolve(1)
            }
            return scoped
          }
          return query
        }
      }
    )

    const result = await new Auth(makeRequest()).magic('victim@example.com')

    expect(result).toEqual({success: false, error: 'Failed to send email'})
    expect(deleted).toContainEqual(['token_hash', inserted[0].token_hash])
  })

  it('refuses to send when the rate limit cannot be checked', async () => {
    global.Odac.Config.url = 'https://www.example.com'
    jest.spyOn(Ipc, 'take').mockRejectedValue(new Error('ipc down'))

    const result = await new Auth(makeRequest()).magic('victim@example.com')

    expect(result).toEqual({success: false, error: 'Magic link login is temporarily unavailable.'})
    expect(sent).toHaveLength(0)
    expect(inserted).toHaveLength(0)
  })

  it('refuses to send without a counter store', async () => {
    global.Odac.Config.url = 'https://www.example.com'
    delete global.Odac.Ipc

    const result = await new Auth(makeRequest()).magic('victim@example.com')

    expect(result.success).toBe(false)
    expect(sent).toHaveLength(0)
  })

  it('gives back the hit of one limit when the other cannot be taken', async () => {
    global.Odac.Config.url = 'https://www.example.com'
    const take = Ipc.take.bind(Ipc)
    jest
      .spyOn(Ipc, 'take')
      .mockImplementation((key, ...rest) => (key.startsWith('auth:magic:ip:') ? Promise.reject(new Error('ipc down')) : take(key, ...rest)))

    await new Auth(makeRequest()).magic('victim@example.com')

    expect(await Ipc.get(emailKey('victim@example.com'))).toBeNull()
  })

  it('stores a SHA-256 token hash and an explicit created_at', async () => {
    global.Odac.Config.url = 'https://www.example.com'
    const {link} = await linkFor(makeRequest())
    const token = new URL(link).searchParams.get('token')
    const crypto = require('crypto')

    expect(inserted[0].token_hash).toBe('$sha256$' + crypto.createHash('sha256').update(token).digest('hex'))
    expect(inserted[0].created_at).toBeInstanceOf(Date)
  })

  describe('limits', () => {
    const ask = (ip, email) => new Auth(makeRequest({ip})).magic(email)
    const many = (n, ip, email = i => `user${i}@example.com`) =>
      Promise.all(Array.from({length: n}, (_, i) => ask(typeof ip === 'function' ? ip(i) : ip, email(i))))

    beforeEach(() => {
      global.Odac.Config.url = 'https://www.example.com'
    })

    it('stops an IP after five links even though the link table keeps no rows', async () => {
      // The table mock never returns rows: the state a client reaches by opening each link.
      for (let i = 0; i < 5; i++) expect((await ask('203.0.113.9', `user${i}@example.com`)).success).toBe(true)

      const result = await ask('203.0.113.9', 'fresh@example.com')

      expect(result).toEqual({success: false, error: 'Too many requests from this IP. Please wait a while.'})
      expect(sent).toHaveLength(5)
    })

    it('stops an address after two links, whatever its case or spacing', async () => {
      await ask('203.0.113.1', 'victim@example.com')
      await ask('203.0.113.2', 'Victim@Example.com')

      const result = await ask('203.0.113.3', ' VICTIM@example.com ')

      expect(result).toEqual({success: false, error: 'Too many login attempts. Please wait a while before trying again.'})
      expect(sent).toHaveLength(2)
    })

    it('stores no address in the counter store', async () => {
      await ask('203.0.113.9', 'victim@example.com')

      expect([...Ipc._memoryStore.keys()].some(key => key.includes('victim'))).toBe(false)
    })

    it('lets no more concurrent requests through than the limit', async () => {
      const results = await many(20, '203.0.113.9')

      expect(results.filter(result => result.success)).toHaveLength(5)
      expect(sent).toHaveLength(5)
    })

    it('does not count a request refused by the other limit', async () => {
      await many(2, '203.0.113.1', () => 'victim@example.com')
      await ask('203.0.113.9', 'victim@example.com')

      expect(await Ipc.get(ipKey('203.0.113.9'))).toBeNull()
    })

    it('gives the hits back when the link cannot be delivered', async () => {
      global.Odac.Mail = () => {
        const mail = {from: () => mail, lang: () => mail, send: () => Promise.resolve(false), subject: () => mail, to: () => mail}
        return mail
      }

      await ask('203.0.113.9', 'victim@example.com')

      expect(await Ipc.get(ipKey('203.0.113.9'))).toBeNull()
      expect(await Ipc.get(emailKey('victim@example.com'))).toBeNull()
    })

    it('gives the hits back when the link cannot be stored', async () => {
      global.Odac.DB = new Proxy(
        {fn: {now: () => new Date()}},
        {
          get: (target, prop) => {
            if (prop in target) return target[prop]
            const query = table()
            query.insert = () => Promise.reject(new Error('db down'))
            return query
          }
        }
      )

      await expect(ask('203.0.113.9', 'victim@example.com')).rejects.toThrow('db down')
      expect(await Ipc.get(ipKey('203.0.113.9'))).toBeNull()
    })

    it('uses up no allowance when the app cannot build a link', async () => {
      delete global.Odac.Config.url
      await new Auth(makeRequest({fromTrustedProxy: false, ip: '203.0.113.9'})).magic('victim@example.com')

      expect(await Ipc.get(ipKey('203.0.113.9'))).toBeNull()
    })

    it('counts every address of one IPv6 /64 as one client', async () => {
      const results = await many(6, i => `2001:db8:1:2::${(i + 1).toString(16)}`)

      expect(results.filter(result => result.success)).toHaveLength(5)
      expect(inserted[0].ip).toMatch(/^2001:db8:1:2::/)
      expect((await ask('2001:db8:1:3::1', 'fresh@example.com')).success).toBe(true)
    })

    it('honours request.ipv6Prefix', async () => {
      global.Odac.Config.request = {ipv6Prefix: 48}
      await many(5, i => `2001:db8:1:${i + 1}::1`)

      expect((await ask('2001:db8:1:ffff::1', 'fresh@example.com')).success).toBe(false)
    })

    it('counts in a window of auth.magicLinkRateLimit', async () => {
      global.Odac.Config.auth.magicLinkRateLimit = 10 * 60 * 1000
      const take = jest.spyOn(Ipc, 'take')
      await ask('203.0.113.9', 'victim@example.com')

      expect(take.mock.calls.map(([, , ttl]) => ttl)).toEqual([600, 600])
    })
  })

  it('rejects a configured url that is not http(s)', async () => {
    global.Odac.Config.url = 'javascript:alert(1)'
    const {result} = await linkFor(makeRequest())

    expect(result.success).toBe(false)
    expect(sent).toHaveLength(0)
  })
})
