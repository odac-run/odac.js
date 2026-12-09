const net = require('net')

const DEFAULT_IPV6_PREFIX = 64
const EMBEDDED_IPV4 = /(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/

// Eight 16-bit groups of an IPv6 address, with '::' expanded and a trailing dotted IPv4 folded in.
function ipv6Groups(address) {
  let text = address
  const v4 = text.match(EMBEDDED_IPV4)
  if (v4) {
    const [a, b, c, d] = v4.slice(1).map(Number)
    text = text.slice(0, -v4[0].length) + ((a << 8) | b).toString(16) + ':' + ((c << 8) | d).toString(16)
  }
  const gap = text.indexOf('::')
  if (gap === -1) return text.split(':').map(group => parseInt(group, 16))
  const head = text.slice(0, gap)
  const tail = text.slice(gap + 2)
  const left = head ? head.split(':') : []
  const right = tail ? tail.split(':') : []
  const zeros = new Array(8 - left.length - right.length).fill('0')
  return [...left, ...zeros, ...right].map(group => parseInt(group, 16))
}

/**
 * The key an IP-based limit counts a client under.
 * Why: one IPv6 subscriber is handed a whole /64 (often a /56 or /48) and can send every request
 * from a fresh address, so a limit keyed on the exact IPv6 address never fills. IPv6 addresses
 * are reduced to their network prefix; IPv4 addresses are returned unchanged.
 * @param {string} ip Client address as `Odac.Request.ip` gives it.
 * @param {number} [prefix=64] IPv6 prefix length to group by (1-128). Invalid values fall back to 64.
 * @returns {string} The IPv4 address, `<network>/<prefix>` for IPv6, or the input when it is no IP.
 */
function ipScope(ip, prefix = DEFAULT_IPV6_PREFIX) {
  if (typeof ip !== 'string') return ''
  const address = ip.split('%')[0]
  if (net.isIP(address) !== 6) return ip
  const bits = Number.isInteger(prefix) && prefix >= 1 && prefix <= 128 ? prefix : DEFAULT_IPV6_PREFIX
  const network = ipv6Groups(address).map((group, index) => {
    const keep = Math.min(16, Math.max(0, bits - index * 16))
    return (group & ((0xffff << (16 - keep)) & 0xffff)).toString(16)
  })
  return `${network.join(':')}/${bits}`
}

module.exports = {DEFAULT_IPV6_PREFIX, ipScope}
