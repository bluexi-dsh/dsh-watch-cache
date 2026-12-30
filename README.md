# dsh-watch-cache · 观影缓存

> 状态：**早期实验版 0.1.0-alpha.4**。**代看模式是当前主线**：其他 AI/会话可以直接调用 `watch_video`（本地文件）或 `watch_bilibili`（B站 BV 号/链接，插件先下载到本机再代看）让独立观察员看视频并拿回文字笔记。预读同看是实验分支；音频理解、网页播放器自动控制尚未接入。

## 开始前最重要的一件事：你需要自备“能看图片”的模型服务

这个插件本身**不包含视觉模型，也不赠送任何订阅额度**。它负责截帧、切镜、保存缓存；真正“看图写笔记”的，是插件另外调用的一款支持图片输入的模型。因此，只有文本聊天模型、或者只有 DSH 主对话账号，并不等于就能直接跑自动观察员。

| 你有什么 | 能用自动观察员吗 | 说明 |
|---|---|---|
| **OpenCode Go 订阅** | ✅ 已验证 | 这是作者目前实际使用的方案。用其中 `deepseek-v4.1-flash` 的视觉能力看缓存帧；需要在你自己的 DSH 本地凭据里配置**你自己的** `OPENCODE_GO_API_KEY`。调用会占**你自己的** OpenCode Go 额度。别人的 Key 和额度不会随插件送给你。 |
| 其他兼容 OpenAI Chat Completions 的视觉 API | ⚠️ 理论可配、未验证其他家 | 在插件配置中设置 `endpoint`（完整聊天补全地址）和支持图片的 `model`。**当前版本的密钥仍固定从 DSH 凭据 `OPENCODE_GO_API_KEY` 读取**——即使接别家服务，也要把别家的 Key 放在这个条目名下面（名字是历史原因，后续才做通用化）。请自行确认该服务支持多图输入并遵守它自己的计费与隐私规则。 |
| 只有一个本机运行、兼容 OpenAI 接口的多模态模型 | ⚠️ 未实机验证 | 同样设置 `endpoint` / `model`；当前仍需一个占位 Key 放在 `OPENCODE_GO_API_KEY` 条目中。 |
| 只有 DeepSeek 官方主模型账号/Key | ❌ 目前不能直接用于本插件的自动观察员 | DeepSeek 官方模型在 DSH 主对话里能读图片；但本插件现在直接连 OpenCode Go 的接口，**尚未接入 DeepSeek 官方账号的鉴权通道**。不能用“主对话能看图”推断插件也能用它。 |
| 没有任何支持视觉的模型 API | ❌ 自动文字笔记不可用 | 转帧、切镜、屏幕缓存仍可运行；可把缓存交给手动选定的其他观察员，但不会自动生成 `brief`。 |

> 说明：以上“已验证”只指 OpenCode Go + `deepseek-v4.1-flash` 这条路径；其他付费订阅是否包含视觉模型、价格、额度，以及第三方接口能否接受多图，均需按对方说明核对。当前没有“免 Key 公共版”。

## 两种用法

1. **后台代看（当前主推）**：其他 DSH 会话或 AI 想看一段视频时调用 `watch_video`，一次完成转帧、切镜、并发观察，只返回每镜一句和笔记路径。它不要求同步播放，也不把原图放进调用者的上下文。
2. **预读同看（实验分支）**：先 `watch_precompute` 预读整片，播放时用 `watch_cue(at_seconds)` 只解锁已播镜头。暂停/继续网页播放器和声音理解还没做，暂时不要把这条当成完整的实时同看。

一个给 [DeepSeek Harness（DSH）](https://github.com/deepseek-ai) 用的 host-only 插件：把本地电影或电脑屏幕上正在播放的视频变成带时间轴的帧缓存，再由独立的视觉观察员把每个镜头写成一句简短文字。**原图只留在硬盘上，主对话只看文字笔记。**

## 它解决什么

直接让主对话读几十张视频截图，会让图片一直留在上下文里，越看越贵、越看越挤。这个插件把“看画面”拆出去：

```
本地电影 → video-to-cache.py → frames/ + manifest.jsonl + info.json
屏幕播放 → screen_capture.py → 同一套缓存（按设置 fps 抓屏）
                              ↓
                    亮度突变 + 孤立颜色突变 = 切镜
                              ↓
             每个镜头均匀取最多 24 帧 → 独立视觉 API 调用
                              ↓
               notes/sNNNN.md（详细）+ shot-briefs.md（一镜一句）
                              ↓
                  主对话只读 brief / watch_cue
```

- 独立调用只看到当前镜头的帧，**不继承主对话历史**；图片不会进入主对话。
- 默认按镜头总结（不是按固定秒数乱切）：一个镜头一句 ≤50 字 `brief`，详细笔记留盘，需要时回查。
- `watch_precompute` 可在后台并发预演算整片；`watch_cue` 按播放秒数只解锁已经播到的镜头，不在用户观看前泄露后面的内容。
- `watch_video` 是给其他 AI 的一键代看入口：给本地短视频路径和可选的起止秒，它自动完成转帧+分镜+观察并返回每镜一句。
- 不重做音频/字幕。语音转写、声音理解是另一条线，尚未并入本插件。

## B站视频（0.1.0-alpha.4 新增）

不用先手动下载——给 `watch_bilibili` 一个 BV 号或视频链接（支持 `?p=2` 分P 和起止秒）即可：

```json
{"bvid":"BV1tW2nzgEjq","start_seconds":0,"end_seconds":60,"fps":2,"width":640,"quality":75}
```

它做的事：`x/web-interface/view` 取标题/时长/分P cid → `x/player/playurl` 取 durl 直链（单文件 mp4）→ 下载到 `cacheRoot/.bilibili/<BV>-p<页>-<cid>.mp4`（已有同尺寸文件会复用）→ 之后与 `watch_video` 完全同一条管线（转帧→切镜→独立观察→brief/笔记）。返回结果多一个 `source`：`title/owner/durationSec/cid/page/videoQuality/file`。

- 匿名请求一般拿到 360P–720P；本机若有 `~/.bili-ai/credentials.json`（B站登录凭据，可选）会自动带上 cookie 争取更高画质。不需要登录也能用。
- 默认拒绝总时长超过 1800 秒的视频（`max_seconds` 可调），免得把整部电影拖下来；长片请等后续版本做分段拉流。
- 只支持 `durl`（单文件 mp4）的普通投稿；纯 dash / 付费 / 地区限制的视频会直接报错，不绕过。
- B站 CC 字幕还没接，读的是画面里的硬字幕；有些 UP 的字幕是自动字幕或内嵌字幕，不在画面里就读不到。

## 已验证的范围

在 Windows 11 x64、DSH `0.3.0-rc.4` 上实测：

- 本地短视频转换（MP4/H.264 + AAC）与 `--start/--end` 定点转换；
- 屏幕主屏 / 负 x 左副屏区域实时抓帧（2fps、宽640、JPEG75）；
- 合成视频、真实电影片段、B站页面视频的“帧缓存→分镜→观察员→文字笔记”；
- `watch_video` 一键代看：《痴迷》1:30:55–1:31:10 的15秒片段一次调用返回2镜、30帧和两条 brief；
- `watch_precompute` 并发4路：45 秒、4 镜约 29 秒完成；
- 《痴迷》终幕 1:30:55–1:44:15：18 分钟区间转帧约 4 分 09 秒、44 个叙事镜头的观察约 2 分 52 秒（早期测试数据，机器和网络不同会变）。

这是原型数据，不代表任意电影都准确。**长镜头、极慢淡入淡出、闪白、快速摇镜、小字幕都可能误切或漏信息**；画面笔记也不能证明台词是谁说的。

## 未完成 / 已知限制

- **没有集成音频**：没有语音转写、说话人分离、语气/音乐/音效理解。它只读画面和画面内可见文字（硬字幕）。
- **没有网页播放器控制**：当前屏幕抓帧只读不控；不具备自动暂停/恢复网页视频的工具。
- 整片预演算很耗时，取决于镜头数、API 延迟和并发；完整 2 小时电影未作为一次流程验证。
- 实时屏幕抓帧仅 Windows；窗口被遮挡会截到遮挡物，多屏需用物理像素 `region` 指定区域。
- 自动观察员需要**自备支持图片输入的模型服务**（见开头表格）。已验证的是 OpenCode Go 的 `deepseek-v4.1-flash`；也可配置 `endpoint` / `model` 接兼容服务。费用和额度由你自己的服务账户承担。
- 不自动清理缓存；帧文件会持续占用磁盘。请自行管理 `watch-cache/` 下的旧目录。
- 低清/小字台词可能误读：需要读硬字幕时建议 `width>=640, quality>=75`；`watch_observe` 的返回只是候选描述，重要结论请回查原帧或原音频。
- 还没有 npm 发布、CI 测试或独立安全审计。请只在可信的本地环境安装。

## 安装（DSH desktop profile）

本仓库是可直接安装的 DSH bundle（`package.json` 里声明 `dsh.bundle.patch`）。

1. 把本目录放到一个**持久、非临时的英文路径**（或用 `git clone`）。不要放在 `%TEMP%`。
2. 在 DSH 的插件管理页面选择从本地目录添加插件，或命令行：

   ```powershell
   dsh plugin --profile <你的profile> add <dsh-watch-cache目录>
   ```

   当前已在 Windows x64、DSH 0.3.0-rc.4 验证；Windows 上的 desktop profile 常为 `desktop`。装完按提示重启/重载。
3. 准备一个 Python 3.10+ 环境，安装依赖：

   ```powershell
   python -m pip install pillow numpy opencv-python-headless
   ```

   - 屏幕抓帧用 Pillow + NumPy；本地视频转换用 OpenCV + NumPy。
   - 如果 `python` 不在 PATH 或不方便换环境，在插件配置里设置：

     ```yaml
     capturePython: 'C:\Tools\py311\python.exe'
     videoPython: 'C:\Tools\py311\python.exe'
     ```
4. 准备视觉模型服务（见开头表格）：默认验证路径是在你自己的 DSH 本地凭据保存 `OPENCODE_GO_API_KEY`，默认调用 OpenCode Go 的 `deepseek-v4.1-flash`。若使用其他兼容服务，配置 `endpoint: 'https://<host>/v1/chat/completions'`、相应 `model`，并把该服务的 Key 放到同一个 `OPENCODE_GO_API_KEY` 条目（当前版本尚不支持自定义凭据名）。
5. 安装完成后，当前会话应出现这些工具：

   | 工具 | 用途 |
   |---|---|
   | `watch_video` | **其他 AI 一键代看本地短视频**：自动转换 + 切镜 + 并发观察，返回每镜 brief；片段超过120秒只转帧，再用预读 |
   | `watch_bilibili` | **B站视频一键代看**（0.1.0-alpha.4）：给 BV 号或视频链接，先下载直链到 `.bilibili/` 再走同一套转换 + 观察；支持分P、起止秒 |
   | `watch_convert` | 本地视频 → 帧缓存 + 时间轴（后台运行，支持 `wait_seconds`） |
   | `watch_capture_start` / `watch_capture_stop` | 主屏或 `region` 实时抓帧（0.2–6fps 可调） |
   | `watch_cache_status` | 查看帧数、批次数或分镜进度 |
   | `watch_observe` | 对下一批/下一镜调用独立视觉观察员，返回 `brief` |
   | `watch_precompute` | 后台整片并发预演算（默认并发4） |
   | `watch_cue` | 按片中秒数只解锁已播镜头的简报 |
   | `watch_notes` | 默认读一镜一句总表；`full:true` 才读详细 digest |

可选的插件配置项：`cacheRoot`（默认 `~/.dsh/watch-cache`）、`toolsDir`、`capturePython`、`videoPython`、`nodeExecutable`、`model`、`endpoint`。默认值适用大多数桌面环境；不必改 `toolsDir`，它默认使用包内 `runtime/`。**注意：`endpoint` 和 `model` 可以改，凭据名目前固定是 `OPENCODE_GO_API_KEY`。**

## 快速使用

### 给其他 AI 的推荐入口（代看）

在任意装了这个插件的 DSH 会话里说：

> 看这段视频：`D:\电影\某片.mp4`，从 30:00 到 30:45；给我每镜一句的简记。

对应一个 `watch_video` 调用：

```json
{"video_path":"D:\\电影\\某片.mp4","start_seconds":1800,"end_seconds":1845,"fps":2,"width":640,"quality":75}
```

它返回 `processed[].brief`（每镜一句）和 `notes` 路径。默认最多等转换120秒；只同步观察 ≤120秒的片段。更长的电影用后面的预读入口。

### 完整流程 / 预读同看（实验）

1. `watch_convert(video_path, stream, fps=2, width=640, quality=75, start_seconds=1800, end_seconds=1845, wait_seconds=45)`
2. `watch_observe(stream, max_batches=1)`，或 `watch_precompute(stream, concurrency=4)` 后台整片跑
3. `watch_notes(stream)` 读一镜一句；需要细节时再读 `notes/sNNNN.md`
4. 预演算后的同步观看：`watch_cue(stream, at_seconds=<当前播放到第几秒>)`，只返回已经播完的镜头

实时看网页视频：

1. 把浏览器播放器窗口放在主屏或指定副屏区域，确认窗口没有被遮挡；
2. `watch_capture_start(stream='screen-测试', fps=2, width=640, quality=75, region='x,y,w,h', duration_seconds=20)`；
3. 结束后 `watch_observe(stream)`；详细笔记留在 `watch-cache/<stream>/notes/`。

主对话只调用 `watch_observe` / `watch_notes` / `watch_cue` 即可拿到文字；不要在主对话里直接对 `frames/` 调用 `read_image`，否则仍会把图片塞进上下文。

## 隐私与费用

- 原始帧、字幕、笔记都保存在本机 `cacheRoot`。
- `watch_observe` 会把当前镜头采样帧（JPEG base64）发送给你配置的视觉接口；本插件当前**不发送音频**。上传前请确认该服务的隐私与计费规则。
- 每个镜头一次独立请求，默认最多 24 帧；并发会增加同时请求数。失败或限流时用 `watch_cache_status` 查看进度，重新调用即可继续未完成镜头。

## 目录结构

```
dsh-watch-cache/
  index.js                 DSH host 插件与工具注册
  runtime/watch-cache.mjs  缓存、分镜、预演算、cue、观察员
  runtime/screen_capture.py  实时屏幕采集
  runtime/video-to-cache.py  本地视频转换
  runtime/bili-fetch.mjs     B站视频取直链并下载到 .bilibili/（watch_bilibili 用）
  locale/zh.json, en.json, icon.svg
  cordis.patch.yml
```

## 设计取舍

- 切镜：64×36 灰度平均绝对差 ≥40 判硬切；另以 64×36 RGB 直方图差异 ≥0.18 且为孤立尖峰抓色温/暗场转场。阈值在《痴迷》和 B站样本上校准，不是通用电影分割器。
- 默认每镜最多 24 帧；超过才均匀抽稀。时间由缓存帧时间决定，1fps 和 2fps 下同样秒数的“镜头长”不同；属于采样粒度，不是电影学定义。
- 观察员只写 `brief`（≤50字）和详细笔记，不负责给出绝对可靠的剧情结论；音频、角色身份、因果均需另证。

欢迎试用后反馈误切、漏看、字幕误读或安装问题。等音频与播放器联动完成后再补完整功能。
