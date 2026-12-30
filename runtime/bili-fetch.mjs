#!/usr/bin/env node
/**
 * bili-fetch.mjs — B站视频取直链并下载到本地，交给 dsh-watch-cache 的转帧流程。
 *
 * 用法：
 *   node bili-fetch.mjs --bvid BV1tW2nzgEjq [--page 1] [--out <目录>] [--qn 80] [--max-seconds 1800] [--refresh]
 *   （也接受 --bvid "https://www.bilibili.com/video/BV…/?p=2" 这样的链接）
 *
 * 只读公开接口：x/web-interface/view 取标题/时长/分P cid；x/player/playurl 取 durl 直链（单文件 mp4）。
 * 如果本机有 ~/.bili-ai/credentials.json（B站登录凭据，可选），会带上 cookie 以争取更高画质；
 * 没有就匿名请求（通常 360P–720P）。不会打印 cookie 或带签名的直链。
 *
 * stdout 输出一行 JSON：{ ok, bvid, cid, page, title, owner, durationSec, quality, qn, file, sizeBytes, cached }
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'

function arg(name, fallback) {
  const i = process.argv.indexOf('--' + name)
  if (i < 0) return fallback
  const v = process.argv[i + 1]
  return v === undefined || v.startsWith('--') ? true : v
}

function fail(message) {
  console.log(JSON.stringify({ ok: false, error: String(message) }))
  process.exit(1)
}

const raw = String(arg('bvid', '') || '')
if (!raw) fail('缺少 --bvid <BV号或链接>')
const m = /BV[0-9A-Za-z]{10}/.exec(raw)
if (!m) fail('没有在输入里找到 BV 号')
const bvid = m[0]

let page = Number(arg('page', 0)) || 0
if (!page) {
  const pm = /[?&]p=(\d+)/.exec(raw)
  page = pm ? Number(pm[1]) : 1
}
if (!Number.isInteger(page) || page < 1) fail('page 必须是正整数')

const qnTried = [Number(arg('qn', 80)) || 80, 64, 32, 16]
const maxSeconds = Number(arg('max-seconds', 1800)) || 1800
const outDir = String(arg('out', path.join(os.homedir(), '.dsh', 'watch-cache', '.bilibili')))
const refresh = process.argv.includes('--refresh')

function optionalCookie() {
  try {
    const p = path.join(os.homedir(), '.bili-ai', 'credentials.json')
    const c = JSON.parse(fs.readFileSync(p, 'utf8'))
    const parts = []
    if (c.sessdata) parts.push('SESSDATA=' + c.sessdata)
    if (c.bili_jct) parts.push('bili_jct=' + c.bili_jct)
    if (c.buvid3) parts.push('buvid3=' + c.buvid3)
    return parts.join('; ')
  } catch { return '' }
}

const headers = { 'user-agent': UA, referer: 'https://www.bilibili.com/' }
const cookie = optionalCookie()
if (cookie) headers.cookie = cookie

async function getJson(url) {
  const r = await fetch(url, { headers, signal: AbortSignal.timeout(30000) })
  if (!r.ok) throw new Error('HTTP ' + r.status)
  return r.json()
}

async function main() {
  const view = await getJson('https://api.bilibili.com/x/web-interface/view?bvid=' + bvid)
  if (view.code !== 0) throw new Error('view 接口失败 code=' + view.code + ' ' + (view.message || ''))
  const d = view.data || {}
  const pages = Array.isArray(d.pages) ? d.pages : []
  const pg = pages[page - 1]
  if (!pg) throw new Error('这个视频没有第 ' + page + ' 个分P（共 ' + pages.length + ' 个）')
  const cid = pg.cid ?? d.cid
  const durationSec = Number(pg.duration ?? d.duration) || 0
  if (durationSec > maxSeconds) throw new Error('视频时长 ' + Math.round(durationSec) + ' 秒，超过整段下载上限 ' + maxSeconds + ' 秒（可用 --max-seconds 调大，或换一个短视频）')

  let picked = null
  for (const qn of qnTried) {
    const p = await getJson('https://api.bilibili.com/x/player/playurl?bvid=' + bvid + '&cid=' + cid + '&qn=' + qn + '&fnval=1&platform=pc&high_quality=1')
    const seg = p.data?.durl?.[0]
    if (p.code === 0 && seg?.url) { picked = { qn, quality: p.data.quality, seg, qualityId: p.data.accept_quality || null }; break }
  }
  if (!picked) throw new Error('没拿到 durl 直链（可能需要登录/只有 dash 流/地区限制）')

  fs.mkdirSync(outDir, { recursive: true })
  const file = path.join(outDir, bvid + '-p' + page + '-' + cid + '.mp4')
  const expected = Number(picked.seg.size) || 0
  const have = fs.existsSync(file) ? fs.statSync(file).size : 0
  if (!refresh && have > 0 && (!expected || have === expected)) {
    console.log(JSON.stringify({ ok: true, bvid, cid, page, title: d.title, owner: d.owner?.name, durationSec, quality: picked.quality, qn: picked.qn, file, sizeBytes: have, cached: true }))
    return
  }

  const urls = [picked.seg.url, ...(Array.isArray(picked.seg.backup_url) ? picked.seg.backup_url : [])].filter(Boolean)
  let lastError = '下载失败'
  for (const url of urls) {
    let current = fs.existsSync(file) ? fs.statSync(file).size : 0
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        const r = await fetch(url, { headers: { ...headers, range: 'bytes=' + current + '-' }, signal: AbortSignal.timeout(120000) })
        if (!r.ok || !r.body) throw new Error('HTTP ' + r.status)
        let total = expected
        if (r.status === 206) {
          const cr = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(r.headers.get('content-range') || '')
          if (!cr || Number(cr[1]) !== current) throw new Error('续传范围不一致')
          total = Number(cr[3])
        } else if (r.status !== 200) throw new Error('HTTP ' + r.status)
        if (!total) total = Number(r.headers.get('content-length')) || 0
        await pipeline(Readable.fromWeb(r.body), fs.createWriteStream(file, { flags: r.status === 206 && current > 0 ? 'a' : 'w' }))
        const size = fs.statSync(file).size
        if (size > 0 && (!total || size === total)) {
          console.log(JSON.stringify({ ok: true, bvid, cid, page, title: d.title, owner: d.owner?.name, durationSec, quality: picked.quality, qn: picked.qn, file, sizeBytes: size, cached: false }))
          return
        }
        current = size
      } catch (e) { lastError = String(e?.message || e) }
    }
  }
  throw new Error('视频下载失败：' + lastError)
}

main().catch((e) => fail(e?.message || e))
