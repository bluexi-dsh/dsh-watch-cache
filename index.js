/**
 * dsh-watch-cache — Host-side tools for picture evidence without picture tokens
 * in the main conversation.
 *
 * Tools:
 *   watch_cache_status    list streams / frame-batch state
 *   watch_convert         start local movie -> frames + timeline (background)
 *   watch_capture_start   start live primary-screen / region capture at fps
 *   watch_capture_stop    stop a live capture stream
 *   watch_observe         isolated OpenCode Go vision call over the next batch
 *   watch_notes           read only the text digest produced by observers
 */
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { spawn, execFile } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

const execFileP = promisify(execFile)
const PLUGIN_DIR = path.dirname(fileURLToPath(import.meta.url))
export const name = 'dsh-watch-cache'
export const inject = ['tools', 'credentials']

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

function stamp() {
  const d = new Date()
  const p = n => String(n).padStart(2, '0')
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`
}

function pidAlive(pid) {
  if (!pid) return false
  try { process.kill(pid, 0); return true } catch { return false }
}

function readJson(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')) } catch { return null }
}

function tail(file, chars = 1000) {
  try { return fs.readFileSync(file, 'utf8').slice(-chars) } catch { return '' }
}

function clean(value) {
  // The DSH tool seam requires lossless JSON: strip undefined object fields.
  return JSON.parse(JSON.stringify(value))
}

export function apply(ctx, config = {}) {
  const bundledTools = path.join(PLUGIN_DIR, 'runtime')
  const cacheRoot = config.cacheRoot || path.join(os.homedir(), '.dsh', 'watch-cache')
  const toolsDir = config.toolsDir || (fs.existsSync(path.join(bundledTools, 'watch-cache.mjs')) ? bundledTools : path.resolve(PLUGIN_DIR, '..', '..', 'tools', 'watch-cache'))
  const capturePython = config.capturePython || 'python'
  const videoPython = config.videoPython || capturePython
  const nodeExe = config.nodeExecutable || process.execPath
  const model = config.model || 'deepseek-v4.1-flash'
  const endpoint = config.endpoint || ''
  const watchCli = path.join(toolsDir, 'watch-cache.mjs')
  const capturePy = path.join(toolsDir, 'screen_capture.py')
  const videoPy = path.join(toolsDir, 'video-to-cache.py')
  const biliFetch = path.join(toolsDir, 'bili-fetch.mjs')
  const jobsDir = path.join(cacheRoot, '.jobs')
  fs.mkdirSync(jobsDir, { recursive: true })

  const outputSchema = { type: 'object', properties: { ok: { type: 'boolean' } }, additionalProperties: true }
  const render = (_args, value) => [{ type: 'text', text: JSON.stringify(value, null, 2) }]

  async function runCli(args, extraEnv = {}, timeout = 180000) {
    const { stdout, stderr } = await execFileP(nodeExe, [watchCli, ...args], {
      cwd: toolsDir,
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '1', ...extraEnv },
      timeout, maxBuffer: 8 * 1024 * 1024, windowsHide: true,
    })
    return { stdout, stderr }
  }

  function launchDetached(exe, args, logPath, extraEnv = {}) {
    fs.mkdirSync(path.dirname(logPath), { recursive: true })
    const fd = fs.openSync(logPath, 'a')
    const child = spawn(exe, args, { cwd: toolsDir, detached: true, stdio: ['ignore', fd, fd], windowsHide: true, env: { ...process.env, ...extraEnv } })
    fs.closeSync(fd)
    child.unref()
    return child.pid
  }

  function streamStatus(stream) {
    const dir = path.join(cacheRoot, stream)
    const capture = readJson(path.join(dir, 'status.json'))
    return { ok: true, stream, dir, capture }
  }

  ctx.effect(() => ctx.tools.register({
    name: 'watch_cache_status',
    description: '查看观影缓存：不传 stream 列出所有流；传 stream 返回帧数、待观察批次数、笔记列表与实时截屏状态。只看文字元数据，不读原图。',
    parameters: { type: 'object', properties: { stream: { type: 'string', description: '流名称，如 obsession-000400-000412 或 screen-…' } } },
    output: { schema: outputSchema, render },
    async execute(args = {}) {
      try {
        if (args.stream) {
          const { stdout } = await runCli(['status', '--stream', String(args.stream)])
          const status = JSON.parse(stdout)
          return { ...status, ok: true, capture: readJson(path.join(cacheRoot, String(args.stream), 'status.json')) }
        }
        if (!fs.existsSync(cacheRoot)) return { ok: true, streams: [] }
        const streams = fs.readdirSync(cacheRoot, { withFileTypes: true }).filter(e => e.isDirectory() && !e.name.startsWith('.')).map(e => {
          const dir = path.join(cacheRoot, e.name)
          const mtime = fs.existsSync(path.join(dir, 'manifest.jsonl')) ? fs.statSync(path.join(dir, 'manifest.jsonl')).mtimeMs : 0
          return { stream: e.name, dir, mtime, capture: readJson(path.join(dir, 'status.json')) }
        }).sort((a, b) => b.mtime - a.mtime)
        return { ok: true, cacheRoot, streams }
      } catch (error) { return { ok: false, error: String(error?.stderr || error?.message || error).slice(-1200) } }
    },
  }))

  ctx.effect(() => ctx.tools.register({
    name: 'watch_convert',
    description: '把本地电影转成缓存帧库+时间轴（后台进程）。适合短片段同步等结果；整片可先启动，随后用 watch_cache_status 查进度，再 watch_observe 读。不把图片送进主对话。',
    parameters: {
      type: 'object',
      properties: {
        video_path: { type: 'string', description: '本地电影文件的绝对路径' },
        stream: { type: 'string', description: '新流名称（默认 movie-日期时间）；已存在且非空会拒绝' },
        fps: { type: 'number', description: '抽帧频率，默认 2；对话片2，动作可5–10（建议只对短段高帧率）' },
        width: { type: 'number', description: '缓存帧最大宽度，默认 640' },
        quality: { type: 'number', description: 'JPEG 质量 30–95，默认 75；要读小字硬字幕别低于75' },
        start_seconds: { type: 'number', description: '起始片中秒数，默认0' },
        end_seconds: { type: 'number', description: '结束片中秒数，默认0=到片尾' },
        subtitles_path: { type: 'string', description: '可选 .srt / .jsonl 字幕路径；没有独立字幕就省略，观察员读硬字幕' },
        wait_seconds: { type: 'number', description: '最多等待多少秒（0=启动就返回，最多300）' },
      },
      required: ['video_path'],
    },
    output: { schema: outputSchema, render },
    async execute(args = {}) {
      try {
        if (!args.video_path || !fs.existsSync(String(args.video_path))) return { ok: false, error: 'video_path not found' }
        const stream = String(args.stream || ('movie-' + stamp()))
        if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(stream)) return { ok: false, error: 'bad stream name' }
        const dir = path.join(cacheRoot, stream)
        if (fs.existsSync(dir) && fs.readdirSync(dir).length) return { ok: false, error: 'stream dir already exists and is non-empty: ' + stream }
        const jobId = 'conv-' + stamp() + '-' + Math.random().toString(36).slice(2, 6)
        const logPath = path.join(jobsDir, jobId + '.log')
        const cliArgs = [videoPy, '--video', String(args.video_path), '--stream', stream, '--cache-root', cacheRoot,
          '--fps', String(args.fps ?? 2), '--width', String(args.width ?? 640), '--quality', String(args.quality ?? 75)]
        if (Number(args.start_seconds || 0) > 0) cliArgs.push('--start', String(args.start_seconds))
        if (Number(args.end_seconds || 0) > 0) cliArgs.push('--end', String(args.end_seconds))
        if (args.subtitles_path) cliArgs.push('--subtitles', String(args.subtitles_path))
        const pid = launchDetached(videoPython, cliArgs, logPath)
        const meta = { jobId, kind: 'convert', stream, pid, startedAt: new Date().toISOString(), logPath, video: String(args.video_path) }
        fs.writeFileSync(path.join(jobsDir, jobId + '.json'), JSON.stringify(meta, null, 2), 'utf8')
        const waitMs = Math.max(0, Math.min(300, Number(args.wait_seconds || 0))) * 1000
        const deadline = Date.now() + waitMs
        while (waitMs > 0 && Date.now() < deadline && !fs.existsSync(path.join(dir, 'info.json')) && pidAlive(pid)) await sleep(300)
        const info = readJson(path.join(dir, 'info.json'))
        const result = { ok: true, jobId, stream, pid, logPath, state: info ? 'done' : (pidAlive(pid) ? 'running' : 'finished-without-info'), info }
        if (!info) result.logTail = tail(logPath, 600)
        return clean(result)
      } catch (error) { return { ok: false, error: String(error?.message || error) } }
    },
  }))

  ctx.effect(() => ctx.tools.register({
    name: 'watch_video',
    description: '一键代看本地短视频：转帧→亮度+颜色切镜→并发独立视觉观察，直接返回每镜一句 brief 和笔记路径。图片不进主对话。默认等转换最多120秒；只同步观察时长不超过120秒的片段，长片返回 converted 状态，再用 watch_precompute/watch_notes。',
    parameters: {
      type: 'object',
      properties: {
        video_path: { type: 'string', description: '本地视频文件绝对路径' },
        stream: { type: 'string', description: '可选新流名；默认 watch-日期时间' },
        start_seconds: { type: 'number', description: '起始片秒，默认0' },
        end_seconds: { type: 'number', description: '结束片秒，默认0=到片尾；建议只取想看的片段' },
        fps: { type: 'number', description: '抽帧率，默认2（对白）；动作片段可5–10' },
        width: { type: 'number', description: '帧宽度，默认640；读硬字幕不要低于640' },
        quality: { type: 'number', description: 'JPEG质量，默认75' },
        concurrency: { type: 'number', description: '并发观察数，默认4（上限8）' },
        wait_seconds: { type: 'number', description: '最多等转换多少秒，默认120（0=立即返回）' },
      },
      required: ['video_path'],
    },
    output: { schema: outputSchema, render },
    timeoutMs: 540000,
    async execute(args = {}) {
      try {
        if (!args.video_path || !fs.existsSync(String(args.video_path))) return { ok: false, error: 'video_path not found' }
        const stream = String(args.stream || ('watch-' + stamp()))
        if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(stream)) return { ok: false, error: 'bad stream name' }
        const dir = path.join(cacheRoot, stream)
        if (fs.existsSync(dir) && fs.readdirSync(dir).length) return { ok: false, error: 'stream dir already exists and is non-empty: ' + stream }
        const jobId = 'conv-' + stamp() + '-' + Math.random().toString(36).slice(2, 6)
        const logPath = path.join(jobsDir, jobId + '.log')
        const cliArgs = [videoPy, '--video', String(args.video_path), '--stream', stream, '--cache-root', cacheRoot,
          '--fps', String(args.fps ?? 2), '--width', String(args.width ?? 640), '--quality', String(args.quality ?? 75)]
        if (Number(args.start_seconds || 0) > 0) cliArgs.push('--start', String(args.start_seconds))
        if (Number(args.end_seconds || 0) > 0) cliArgs.push('--end', String(args.end_seconds))
        const pid = launchDetached(videoPython, cliArgs, logPath)
        const waitMs = Math.max(0, Math.min(300, Number(args.wait_seconds ?? 120))) * 1000
        const deadline = Date.now() + waitMs
        while (waitMs > 0 && Date.now() < deadline && !fs.existsSync(path.join(dir, 'info.json')) && pidAlive(pid)) await sleep(300)
        const info = readJson(path.join(dir, 'info.json'))
        if (!info) {
          const st = pidAlive(pid) ? 'converting' : 'failed-before-info'
          return clean({ ok: st === 'converting', jobId, stream, pid, logPath, state: st,
            next: st === 'converting' ? '用 watch_cache_status 查询，完成后 watch_precompute 或 watch_observe' : undefined,
            logTail: st === 'failed-before-info' ? tail(logPath, 1000) : undefined })
        }
        const spanMs = Number(info.rangeEndMs ?? info.durationMs) - Number(info.rangeStartMs || 0)
        if (spanMs > 120000) return clean({ ok: true, state: 'converted', stream, info,
          next: '片段超过120秒：用 watch_precompute(stream) 后台并发观察，再用 watch_notes 或 watch_observe' })
        let key = ''
        try {
          const hit = await ctx.get('credentials')?.resolve('OPENCODE_GO_API_KEY')
          key = typeof hit === 'string' ? hit : (hit?.value || '')
        } catch {}
        const env = key ? { OPENCODE_GO_API_KEY: key } : {}
        const result = await runCli(['observe', '--group', 'shot', '--stream', stream, '--all', 'true',
          '--concurrency', String(Math.max(1, Math.min(8, Number(args.concurrency ?? 4)))),
          '--maxFramesPerShot', '24', '--cutThreshold', '40', '--colorThreshold', '0.18',
          '--maxTokens', '6000', '--reasoningEffort', 'low', '--model', model,
          ...(endpoint ? ['--endpoint', endpoint] : [])], env, 360000)
        const parsed = JSON.parse(result.stdout)
        return clean({ ok: true, state: 'done', stream, info, processed: parsed.processed,
          briefs: parsed.processed.map(x => x.brief).filter(Boolean),
          notes: parsed.shotBriefs, error: parsed.processed.some(x => x.error) ? 'some shots failed; see processed' : undefined })
      } catch (error) { return { ok: false, error: String(error?.stderr || error?.message || error).slice(-1500) } }
    },
  }))

  ctx.effect(() => ctx.tools.register({
    name: 'watch_bilibili',
    description: 'B站视频一键代看：传 BV 号或视频链接（支持分P、起止秒），插件先取 B站直链把视频下载到本机 .bilibili/ 缓存，再走同一套转帧→切镜→并发独立视觉观察，返回每镜一句 brief 和笔记路径。原图不进主对话。超过 120 秒的片段只转帧，返回 converted，再用 watch_precompute/watch_notes；默认拒绝超过 1800 秒的视频（max_seconds 可调）。',
    parameters: {
      type: 'object',
      properties: {
        bvid: { type: 'string', description: 'B站 BV 号或视频链接，如 BV1tW2nzgEjq 或 https://www.bilibili.com/video/BV1tW2nzgEjq/?p=2' },
        page: { type: 'number', description: '分P 序号，默认 1（链接里有 ?p= 时以链接为准）' },
        start_seconds: { type: 'number', description: '起始片秒，默认 0' },
        end_seconds: { type: 'number', description: '结束片秒，默认 0＝到片尾；只想看一小段就只给这段' },
        fps: { type: 'number', description: '抽帧率，默认 2（对白）；动作片段可 5–10' },
        width: { type: 'number', description: '帧宽度，默认 640；读硬字幕不要低于 640' },
        quality: { type: 'number', description: 'JPEG 质量，默认 75' },
        concurrency: { type: 'number', description: '并发观察数，默认 4（上限 8）' },
        wait_seconds: { type: 'number', description: '最多等转换多少秒，默认 120（0＝立即返回）' },
        stream: { type: 'string', description: '可选新流名；默认 bili-日期时间' },
        max_seconds: { type: 'number', description: '视频总时长超过这个秒数就拒绝整段下载，默认 1800' },
      },
      required: ['bvid'],
    },
    output: { schema: outputSchema, render },
    timeoutMs: 600000,
    async execute(args = {}) {
      try {
        const raw = String(args.bvid || '')
        const mm = /BV[0-9A-Za-z]{10}/.exec(raw)
        if (!mm) return { ok: false, error: '没有找到 BV 号：请传 BV 号或视频链接' }
        const stream = String(args.stream || ('bili-' + stamp()))
        if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(stream)) return { ok: false, error: 'bad stream name' }
        const dir = path.join(cacheRoot, stream)
        if (fs.existsSync(dir) && fs.readdirSync(dir).length) return { ok: false, error: 'stream dir already exists and is non-empty: ' + stream }
        const fetchArgs = [biliFetch, '--bvid', raw, '--out', path.join(cacheRoot, '.bilibili'), '--max-seconds', String(args.max_seconds ?? 1800)]
        if (args.page) fetchArgs.push('--page', String(args.page))
        let metaOut = ''
        try {
          ;({ stdout: metaOut } = await execFileP(nodeExe, fetchArgs, { cwd: toolsDir, env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }, timeout: 480000, maxBuffer: 8 * 1024 * 1024, windowsHide: true }))
        } catch (e) {
          return { ok: false, error: 'bilibili fetch failed: ' + String(e?.stdout || e?.message || e).slice(-800) }
        }
        const meta = JSON.parse(String(metaOut).trim().split(/\r?\n/).pop())
        if (!meta.ok) return { ok: false, error: meta.error || 'bilibili fetch failed' }
        const source = { bvid: meta.bvid, cid: meta.cid, page: meta.page, title: meta.title, owner: meta.owner, durationSec: meta.durationSec, videoQuality: meta.quality, file: meta.file, sizeBytes: meta.sizeBytes, cached: meta.cached }
        const jobId = 'conv-' + stamp() + '-' + Math.random().toString(36).slice(2, 6)
        const logPath = path.join(jobsDir, jobId + '.log')
        const cliArgs = [videoPy, '--video', String(meta.file), '--stream', stream, '--cache-root', cacheRoot,
          '--fps', String(args.fps ?? 2), '--width', String(args.width ?? 640), '--quality', String(args.quality ?? 75)]
        if (Number(args.start_seconds || 0) > 0) cliArgs.push('--start', String(args.start_seconds))
        if (Number(args.end_seconds || 0) > 0) cliArgs.push('--end', String(args.end_seconds))
        const pid = launchDetached(videoPython, cliArgs, logPath)
        const waitMs = Math.max(0, Math.min(300, Number(args.wait_seconds ?? 120))) * 1000
        const deadline = Date.now() + waitMs
        while (waitMs > 0 && Date.now() < deadline && !fs.existsSync(path.join(dir, 'info.json')) && pidAlive(pid)) await sleep(300)
        const info = readJson(path.join(dir, 'info.json'))
        if (!info) {
          const st = pidAlive(pid) ? 'converting' : 'failed-before-info'
          return clean({ ok: st === 'converting', source, jobId, stream, pid, logPath, state: st,
            next: st === 'converting' ? '用 watch_cache_status 查询，完成后 watch_precompute 或 watch_observe' : undefined,
            logTail: st === 'failed-before-info' ? tail(logPath, 1000) : undefined })
        }
        const spanMs = Number(info.rangeEndMs ?? info.durationMs) - Number(info.rangeStartMs || 0)
        if (spanMs > 120000) return clean({ ok: true, state: 'converted', source, stream, info,
          next: '片段超过120秒：用 watch_precompute(stream) 后台并发观察，再用 watch_notes 或 watch_observe' })
        let key = ''
        try {
          const hit = await ctx.get('credentials')?.resolve('OPENCODE_GO_API_KEY')
          key = typeof hit === 'string' ? hit : (hit?.value || '')
        } catch {}
        const env = key ? { OPENCODE_GO_API_KEY: key } : {}
        const result = await runCli(['observe', '--group', 'shot', '--stream', stream, '--all', 'true',
          '--concurrency', String(Math.max(1, Math.min(8, Number(args.concurrency ?? 4)))),
          '--maxFramesPerShot', '24', '--cutThreshold', '40', '--colorThreshold', '0.18',
          '--maxTokens', '6000', '--reasoningEffort', 'low', '--model', model,
          ...(endpoint ? ['--endpoint', endpoint] : [])], env, 360000)
        const parsed = JSON.parse(result.stdout)
        return clean({ ok: true, state: 'done', source, stream, info, processed: parsed.processed,
          briefs: parsed.processed.map(x => x.brief).filter(Boolean),
          notes: parsed.shotBriefs, error: parsed.processed.some(x => x.error) ? 'some shots failed; see processed' : undefined })
      } catch (error) { return { ok: false, error: String(error?.stderr || error?.message || error).slice(-1500) } }
    },
  }))

  ctx.effect(() => ctx.tools.register({
    name: 'watch_capture_start',
    description: '开始实时截屏（看浏览器里的线上视频/直播）：按 fps 连续写入 watch-cache。默认抓主屏；多屏/只看播放器可传 region="x,y,width,height"（左副屏 x 可为负）。截图只进缓存，不进主对话。',
    parameters: {
      type: 'object',
      properties: {
        stream: { type: 'string', description: '流名称，默认 screen-日期时间；再次启动同名流会追加' },
        fps: { type: 'number', description: '每秒采样帧数，默认2；范围0.2–6' },
        width: { type: 'number', description: '存储帧最大宽度，默认640' },
        quality: { type: 'number', description: 'JPEG质量30–95，默认75；要读小字硬字幕别低于75' },
        region: { type: 'string', description: '可选，屏幕物理坐标 x,y,width,height；省略=主屏整屏' },
        duration_seconds: { type: 'number', description: '可选，运行多少秒后自动停；0=直到 watch_capture_stop' },
      },
    },
    output: { schema: outputSchema, render },
    async execute(args = {}) {
      try {
        const stream = String(args.stream || ('screen-' + stamp()))
        if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(stream)) return { ok: false, error: 'bad stream name' }
        const dir = path.join(cacheRoot, stream)
        fs.mkdirSync(dir, { recursive: true })
        const old = readJson(path.join(dir, 'status.json'))
        if (old && ['starting', 'running'].includes(old.phase) && pidAlive(old.pid)) return { ok: false, error: 'capture is already running', capture: old }
        try { fs.unlinkSync(path.join(dir, 'stop.flag')) } catch {}
        const jobId = 'cap-' + stamp() + '-' + Math.random().toString(36).slice(2, 6)
        const logPath = path.join(jobsDir, jobId + '.log')
        const cliArgs = [capturePy, '--stream', stream, '--cache-root', cacheRoot, '--fps', String(Math.max(0.2, Math.min(6, Number(args.fps ?? 2)))),
          '--width', String(Math.max(160, Math.min(1920, Number(args.width ?? 640)))), '--quality', String(Math.max(30, Math.min(95, Number(args.quality ?? 75))))]
        // Use --region=<value> so a negative x (secondary monitor on the left)
        // is not mistaken for an option by argparse.
        if (args.region) cliArgs.push('--region=' + String(args.region))
        if (Number(args.duration_seconds || 0) > 0) cliArgs.push('--duration', String(args.duration_seconds))
        const pid = launchDetached(capturePython, cliArgs, logPath)
        const deadline = Date.now() + 3500
        let capture = null
        while (Date.now() < deadline) {
          await sleep(150)
          capture = readJson(path.join(dir, 'status.json'))
          if (capture && capture.pid === pid && ['running', 'stopped', 'error'].includes(capture.phase)) break
        }
        const result = { ok: !!capture && capture.phase !== 'error', jobId, stream, pid, logPath, capture }
        if (!capture) result.logTail = tail(logPath, 800)
        return clean(result)
      } catch (error) { return { ok: false, error: String(error?.message || error) } }
    },
  }))

  ctx.effect(() => ctx.tools.register({
    name: 'watch_capture_stop',
    description: '停止实时截屏流并等它收尾。',
    parameters: { type: 'object', properties: { stream: { type: 'string', description: '要停止的实时截屏流名称' } }, required: ['stream'] },
    output: { schema: outputSchema, render },
    async execute(args = {}) {
      try {
        const stream = String(args.stream || '')
        if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(stream)) return { ok: false, error: 'bad stream name' }
        const dir = path.join(cacheRoot, stream)
        fs.writeFileSync(path.join(dir, 'stop.flag'), 'stop\n', 'utf8')
        const deadline = Date.now() + 4000
        let capture = null
        while (Date.now() < deadline) {
          await sleep(150)
          capture = readJson(path.join(dir, 'status.json'))
          if (capture && ['stopped', 'error'].includes(capture.phase)) break
        }
        return { ok: true, stream, capture }
      } catch (error) { return { ok: false, error: String(error?.message || error) } }
    },
  }))

  ctx.effect(() => ctx.tools.register({
    name: 'watch_observe',
    description: '会话外视觉观察员（默认按镜头）：用亮度变化+孤立色彩突变检测硬切/暗场渐变转场；每个镜头只总结一次，默认最多取24帧代表全程。返回每镜一条≤50字 brief；详细笔记留盘。图片不会进入主对话。',
    parameters: {
      type: 'object',
      properties: {
        stream: { type: 'string', description: '要观察的缓存流名称' },
        max_frames: { type: 'number', description: '每个镜头最多抽多少代表帧，默认24（上限24）；不超限时全看' },
        max_span_ms: { type: 'number', description: '仅兼容旧固定批次模式；镜头模式按切镜分组' },
        max_batches: { type: 'number', description: '本次最多处理几个镜头，默认1（上限20）' },
        cut_threshold: { type: 'number', description: '判定切镜的画面变化分阈值，默认40；《痴迷》硬切实测46–48，B站埃及火车真切44–66，镜头内运动最高约37' },
        color_threshold: { type: 'number', description: '颜色直方图差异阈值，默认0.18；只对孤立尖峰生效，用于抓亮度差不大的暗场/冷暖光转场，不把连续地图缩放当切镜' },
        concurrency: { type: 'number', description: '并发观察请求数，默认1（最多8）；本次多镜头时可设4' },
        model: { type: 'string', description: '可选，默认使用配置的 deepseek-v4.1-flash' },
      },
      required: ['stream'],
    },
    output: { schema: outputSchema, render },
    timeoutMs: 300000,
    async execute(args = {}) {
      try {
        const stream = String(args.stream || '')
        if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(stream)) return { ok: false, error: 'bad stream name' }
        let key = ''
        try {
          const hit = await ctx.get('credentials')?.resolve('OPENCODE_GO_API_KEY')
          key = typeof hit === 'string' ? hit : (hit?.value || '')
        } catch {}
        const env = key ? { OPENCODE_GO_API_KEY: key } : {}
        const { stdout, stderr } = await runCli(['observe', '--group', 'shot', '--stream', stream,
          '--maxFramesPerShot', String(args.max_frames ?? 24), '--cutThreshold', String(args.cut_threshold ?? 40),
          '--colorThreshold', String(args.color_threshold ?? 0.18),
          '--maxBatches', String(args.max_batches ?? 1), '--concurrency', String(Math.max(1, Math.min(8, Number(args.concurrency ?? 1)))),
          '--maxTokens', '6000', '--reasoningEffort', 'low',
          '--model', String(args.model || model), ...(endpoint ? ['--endpoint', endpoint] : [])], env, 290000)
        const parsed = JSON.parse(stdout)
        const result = { ...parsed, ok: true }
        if (stderr) result.stderr = String(stderr).slice(-500)
        return clean(result)
      } catch (error) {
        return { ok: false, error: String(error?.stderr || error?.message || error).slice(-1800) }
      }
    },
  }))

  ctx.effect(() => ctx.tools.register({
    name: 'watch_precompute',
    description: '后台整片预演算：对已经转好帧的本地电影流，按镜头分组并并发调用独立视觉观察员，把每镜一句 brief 和详细笔记写盘。用于在观看前读完电影；不会把任何简报自动送进主对话，可用 watch_cue 按播放进度解锁。',
    parameters: {
      type: 'object',
      properties: {
        stream: { type: 'string', description: '已由 watch_convert 转好帧的缓存流名称' },
        concurrency: { type: 'number', description: '并发观察请求数，默认4（最多8）' },
        max_frames: { type: 'number', description: '每镜最多代表帧，默认24' },
        cut_threshold: { type: 'number', description: '亮度切镜阈值，默认40' },
        color_threshold: { type: 'number', description: '颜色直方图尖峰阈值，默认0.18' },
      },
      required: ['stream'],
    },
    output: { schema: outputSchema, render },
    async execute(args = {}) {
      try {
        const stream = String(args.stream || '')
        if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(stream)) return { ok: false, error: 'bad stream name' }
        let key = ''
        try {
          const hit = await ctx.get('credentials')?.resolve('OPENCODE_GO_API_KEY')
          key = typeof hit === 'string' ? hit : (hit?.value || '')
        } catch {}
        if (!key) return { ok: false, error: 'OPENCODE_GO_API_KEY is not available from DSH credentials' }
        const jobId = 'pre-' + stamp() + '-' + Math.random().toString(36).slice(2, 6)
        const logPath = path.join(jobsDir, jobId + '.log')
        const pid = launchDetached(nodeExe, [watchCli, 'observe', '--group', 'shot', '--stream', stream, '--all', 'true',
          '--concurrency', String(Math.max(1, Math.min(8, Number(args.concurrency ?? 4)))),
          '--maxFramesPerShot', String(args.max_frames ?? 24), '--cutThreshold', String(args.cut_threshold ?? 40),
          '--colorThreshold', String(args.color_threshold ?? 0.18), '--maxTokens', '6000', '--reasoningEffort', 'low',
          '--model', model, ...(endpoint ? ['--endpoint', endpoint] : [])], logPath, { ELECTRON_RUN_AS_NODE: '1', OPENCODE_GO_API_KEY: key })
        const meta = { jobId, kind: 'precompute', stream, pid, startedAt: new Date().toISOString(), logPath }
        fs.writeFileSync(path.join(jobsDir, jobId + '.json'), JSON.stringify(meta, null, 2), 'utf8')
        return clean({ ok: true, ...meta, note: '后台预演算已启动；用 watch_cache_status 查 shotsDone/shotsPending，用 watch_cue 按播放进度读取。' })
      } catch (error) { return { ok: false, error: String(error?.message || error) } }
    },
  }))

  ctx.effect(() => ctx.tools.register({
    name: 'watch_cue',
    description: '按播放进度解锁电影简报：只返回“已经播到的镜头”里尚未读过的 brief，绝不返回未来镜头的内容或标题。传 at_seconds=当前片中秒数；reset=true 可重看同段。仅适用于有 info.json 的本地电影流。',
    parameters: {
      type: 'object',
      properties: {
        stream: { type: 'string', description: '已预演的本地电影缓存流名' },
        at_seconds: { type: 'number', description: '当前播放到的片中秒数（不是墙钟时间）' },
        reset: { type: 'boolean', description: 'true=把阅读游标清零，允许重新解锁已读过的镜头' },
      },
      required: ['stream', 'at_seconds'],
    },
    output: { schema: outputSchema, render },
    async execute(args = {}) {
      try {
        const stream = String(args.stream || '')
        if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(stream)) return { ok: false, error: 'bad stream name' }
        const cli = ['cue', '--stream', stream, '--atSeconds', String(args.at_seconds)]
        if (args.reset) cli.push('--reset', 'true')
        const { stdout } = await runCli(cli, {}, 30000)
        return clean({ ...JSON.parse(stdout), ok: true })
      } catch (error) { return { ok: false, error: String(error?.stderr || error?.message || error).slice(-1200) } }
    },
  }))

  ctx.effect(() => ctx.tools.register({
    name: 'watch_notes',
    description: '只读文字观察记录。默认返回按镜头的一句话简报（notes/shot-briefs.md，最省注意力）；传 full=true 才返回含详细笔记的 digest 全文。不要读 frames 原图。',
    parameters: { type: 'object', properties: { stream: { type: 'string', description: '缓存流名称' }, full: { type: 'boolean', description: 'true=返回含详细笔记的 digest 全文；默认 false=只读一镜一句的 shot-briefs' } }, required: ['stream'] },
    output: { schema: outputSchema, render },
    async execute(args = {}) {
      try {
        const stream = String(args.stream || '')
        if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(stream)) return { ok: false, error: 'bad stream name' }
        const briefFile = path.join(cacheRoot, stream, 'notes', 'shot-briefs.md')
        if (!args.full && fs.existsSync(briefFile)) return { ok: true, stream, kind: 'shot-briefs', briefs: fs.readFileSync(briefFile, 'utf8') }
        const file = path.join(cacheRoot, stream, 'notes', 'digest.md')
        if (!fs.existsSync(file)) return { ok: false, error: 'no notes yet; run watch_observe first', stream }
        return { ok: true, stream, digest: fs.readFileSync(file, 'utf8') }
      } catch (error) { return { ok: false, error: String(error?.message || error) } }
    },
  }))
}
