// Refresh data/scan-cache/<source>.jsonl from podcast RSS feeds.
//
// Output format: one normalized RSS episode per JSONL line.
//
// Usage:
//   pnpm run cache:refresh                        # all sources, default limit
//   pnpm run cache:refresh -- --id=tbpn           # single source

import { resolve, join } from 'node:path'
import { appendFileSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { readYaml } from './lib/yaml-io.ts'
import { log } from './lib/log.ts'
import { mapConcurrent } from './lib/map-concurrent.ts'
import { fetchSourceEpisodes } from './lib/rss.ts'
import type { Source, SourcesFile } from './lib/types.ts'

const ROOT = process.cwd()
const SOURCES_PATH = resolve(ROOT, 'sources.yml')
const CACHE_DIR = resolve(ROOT, 'data/scan-cache')

const onlyId = process.argv.find(a => a.startsWith('--id='))?.split('=')[1]
const limitArg = process.argv.find(a => a.startsWith('--limit='))?.split('=')[1]
const defaultLimit = Number(limitArg ?? 350)

async function fetchOne(source: Source, limit: number): Promise<void> {
  const outPath = join(CACHE_DIR, `${source.id}.jsonl`)
  if (!source.rss_url) {
    log.warn(`${source.id}: missing rss_url, skipping`)
    return
  }

  log.info(`${source.id} → ${outPath} (limit ${limit})`)

  const episodes = (await fetchSourceEpisodes(source)).slice(0, limit)
  if (!episodes.length) throw new Error('No episodes to cache')
  if (new Set(episodes.map(ep => ep.id)).size !== episodes.length) {
    throw new Error('Duplicate episode IDs in feed')
  }
  const entries = episodes.map(ep => JSON.stringify(ep))

  writeFileSync(outPath, entries.join('\n') + '\n', 'utf-8')
  rmSync(`${outPath}.failed`, { force: true })
  log.ok(`  ${source.id}: ${entries.length} entries (${episodes.filter(e => e.transcripts.length > 0).length} with transcripts)`)
}

async function main() {
  log.step(`Refresh scan-cache — RSS mode`)

  mkdirSync(CACHE_DIR, { recursive: true })

  const sourcesFile = readYaml<SourcesFile>(SOURCES_PATH)
  const targets = onlyId
    ? sourcesFile.sources.filter(s => s.id === onlyId)
    : sourcesFile.sources

  if (targets.length === 0) {
    log.warn('no sources to refresh')
    return
  }

  const concurrency = Number(process.env.RESONOTE_RSS_CONCURRENCY || 3)
  log.info(`refreshing ${targets.length} source(s), concurrency=${concurrency}`)

  const failed: string[] = []
  await mapConcurrent(targets, concurrency, async s => {
    const limit = limitArg ? defaultLimit : (s.cache_limit ?? defaultLimit)
    await fetchOne(s, limit).catch(err => {
      failed.push(s.id)
      // A stale local cache must not overwrite a newer plan after a failed refresh.
      writeFileSync(join(CACHE_DIR, `${s.id}.jsonl.failed`), '')
      log.err(`${s.id} failed: ${err.message}`)
      if (process.env.GITHUB_ACTIONS) console.warn(`::warning::${s.id} refresh failed. Keeping previous plan.`)
    })
  })

  if (failed.length) {
    const message = `Failed sources (plans retained): ${failed.join(', ')}`
    log.warn(message)
    if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `- ${message}\n`)
    if (failed.length === targets.filter(s => s.rss_url).length) process.exitCode = 1
  } else {
    log.ok('Cache refresh complete')
  }
}

main().catch(e => {
  log.err(e.stack || e.message)
  process.exit(1)
})
