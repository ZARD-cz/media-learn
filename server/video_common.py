# -*- coding: utf-8 -*-
"""视频笔记公共工具：解析链接、拿在线视频流地址、抓帧、时间戳格式化。

依赖：yt-dlp（pip install yt-dlp）、ffmpeg（已在 PATH 或 winget 目录）。
全部函数只读在线资源，不写 vault，写库由调用脚本负责。
"""
import os, re, sys, json, glob, subprocess, shutil

VAULT = os.environ.get("VAULT") or r"E:\Obsidian\cc_oi"
SHOT_DIR = os.path.join(VAULT, "99 附件", "视频截图")
SUB_DIR = os.path.join(VAULT, "99 附件", "字幕")
UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36"


def find_ffmpeg():
    p = shutil.which("ffmpeg")
    if p:
        return p
    cands = []
    for pat in [
        r"C:\Users\*\AppData\Local\Microsoft\WinGet\Packages\Gyan.FFmpeg_*\ffmpeg-*\bin\ffmpeg.exe",
        r"C:\ffmpeg\bin\ffmpeg.exe",
        r"C:\Program Files\ffmpeg\bin\ffmpeg.exe",
    ]:
        cands += glob.glob(pat)
    if cands:
        return sorted(cands)[-1]
    raise RuntimeError("找不到 ffmpeg.exe，请把它加入 PATH 或在 video_common.py 里写死路径")


FFMPEG = None


def ffmpeg_path():
    global FFMPEG
    if FFMPEG is None:
        FFMPEG = find_ffmpeg()
    return FFMPEG


# ---------- 时间戳 ----------
def parse_ts(s):
    """'12:16' / '1:02:03' / '75' -> 秒数"""
    s = str(s).strip().strip("[]")
    if not s:
        raise ValueError("空时间戳")
    parts = s.split(":")
    if len(parts) > 3:
        raise ValueError("时间戳格式不对：%s" % s)
    sec = 0
    for p in parts:
        sec = sec * 60 + int(p)
    return sec


def fmt_ts(sec, force_hours=False):
    sec = int(sec)
    h, rem = divmod(sec, 3600)
    m, s = divmod(rem, 60)
    if h or force_hours:
        return "%d:%02d:%02d" % (h, m, s)
    return "%02d:%02d" % (m, s)


def safe_name(s):
    s = re.sub(r'[\\/:*?"<>|#^\[\]]', "_", str(s)).strip().strip(".")
    s = re.sub(r"\s+", " ", s)
    return s[:120] or "video"


# ---------- 链接识别 ----------
BV_RE = re.compile(r"(BV[0-9A-Za-z]{10})")
PAGE_RE = re.compile(r"[?&]p=(\d+)")
YT_RE = re.compile(r"(?:youtu\.be/|youtube\.com/(?:watch\?[^#]*v=|shorts/|embed/|live/))([0-9A-Za-z_-]{6,})")


def page_of(url):
    """B站分 P 号；没有 p= 参数时算第 1 P。"""
    m = PAGE_RE.search(url or "")
    if not m:
        return 1
    try:
        return max(1, int(m.group(1)))
    except (TypeError, ValueError):
        return 1


def canonical(url):
    """返回 (platform, canonical_url, vid, embedded_url)"""
    url = (url or "").strip().strip('<>"')
    m = BV_RE.search(url)
    if m:
        bv = m.group(1)
        p = page_of(url)
        can = "https://www.bilibili.com/video/%s" % bv
        if p > 1:
            can += "?p=%d" % p
        return "B站", can, bv, can
    m = YT_RE.search(url)
    if m:
        vid = m.group(1)
        can = "https://www.youtube.com/watch?v=%s" % vid
        return "YouTube", can, vid, can
    if re.search(r"bilibili\.com", url):
        return "B站", url, "", url
    if re.search(r"youtube\.com|youtu\.be", url):
        return "YouTube", url, "", url
    return "其他", url, "", url


def ts_link(url, sec):
    """把视频链接变成带时间跳转的链接（B站 ?t=秒，YouTube &t=秒）"""
    platform, can, vid, emb = canonical(url)
    if platform == "B站":
        sep = "&" if "?" in can else "/?"
        return "%s%st=%d" % (can, sep, int(sec))
    if platform == "YouTube":
        if "?" in can:
            return "%s&t=%ds" % (can, int(sec))
        return "%s?t=%ds" % (can, int(sec))
    if "#" in url:
        return "%s&t=%d" % (url, int(sec))
    return "%s#t=%d" % (url, int(sec))


# ---------- yt-dlp 元数据 ----------
def ytdlp_opts(**kw):
    import yt_dlp  # 延迟导入，便于没装时给出清楚报错
    opts = {
        "quiet": True,
        "no_warnings": True,
        "noplaylist": True,
        "skip_download": True,
        "retries": 3,
        "socket_timeout": 25,
    }
    opts.update(kw)
    return opts


def probe(url, cookies_from_browser="", proxy="", max_height=1080, cookie_file=""):
    """拿标题/UP主/时长/平台/直链视频流（只要视频轨，抓帧用）。"""
    import yt_dlp
    opts = ytdlp_opts()
    if cookies_from_browser:
        opts["cookiesfrombrowser"] = (cookies_from_browser,)
    if proxy:
        opts["proxy"] = proxy
    if cookie_file:
        opts["cookiefile"] = cookie_file
    with yt_dlp.YoutubeDL(opts) as ydl:
        info = ydl.extract_info(url, download=False)
    if info.get("_type") == "playlist":
        entries = [e for e in (info.get("entries") or []) if e]
        if not entries:
            raise RuntimeError("这个链接是空播放列表")
        info = entries[0]
    platform, can, vid, emb = canonical(url)
    title = info.get("title") or ""
    uploader = info.get("uploader") or info.get("channel") or info.get("creator") or ""
    duration = info.get("duration") or 0
    stream = pick_video_stream(info, max_height)
    if not stream:
        raise RuntimeError("拿不到视频流地址（可能需要 cookies，试试 --cookies edge）")
    return {
        "title": title,
        "uploader": uploader,
        "duration": int(duration or 0),
        "duration_text": fmt_ts(duration) if duration else "",
        "platform": platform,
        "canonical_url": can,
        "vid": vid,
        "webpage_url": info.get("webpage_url") or can,
        "stream_url": stream.get("url"),
        "stream_ext": stream.get("ext") or "",
        "stream_height": stream.get("height") or 0,
        "http_headers": info.get("http_headers") or {},
        "subtitles": sorted((info.get("subtitles") or {}).keys()),
        "autosubs": sorted((info.get("automatic_captions") or {}).keys()),
    }


def pick_video_stream(info, max_height=1080):
    formats = info.get("formats") or []
    if not formats and info.get("url"):
        formats = [info]
    best, best_score = None, None
    for f in formats:
        u = f.get("url")
        if not u:
            continue
        if f.get("vcodec") in (None, "none"):
            continue
        h = f.get("height") or 0
        if max_height and h and h > max_height:
            continue
        vonly = 1 if f.get("acodec") in (None, "none") else 0
        ext_mp4 = 1 if (f.get("ext") == "mp4") else 0
        proto_ok = 1 if str(f.get("protocol") or "").startswith(("http", "m3u8")) else 0
        score = (vonly, ext_mp4, proto_ok, h, f.get("tbr") or 0, f.get("filesize") or 0)
        if best_score is None or score > best_score:
            best, best_score = f, score
    return best


# ---------- 抓帧 ----------
def grab_frame(stream_url, sec, out_png, platform="B站", user_agent=UA, timeout=120):
    """用 ffmpeg 从在线流抓某一秒的一帧，写出 PNG（无损高清）。"""
    headers = ["-user_agent", user_agent]
    if platform == "B站":
        headers += ["-headers", "Referer: https://www.bilibili.com/\r\n"]
    extra = []
    if out_png.lower().endswith((".jpg", ".jpeg")):
        extra = ["-q:v", "2"]
    cmd = [ffmpeg_path(), "-y", "-hide_banner", "-loglevel", "error"] + headers + [
        "-ss", "%d" % int(sec),
        "-i", stream_url,
        "-frames:v", "1",
        "-pix_fmt", "rgb24",
    ] + extra + [out_png]
    flags = subprocess.CREATE_NO_WINDOW if os.name == "nt" else 0
    p = subprocess.run(cmd, capture_output=True, timeout=timeout, creationflags=flags)
    if p.returncode != 0 or not os.path.exists(out_png) or os.path.getsize(out_png) < 1024:
        raise RuntimeError("ffmpeg 抓帧失败：%s" % (p.stderr.decode("utf-8", "replace")[-400:]))
    return out_png


if __name__ == "__main__":
    print("vault =", VAULT)
    print("ffmpeg =", ffmpeg_path())
    print("demo ts_link:", ts_link("https://www.bilibili.com/video/BV1uPCvzzEGC", 100))
