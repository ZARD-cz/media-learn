# media-learn

Obsidian 视频笔记插件（路线参考 Tau / LastKnightCoder-editor 的视频笔记子系统，自研实现）。

## 结构

- `server/`：本机媒体服务（Python，127.0.0.1:8799）——解析链接、代理视频流、按秒抓帧、字幕分段
- `server/player.html`：播放器页面（Obsidian 插件用 iframe 嵌入，带三按钮 + 字幕抽屉）
- `plugin/`：Obsidian 插件（进行中）
- `docs/`：方案与使用文档

## 设计来源

参考 Tau（https://github.com/LastKnightCoder/editor）的视频笔记设计：本机媒体服务流式反代、平台 provider 解耦、字幕优先转录兜底、三模式详情页。仅参考设计，不复制其代码（Tau 为 PolyForm Noncommercial 许可）。

## 服务启动

```powershell
python -X utf8 server/media_server.py --port 8799 --cookies cookies.txt
```

## 进度

- v0.1 服务端：/resolve /stream（Range 代理）/frame（按秒抓帧）/subs（字幕分段）/player 播放页；实测 B站 1920×822 抓帧与拖动均正常
- 下一步：插件本体（独立播放器标签页、三按钮写回笔记、字幕抽屉摘录、视频缓存询问）

## 安卓独立运行（Termux）

见 [docs/termux-android.md](docs/termux-android.md)：在手机上跑本机服务，插件连 127.0.0.1:8799。

## 视频缓存（v0.17）

- 策略：默认**总是缓存**，解析成功后服务端后台边下边看（视频轨 + 音频轨），播放器工具条显示 `💾 缓存中 xx%` / `💾 已缓存 xxMB`。
- 目录：`--cache-dir`，Windows 默认 `E:\Obsidian\_video_cache`，其他平台默认仓库上级目录 `_video_cache`；上限 `--cache-max-gb`（默认 5GB），超出按 LRU（最久未看）自动清理。
- 内容：每个视频 `cache/<平台>-<vid>/` 下 `meta.json`、`video.mp4`、`audio.m4a`、`subs.json`（抓到字幕时）。
- 缓存命中：`/resolve` 返回 `cached: true`，播放/声音/字幕/截图全部走本地文件，**断网也能看**；未命中才走在线代理。
- 接口：`/cache/list`、`/cache/status/<key>`、`/cache/start?url=`、`/cache/delete/<key>`、`/cache/clear`。
- 说明：缓存不随 Obsidian Sync 同步；移动端暂不做缓存，手机连电脑时缓存落在电脑上。
