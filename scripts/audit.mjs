#!/usr/bin/env node
// Link auditor for awesome lists. Zero dependencies (Node 20+).
//
//   node audit.mjs README.md                 # audit every link in a Markdown file
//   node audit.mjs items.json                # audit the "url" of each item in a JSON array
//   node audit.mjs README.md --stale-days 180 --json report.json
//
// GitHub repositories are checked for: missing (404), renamed/transferred, archived, and
// staleness (days since the last commit). With GITHUB_TOKEN set (e.g. in GitHub Actions) the
// REST API is used; without it, public github.com pages and commit feeds are read instead.
// Other links are fetched with GET and must answer 2xx/3xx; 401/403/429 from bot protection
// are reported as "blocked" (check those by hand) rather than as dead.
// Exit code 1 when anything is dead, archived or (with --strict) stale.

import { readFileSync, writeFileSync, existsSync } from 'node:fs'
import { join, dirname } from 'node:path'

const args = process.argv.slice(2)
const file = args.find((a) => !a.startsWith('--'))
const opt = (name, dflt) => {
  const i = args.indexOf(`--${name}`)
  return i === -1 ? dflt : args[i + 1]
}
const STALE_DAYS = Number(opt('stale-days', 365))
const JSON_OUT = opt('json', null)
const STRICT = args.includes('--strict')
const QUIET = args.includes('--quiet')
if (!file) {
  console.error('usage: node audit.mjs <README.md|items.json> [--stale-days N] [--json out.json] [--strict]')
  process.exit(2)
}

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36 awesome-list-audit'
const TOKEN = process.env.GITHUB_TOKEN
const now = Date.now()
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

// ---- collect URLs -------------------------------------------------------------------------
function collect(path) {
  const text = readFileSync(path, 'utf8')
  if (path.endsWith('.json')) return [...new Set(JSON.parse(text).map((i) => i.url).filter(Boolean))]
  const urls = new Set()
  for (const m of text.matchAll(/\]\((https?:\/\/[^)\s]+)\)/g)) urls.add(m[1])
  for (const m of text.matchAll(/href="(https?:\/\/[^"]+)"/g)) urls.add(m[1])
  return [...urls]
}
const ignorable = (u) => /^https:\/\/(awesome\.re|img\.shields\.io|opengraph\.githubassets\.com)/.test(u)
const ghRepo = (u) => {
  const m = u.match(/^https:\/\/github\.com\/([\w.-]+)\/([\w.-]+?)(?:\.git)?(?:[/#?].*)?$/)
  if (!m || ['orgs', 'topics', 'sponsors', 'features', 'collections', 'marketplace', 'settings'].includes(m[1])) return null
  return `${m[1]}/${m[2]}`
}

// ---- fetch helpers ------------------------------------------------------------------------
async function get(url, { headers = {}, method = 'GET', tries = 3 } = {}) {
  for (let attempt = 1; ; attempt++) {
    try {
      const ctrl = new AbortController()
      const t = setTimeout(() => ctrl.abort(), 25000)
      const res = await fetch(url, { method, redirect: 'follow', signal: ctrl.signal, headers: { 'User-Agent': UA, Accept: 'text/html,application/json;q=0.9,*/*;q=0.8', ...headers } })
      clearTimeout(t)
      if ((res.status === 429 || res.status >= 500) && attempt < tries) {
        await sleep(Number(res.headers.get('retry-after') ?? 0) * 1000 || 4000 * attempt)
        continue
      }
      return res
    } catch (e) {
      if (attempt >= tries) return { ok: false, status: 0, error: String(e.cause?.code ?? e.name ?? e), url, headers: new Headers(), text: async () => '' }
      await sleep(2000 * attempt)
    }
  }
}

async function checkRepo(slug) {
  if (TOKEN) {
    const res = await get(`https://api.github.com/repos/${slug}`, { headers: { Authorization: `Bearer ${TOKEN}`, Accept: 'application/vnd.github+json' } })
    if (res.status === 404) return { status: 'dead', code: 404 }
    if (!res.ok) return { status: 'error', code: res.status }
    const r = await res.json()
    return {
      status: r.archived ? 'archived' : 'ok',
      final: r.full_name,
      renamed: r.full_name.toLowerCase() !== slug.toLowerCase(),
      stars: r.stargazers_count,
      description: r.description ?? '',
      lastCommit: r.pushed_at,
      days: Math.round((now - Date.parse(r.pushed_at)) / 864e5)
    }
  }
  const res = await get(`https://github.com/${slug}`)
  if (res.status === 404) return { status: 'dead', code: 404 }
  if (!res.ok) return { status: res.status === 429 ? 'blocked' : 'error', code: res.status }
  const html = await res.text()
  const final = new URL(res.url).pathname.split('/').slice(1, 3).join('/')
  // The repo page embeds its data as JSON ("stargazerCount", "isArchived"); older markup is the fallback.
  const stars = Number(html.match(/"stargazerCount":(\d+)/)?.[1] ?? (html.match(/([\d,]+) users? starred this repository/)?.[1] ?? '').replace(/,/g, '')) || null
  const description = (html.match(/"sidebarAbout":\{"description":"((?:[^"\\]|\\.)*)"/)?.[1] ?? html.match(/<meta name="description" content="([^"]*)"/)?.[1] ?? '')
    .replace(/\\u0026/g, '&').replace(/\\"/g, '"').replace(/&#39;/g, "'").replace(/&quot;/g, '"').replace(/&amp;/g, '&')
    .replace(/\. Contribute to [\w.-]+\/[\w.-]+ development by creating an account on GitHub\.$/, '')
  const archived = /"isArchived":true/.test(html) || /This repository was archived by the owner/.test(html)
  let lastCommit = null
  const feed = await get(`https://github.com/${final}/commits.atom`, { headers: { Accept: 'application/atom+xml' } })
  if (feed.ok) lastCommit = (await feed.text()).match(/<entry>[\s\S]*?<updated>([^<]+)<\/updated>/)?.[1] ?? null
  return {
    status: archived ? 'archived' : 'ok',
    final,
    renamed: final.toLowerCase() !== slug.toLowerCase(),
    stars,
    description,
    lastCommit,
    days: lastCommit ? Math.round((now - Date.parse(lastCommit)) / 864e5) : null
  }
}

async function checkUrl(url) {
  let res = await get(url)
  if (res.status === 405 || res.status === 501) res = await get(url, { method: 'HEAD' })
  const code = res.status
  if (code >= 200 && code < 400) {
    const finalUrl = res.url || url
    const host = (u) => new URL(u).hostname.replace(/^www\./, '')
    return { status: 'ok', code, final: finalUrl, moved: host(finalUrl) !== host(url) }
  }
  if ([401, 403, 429, 999].includes(code)) return { status: 'blocked', code }
  return { status: 'dead', code, error: res.error }
}

// ---- run with limited concurrency ---------------------------------------------------------
async function pool(items, size, fn) {
  const out = new Array(items.length)
  let next = 0
  await Promise.all(Array.from({ length: size }, async () => {
    while (next < items.length) {
      const i = next++
      out[i] = await fn(items[i], i)
    }
  }))
  return out
}

// Optional .auditignore next to the audited file: URLs (one per line) known to work in browsers
// but fail automated checks (e.g. an incomplete TLS chain). Lines starting with # are comments.
const ignorePath = join(dirname(file), '.auditignore')
const ignoreList = existsSync(ignorePath)
  ? readFileSync(ignorePath, 'utf8').split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !l.startsWith('#'))
  : []
const urls = collect(file).filter((u) => !ignorable(u) && !ignoreList.includes(u))
const repos = [...new Set(urls.map(ghRepo).filter(Boolean))]
const others = urls.filter((u) => !ghRepo(u))
if (!QUIET) console.error(`Auditing ${repos.length} GitHub repos and ${others.length} other links…`)

const repoResults = await pool(repos, TOKEN ? 8 : 3, async (slug) => {
  const r = await checkRepo(slug)
  if (!TOKEN) await sleep(350)
  return { slug, url: `https://github.com/${slug}`, ...r }
})
const urlResults = await pool(others, 8, async (url) => ({ url, ...(await checkUrl(url)) }))

for (const r of repoResults) if (r.status === 'ok' && r.days != null && r.days > STALE_DAYS) r.status = 'stale'
const all = [...repoResults, ...urlResults]
const by = (s) => all.filter((r) => r.status === s)

const line = (r) => {
  const bits = [r.slug ?? r.url]
  if (r.code) bits.push(`HTTP ${r.code}`)
  if (r.error) bits.push(r.error)
  if (r.renamed) bits.push(`→ ${r.final}`)
  if (r.moved) bits.push(`→ ${r.final}`)
  if (r.days != null) bits.push(`${r.days}d since last commit`)
  return '  ' + bits.join(' · ')
}
for (const s of ['dead', 'archived', 'stale', 'error', 'blocked']) {
  const list = by(s)
  if (list.length) console.log(`\n${s.toUpperCase()} (${list.length})\n${list.map(line).join('\n')}`)
}
const renamed = repoResults.filter((r) => r.renamed)
if (renamed.length) console.log(`\nRENAMED/TRANSFERRED (${renamed.length})\n${renamed.map(line).join('\n')}`)
const moved = urlResults.filter((r) => r.moved)
if (moved.length && !QUIET) console.log(`\nREDIRECTED TO ANOTHER HOST (${moved.length})\n${moved.map(line).join('\n')}`)
console.log(`\n${all.length} links · ${by('ok').length} ok · ${by('dead').length} dead · ${by('archived').length} archived · ${by('stale').length} stale · ${by('blocked').length} blocked · ${by('error').length} errors`)
if (JSON_OUT) writeFileSync(JSON_OUT, JSON.stringify(all, null, 1))
process.exit(by('dead').length || by('archived').length || (STRICT && by('stale').length) ? 1 : 0)
