// How long an empty source file is taken for a save in progress. Writers truncate and fill a
// file within milliseconds; a file left empty longer than this was emptied on purpose.
const SETTLE_MS = 1000

/**
 * Whether a source file looks like a save still in progress.
 *
 * Why: editors and `fs.writeFile` truncate a file before writing its content, and the hot
 * reload loaders (the 5 s poll is not tied to any save) can run in that gap. Requiring the
 * empty module would replace working code with nothing: a route file would register no routes
 * and every route it had would be dropped (404), a hook file would lose its handlers. An empty
 * file younger than SETTLE_MS keeps the previous module until the write lands; one that stays
 * empty is loaded as the developer left it.
 *
 * @param {{size: number, mtimeMs: number}} stat The file's stat.
 * @param {number} [now] Current time in ms, injectable for tests.
 * @returns {boolean}
 */
function isBeingWritten(stat, now = Date.now()) {
  return stat.size === 0 && now - stat.mtimeMs < SETTLE_MS
}

module.exports = {SETTLE_MS, isBeingWritten}
