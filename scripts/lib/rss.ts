import { createHash } from 'node:crypto'
import type { Source } from './types.ts'
import { log } from './log.ts'

export interface RssTranscript {
  url: string
  type: string
  language?: string
}

export interface RssEpisodeEntry {
  id: string
  guid: string
  title: string
  duration: number
  published: string
  published_sort: string
  url: string
  audio_url: string
  audio_type: string
  audio_length: number
  image?: string
  description?: string
  summary?: string
  transcripts: RssTranscript[]
}

interface RssChannelMeta {
  image?: string
}

function decodeXml(value: string | undefined): string {
  return String(value ?? '')
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .trim()
}

function stripHtml(value: string): string {
  return decodeXml(value)
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/p>/gi, '\n\n')
    .replace(/<[^>]+>/g, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

function tag(source: string, name: string): string {
  const match = source.match(new RegExp(`<${name}(?:\\s[^>]*)?>([\\s\\S]*?)<\\/${name}>`, 'i'))
  return decodeXml(match?.[1])
}

function selfClosingTags(source: string, name: string): string[] {
  return Array.from(source.matchAll(new RegExp(`<${name}\\s+([^>]*)\\/?\\s*>`, 'gi'))).map(m => m[1])
}

function attr(source: string | undefined, name: string): string {
  const match = String(source ?? '').match(new RegExp(`${name}=["']([^"']*)["']`, 'i'))
  return decodeXml(match?.[1])
}

function parseDuration(value: string): number {
  const trimmed = value.trim()
  if (!trimmed) return 0
  if (/^\d+$/.test(trimmed)) return Number(trimmed)
  const parts = trimmed.split(':').map(Number)
  if (parts.some(Number.isNaN)) return 0
  return parts.reduce((total, part) => total * 60 + part, 0)
}

function toDateKey(value: string): string {
  const time = Date.parse(value)
  if (Number.isNaN(time)) return ''
  const date = new Date(time)
  const y = date.getUTCFullYear()
  const m = String(date.getUTCMonth() + 1).padStart(2, '0')
  const d = String(date.getUTCDate()).padStart(2, '0')
  return `${y}${m}${d}`
}

function stableEpisodeId(sourceId: string, item: string): string {
  const guid = tag(item, 'guid')
  const link = tag(item, 'link')
  const seed = guid || link || tag(item, 'title')
  const raw = seed.split('/').filter(Boolean).pop() || seed
  const safe = raw.replace(/[^A-Za-z0-9_-]/g, '-').replace(/-+/g, '-').replace(/^-|-$/g, '')
  if (safe.length >= 6 && safe.length <= 80) return safe
  if (safe && safe.length < 6 && safe === raw) return `${sourceId}-${safe}`
  return `${sourceId}-${createHash('sha256').update(seed).digest('hex').slice(0, 20)}`
}

export function parseRssFeed(xml: string, sourceId: string): RssEpisodeEntry[] {
  const items = Array.from(xml.matchAll(/<item[\s\S]*?<\/item>/gi)).map(m => m[0])
  const channel = xml.match(/<channel[\s\S]*?<item/i)?.[0] ?? xml
  const channelMeta: RssChannelMeta = {
    image: attr(selfClosingTags(channel, 'itunes:image')[0], 'href') ||
      tag(channel, 'url') ||
      undefined,
  }
  return items.map(item => {
    const enclosure = selfClosingTags(item, 'enclosure')[0] ?? ''
    const transcripts = selfClosingTags(item, 'podcast:transcript')
      .map(t => ({
        url: attr(t, 'url'),
        type: attr(t, 'type'),
        language: attr(t, 'language') || undefined,
      }))
      .filter(t => t.url)

    const published = tag(item, 'pubDate')
    const description = stripHtml(tag(item, 'description'))
    const summary = stripHtml(tag(item, 'itunes:summary'))

    return {
      id: stableEpisodeId(sourceId, item),
      guid: tag(item, 'guid'),
      title: tag(item, 'title') || '(no title)',
      duration: parseDuration(tag(item, 'itunes:duration')),
      published,
      published_sort: toDateKey(published),
      url: tag(item, 'link'),
      audio_url: attr(enclosure, 'url'),
      audio_type: attr(enclosure, 'type'),
      audio_length: Number(attr(enclosure, 'length')) || 0,
      image: attr(selfClosingTags(item, 'itunes:image')[0], 'href') || channelMeta.image,
      description: description || undefined,
      summary: summary || undefined,
      transcripts,
    }
  })
}

// The public podcast page lists recent episodes even when its RSS endpoint is unavailable.
function parseXiaoyuzhouPage(html: string, pid: string): RssEpisodeEntry[] {
  const data = html.match(/<script\b[^>]*\bid=["']__NEXT_DATA__["'][^>]*>([\s\S]*?)<\/script>/i)?.[1]
  const podcast = data && JSON.parse(data)?.props?.pageProps?.podcast
  if (podcast?.pid !== pid || !Array.isArray(podcast.episodes)) throw new Error('Invalid Xiaoyuzhou podcast page')
  const entries: RssEpisodeEntry[] = []
  for (const ep of podcast.episodes) {
    if (ep.pid !== pid && !ep.coPodcasts?.some((show: { pid: string }) => show.pid === pid)) continue
    if (ep.status !== 'NORMAL' || ep.payType !== 'FREE' ||
        ep.isPrivateMedia !== false || ep.media?.source?.mode !== 'PUBLIC') continue
    const audio = ep.media.source.url
    const date = toDateKey(ep.pubDate)
    if (!/^[a-f0-9]{24}$/.test(ep.eid) || !ep.title || !date || !Number.isFinite(ep.duration) ||
        ep.duration <= 0 || !audio?.startsWith('https://')) continue
    entries.push({
      id: ep.eid, guid: ep.eid, title: ep.title, duration: ep.duration,
      published: ep.pubDate, published_sort: date,
      url: `https://www.xiaoyuzhoufm.com/episode/${ep.eid}`,
      audio_url: audio, audio_type: ep.media.mimeType, audio_length: ep.media.size ?? 0,
      image: ep.image?.picUrl || podcast.image?.picUrl,
      summary: ep.description, transcripts: [],
    })
  }
  if (!entries.length) throw new Error('No public audio episodes on Xiaoyuzhou page')
  return entries
}

export async function fetchSourceEpisodes(source: Source): Promise<RssEpisodeEntry[]> {
  if (!source.rss_url) throw new Error('Missing RSS URL')
  try {
    const xml = await fetchText(source.rss_url)
    if (!/<rss\b/i.test(xml) || /<html\b/i.test(xml.slice(0, 256))) throw new Error('Expected RSS XML')
    const entries = parseRssFeed(xml, source.id)
    if (!entries.some(ep => ep.duration > 0 && (ep.audio_url || ep.transcripts.length))) {
      throw new Error('RSS contains no usable podcast episodes')
    }
    return entries
  } catch (error) {
    if (!source.xiaoyuzhou_id) throw error
    log.warn(`${source.id}: ${error}, trying public Xiaoyuzhou page`)
    const html = await fetchText(`https://www.xiaoyuzhoufm.com/podcast/${source.xiaoyuzhou_id}`)
    return parseXiaoyuzhouPage(html, source.xiaoyuzhou_id)
  }
}

export function preferredTranscript(transcripts: RssTranscript[]): RssTranscript | undefined {
  return transcripts.find(t => t.type === 'text/plain') ||
    transcripts.find(t => t.url.endsWith('.txt')) ||
    transcripts.find(t => t.type === 'text/vtt') ||
    transcripts.find(t => t.url.endsWith('.vtt')) ||
    transcripts.find(t => t.type === 'application/x-subrip') ||
    transcripts.find(t => t.url.endsWith('.srt')) ||
    transcripts[0]
}

export async function fetchText(url: string): Promise<string> {
  const res = await fetch(url, {
    signal: AbortSignal.timeout(30_000),
    headers: {
      'user-agent': 'Resonote RSS fetcher',
      accept: 'application/rss+xml, application/xml, text/xml, text/plain, */*',
    },
  })
  if (!res.ok) throw new Error(`GET ${url} failed: ${res.status} ${res.statusText}`)
  return res.text()
}

export function cleanTranscript(content: string, typeOrUrl = ''): string {
  if (typeOrUrl.includes('text/html')) return stripHtml(content)
  return content
    .replace(/^WEBVTT[\s\S]*?\n\n/i, '')
    .split('\n')
    .map(line => line.trim())
    .filter(line => line && !/^\d+$/.test(line))
    .filter(line => !/^\d{1,2}:\d{2}:\d{2}[,.]\d{3}\s+-->/i.test(line))
    .map(line => line.replace(/<[^>]+>/g, '').trim())
    .filter(Boolean)
    .join('\n')
}
