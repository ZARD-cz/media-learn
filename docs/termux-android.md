# 安卓独立运行（Termux 本机服务）

> 目标：不用电脑，在手机上跑 media_server.py，Obsidian 插件连 `http://127.0.0.1:8799`。播放、时间戳、截图（ffmpeg 高清帧）、字幕全部可用。

## 一次性安装（Termux）

1. 安装 **Termux**（从 F-Droid 或 GitHub 下载，别用 Google Play 那个已停更的版本）。
2. 打开 Termux，依次执行：

```bash
pkg update -y
pkg install -y python ffmpeg git curl
pip install -U pip yt-dlp
```

3. 把项目拉到手机（任选一种）：
   - 直接 clone：`git clone https://github.com/ZARD-cz/media-learn ~/media-learn`
   - 或从电脑把 `media-learn/server` 整个目录拷到手机（USB / 网盘 / Syncthing 均可）。
4. （可选）让字幕可用：把电脑上导出的 `cookies.txt` 放到 `~/media-learn/server/`，脚本会自动带上。

## 每次使用

```bash
cd ~/media-learn/server
bash termux-start.sh
```

看到 `{"ok": true ...}` 即成功。想每次开 Termux 自动启动，可把 `bash ~/media-learn/server/termux-start.sh` 加进 `~/.bashrc`，或安装 **Termux:Widget** 在桌面放一个一键启动图标。

## Obsidian 手机端设置

1. 插件目录 `.obsidian/plugins/video-capture/`（3 个文件）同步到手机（Obsidian Sync 勾选「已安装的插件」即可）。
2. 手机 Obsidian → 设置 → 第三方插件 → 启用 **Video Capture**。
3. 插件设置：
   - **服务地址**：`http://127.0.0.1:8799`
   - **访问 token**：留空（本机回环，不需要）
   - 其他项（服务脚本/Python 路径/cookies）手机端用不到，保持默认即可。
4. 打开带 `url` 属性的视频笔记 → 命令面板 → `Video Capture: 打开视频播放器`。

## 注意事项与排查

- **必须让 Termux 常驻**：系统设置 → 应用 → Termux → 电池 → 「无限制」；使用 `termux-wake-lock`（脚本已尝试调用）。息屏后系统仍可能杀进程，被杀就重新跑一次脚本。
- 手机端 **YouTube 需要代理**；B站未登录只能看不能取字幕（cookies.txt 同电脑）。
- 抓帧/解析时手机发热、耗电明显，属正常（ffmpeg 软解）。
- 8799 端口冲突：`pkill -f media_server.py` 后重跑脚本。
- 看不到 LAN 日志没关系：手机端用 127.0.0.1，不需要 --host 0.0.0.0。
- 如果 Termux 里 `ffmpeg` 缺失，抓帧会报 ffmpeg 找不到；`pkg install ffmpeg` 后重试。

## 和电脑端的关系

两边是同一份代码，只是服务在哪跑：电脑跑就填电脑局域网地址；手机自己跑就填 127.0.0.1。不需要同时开。