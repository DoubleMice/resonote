import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import test from 'node:test'
import { parse } from 'yaml'
import { fetchSourceEpisodes, parseRssFeed } from './rss.ts'

const item = (id: string) => `<item><guid>https://risky.biz/${id}/</guid><link>https://risky.biz/${id}/</link>
  <title>${id}</title><enclosure url="https://example.com/${id}.mp3"/><itunes:duration>3600</itunes:duration><pubDate>2026-12-16</pubDate></item>`
const feed = (ids: string[]) => `<rss><channel>${ids.map(item).join('')}</channel></rss>`
const dataUrl = (body: string) => 'data:text/plain,' + encodeURIComponent(body)

test('short episode slugs sharing a URL prefix get distinct IDs, standard IDs stay stable', () => {
  const ids = ['RB862', 'RB863', 'RB864', 'SOAPBOX114']
  assert.deepEqual(parseRssFeed(feed(ids), 'risky-business').map(e => e.id),
    ['risky-business-RB862', 'risky-business-RB863', 'risky-business-RB864', 'SOAPBOX114'])
})

test('HTML instead of RSS falls back to public, free Xiaoyuzhou episodes including collaborations', async t => {
  const source = { id: 'example', name: 'Example', rss_url: 'https://example.com/rss', xiaoyuzhou_id: 'pid' }
  const ep = {
    pid: 'pid', eid: 'a'.repeat(24), title: '公开播客', pubDate: '2026-12-16T00:00:00Z', duration: 3600,
    status: 'NORMAL', payType: 'FREE', isPrivateMedia: false,
    media: { source: { mode: 'PUBLIC', url: 'https://example.com/a.m4a' }, mimeType: 'audio/mp4' },
  }
  const podcast = { pid: 'pid', episodes: [
    ep, { ...ep, pid: 'host', eid: 'b'.repeat(24), coPodcasts: [{ pid: 'pid' }] },
    { ...ep, pid: 'other' }, { ...ep, isPrivateMedia: true }, { ...ep, payType: 'PAID' },
    { ...ep, eid: '../bad' }, { ...ep, media: undefined },
  ] }
  const page = `<script id="__NEXT_DATA__" type="application/json">${JSON.stringify({ props: { pageProps: { podcast } } })}</script>`
  t.mock.method(globalThis, 'fetch', async (url: string) =>
    new Response(url === source.rss_url ? '<html>Denied</html>' : page))
  const episodes = await fetchSourceEpisodes(source)
  assert.deepEqual(episodes.map(e => e.id), [ep.eid, 'b'.repeat(24)])
  assert.equal(episodes[0].audio_url, ep.media.source.url)
  assert.equal(episodes[0].published_sort, '20261216')
  await assert.rejects(fetchSourceEpisodes({ ...source, xiaoyuzhou_id: 'other' }), /Invalid Xiaoyuzhou/)
})

test('failed feeds retain plans, recovery skips published URLs and article-only episodes', t => {
  const cwd = mkdtempSync(join(tmpdir(), 'resonote-feed-'))
  t.after(() => rmSync(cwd, { recursive: true, force: true }))
  const summary = join(cwd, 'summary.md')
  const plan = join(cwd, 'data/plans/risky-business.yml')
  const cache = join(cwd, 'data/scan-cache/risky-business.jsonl')
  const previous = JSON.stringify({ source: 'risky-business', episodes: [{ id: 'pending', status: 'pending' }] })
  mkdirSync(join(cwd, 'data/plans'), { recursive: true })
  mkdirSync(join(cwd, 'data/scan-cache'))
  writeFileSync(plan, previous)
  const configure = (body: string) => writeFileSync(join(cwd, 'sources.yml'), JSON.stringify({
    sources: [{ id: 'risky-business', name: 'Risky Business', rss_url: dataUrl(body) }],
  }))
  const run = (script: string, expected = 0) => {
    const result = spawnSync(process.execPath, [
      resolve('node_modules/tsx/dist/cli.mjs'), resolve('scripts', script + '.ts'),
    ], { cwd, encoding: 'utf8', env: { ...process.env, GITHUB_STEP_SUMMARY: summary } })
    assert.equal(result.status, expected, result.stderr)
  }
  configure(feed([]))
  run('plan')
  assert.equal(readFileSync(plan, 'utf8'), previous)
  writeFileSync(cache, '{"id":"stale","duration":4000}')
  run('refresh-cache', 1)
  run('plan')
  assert.match(readFileSync(summary, 'utf8'), /Failed sources.*risky-business/)
  assert.equal(readFileSync(plan, 'utf8'), previous)
  assert.match(readFileSync(cache, 'utf8'), /stale/)

  for (const [id, slug, artifact] of [
    ['risky-business-aHR0cHM6Ly9yaXNr', 'RB839', 'slides.md'],
    ['SOAPBOX114', 'SOAPBOX114', 'article.html'],
  ]) {
    const dir = join(cwd, 'episodes', id)
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, artifact), 'published')
    writeFileSync(join(dir, 'meta.yml'), JSON.stringify({
      id, status: 'generated', source: 'risky-business', visual_notes: artifact === 'slides.md', url: `https://risky.biz/${slug}/`,
    }))
  }
  configure(feed(['RB839', 'RB863', 'RB864', 'SOAPBOX114'])
    .replace('<title>RB863', '<title>第一期').replace('<title>RB864', '<title>第二期'))
  run('refresh-cache')
  run('plan')
  assert.deepEqual(parse(readFileSync(plan, 'utf8')).episodes.map((ep: { id: string }) => ep.id),
    ['risky-business-RB863', 'risky-business-RB864'])
})
