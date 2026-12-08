const Auth = require('../../src/Auth.js')

// magic() mails a link that carries a login token. Its address must not come from a
// client-controlled Host header, or the token is delivered to whoever chose that host.

describe('Auth.magic()', () => {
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

  const linkFor = async (request, options) => {
    const result = await new Auth(request).magic('victim@example.com', options)
    return {result, link: sent[0]?.link}
  }

  beforeEach(() => {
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
      Mail: () => mail,
      Var: () => ({hash: () => '$scrypt$salt$hash'})
    }
    jest.spyOn(console, 'error').mockImplementation(() => {})
  })

  afterEach(() => {
    jest.restoreAllMocks()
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
    const failing = table()
    failing.where = () => {
      const query = table()
      query.where = () => query
      query.then = (resolve, reject) => Promise.reject(new Error('db down')).then(resolve, reject)
      return query
    }
    global.Odac.DB = new Proxy({fn: {now: () => new Date()}}, {get: (target, prop) => (prop in target ? target[prop] : failing)})

    const result = await new Auth(makeRequest()).magic('victim@example.com')

    expect(result.success).toBe(false)
    expect(sent).toHaveLength(0)
    expect(inserted).toHaveLength(0)
  })

  it('stores a SHA-256 token hash and an explicit created_at', async () => {
    global.Odac.Config.url = 'https://www.example.com'
    const {link} = await linkFor(makeRequest())
    const token = new URL(link).searchParams.get('token')
    const crypto = require('crypto')

    expect(inserted[0].token_hash).toBe('$sha256$' + crypto.createHash('sha256').update(token).digest('hex'))
    expect(inserted[0].created_at).toBeInstanceOf(Date)
  })

  describe('per-IP limit', () => {
    // Rows the limit queries see: the inserted links, filtered by every equality where().
    const countingTable = () => {
      const filters = []
      const query = {
        delete: () => Promise.resolve(0),
        first: () => Promise.resolve(null),
        insert: row => {
          inserted.push(row)
          return Promise.resolve([1])
        },
        schema: () => Promise.resolve(),
        then: (resolve, reject) =>
          Promise.resolve(inserted.filter(row => filters.every(([column, value]) => row[column] === value))).then(resolve, reject),
        where: (column, ...rest) => {
          if (rest.length === 1) filters.push([column, rest[0]])
          return query
        }
      }
      return query
    }

    const ask = (ip, n) => new Auth(makeRequest({ip})).magic(`user${n}@example.com`)

    beforeEach(() => {
      global.Odac.Config.url = 'https://www.example.com'
      global.Odac.DB = new Proxy({fn: {now: () => new Date()}}, {get: (target, prop) => (prop in target ? target[prop] : countingTable())})
    })

    it('counts every address of one IPv6 /64 as one client', async () => {
      for (let n = 1; n <= 5; n++) expect((await ask(`2001:db8:1:2::${n.toString(16)}`, n)).success).toBe(true)

      const result = await ask('2001:db8:1:2:dead:beef:0:6', 6)

      expect(result.success).toBe(false)
      expect(sent).toHaveLength(5)
      expect(inserted[0].ip).toBe('2001:db8:1:2::1')
      expect(inserted[0].ip_scope).toBe('2001:db8:1:2:0:0:0:0/64')
    })

    it('keeps neighbouring IPv6 networks apart', async () => {
      for (let n = 1; n <= 5; n++) await ask(`2001:db8:1:2::${n}`, n)

      expect((await ask('2001:db8:1:3::1', 6)).success).toBe(true)
    })

    it('honours request.ipv6Prefix', async () => {
      global.Odac.Config.request = {ipv6Prefix: 48}
      for (let n = 1; n <= 5; n++) await ask(`2001:db8:1:${n}::1`, n)

      expect((await ask('2001:db8:1:ffff::1', 6)).success).toBe(false)
    })

    it('counts IPv4 addresses one by one', async () => {
      for (let n = 1; n <= 5; n++) await ask('203.0.113.9', n)

      expect((await ask('203.0.113.9', 6)).success).toBe(false)
      expect((await ask('203.0.113.10', 7)).success).toBe(true)
      expect(inserted[0].ip_scope).toBe('203.0.113.9')
    })
  })

  it('rejects a configured url that is not http(s)', async () => {
    global.Odac.Config.url = 'javascript:alert(1)'
    const {result} = await linkFor(makeRequest())

    expect(result.success).toBe(false)
    expect(sent).toHaveLength(0)
  })
})
