# -*- coding: utf-8 -*-
r"""视频播放/抓帧/字幕本地服务（只监听 127.0.0.1）。

给 Obsidian 插件 video-capture 用：
  GET  /health
  GET  /resolve?url=...            解析链接，返回会话 id 和元数据
  GET  /stream/<sid>               代理视频流（透传 Range，可拖动进度）
  GET  /frame/<sid>?t=秒&format=jpg  抓该秒的一帧，直接返回图片字节
  GET  /subs/<sid>?langs=...       抓字幕，返回纯文本（失败返回 ok:false）

启动：
  python media_server.py --port 8799
  python media_server.py --port 8799 --cookies "E:\Obsidian\_tools\video\cookies.txt"
  python media_server.py --port 8799 --proxy "http://127.0.0.1:7890"   # YouTube 用
"""
import os, re, sys, json, time, uuid, argparse, threading, subprocess, urllib.parse, urllib.request, urllib.error, shutil, tempfile
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import video_common as vc
import cache_manager as cm

UA = vc.UA
SESSIONS = {}
LOCK = threading.Lock()
CONFIG = {"cookies": "", "proxy": "", "max_height": 1080, "frame_format": "jpg", "token": "",
          "cache_dir": "", "cache_max_gb": 5, "cache_policy": "always"}
SERVER_DIR = os.path.dirname(os.path.abspath(__file__))


LOG_PATH = os.path.join(os.path.dirname(os.path.abspath(__file__)), "media_server.log")


def log(*a):
    msg = " ".join(str(x) for x in a)
    line = time.strftime("%H:%M:%S") + " " + msg
    print(line, flush=True)
    try:
        with open(LOG_PATH, "a", encoding="utf-8") as f:
            f.write(time.strftime("%Y-%m-%d ") + line + "\n")
    except OSError:
        pass


_COOKIE_TMP = []


def _cookie_copy():
    """每次 yt-dlp 调用都用独立临时副本：yt-dlp 退出时会把 cookie jar 写回文件，
    多个解析/缓存线程共用同一份会短暂写到半截，别的线程读到的就是
    “does not look like a Netscape format cookies file”。"""
    src = CONFIG["cookies"]
    if not (src and os.path.exists(src)):
        return ""
    now = time.time()
    for p in list(_COOKIE_TMP):
        try:
            if now - os.path.getmtime(p) > 600:
                os.remove(p); _COOKIE_TMP.remove(p)
        except OSError:
            if p in _COOKIE_TMP:
                _COOKIE_TMP.remove(p)
    try:
        fd, tmp = tempfile.mkstemp(prefix="vc-cookies-", suffix=".txt")
        os.close(fd)
        shutil.copyfile(src, tmp)
        _COOKIE_TMP.append(tmp)
        return tmp
    except OSError:
        return src


def ytdlp_opts(**kw):
    import yt_dlp
    o = {"quiet": True, "no_warnings": True, "noplaylist": True, "skip_download": True,
         "retries": 3, "socket_timeout": 25}
    cookie = _cookie_copy()
    if cookie:
        o["cookiefile"] = cookie
    if CONFIG["proxy"]:
        o["proxy"] = CONFIG["proxy"]
    o.update(kw)
    return o


def resolve(url):
    """返回会话信息；同一链接 10 分钟内复用。"""
    url = (url or "").strip()
    if not url:
        raise ValueError("缺少 url")
    with LOCK:
        for sid, s in SESSIONS.items():
            if s["url"] == url and time.time() - s["ts"] < 600:
                key = s.get("cache_key") or cm.key_of(s.get("platform"), s.get("vid"), s.get("page"))
                if key and cm.lookup(s.get("platform"), s.get("vid"), s.get("page")):
                    paths = cm.serve_paths(key)
                    meta = cm.get_meta(key) or {}
                    if paths.get("muxed"):
                        s.update({"cache_ready": True, "cache": "ready", "cache_size": meta.get("size", 0),
                                  "cache_video": paths["muxed"], "cache_audio": None, "audio_url": "",
                                  "muxed": True, "video_has_audio": True})
                    else:
                        s.update({"cache_ready": True, "cache": "ready", "cache_size": meta.get("size", 0),
                                  "cache_video": paths["video"], "cache_audio": paths["audio"],
                                  "muxed": False, "video_has_audio": False})
                    cm.touch(key)
                elif key:
                    try:
                        s["cache"] = cm.status(key).get("status") or "none"
                    except Exception:
                        pass
                return sid, s
    import yt_dlp
    try:
        opts = ytdlp_opts()
        with yt_dlp.YoutubeDL(opts) as ydl:
            info = ydl.extract_info(url, download=False)
    except Exception as e:
        platform, can, vid, emb = vc.canonical(url)
        page = vc.page_of(url)
        key = cm.key_of(platform, vid, page)
        if cm.lookup(platform, vid, page):
            sid = uuid.uuid4().hex[:12]
            meta = cm.get_meta(key) or {}
            s = {"sid": sid, "url": url, "ts": time.time(), "title": meta.get("title") or "",
                 "uploader": meta.get("uploader") or "", "duration": int(meta.get("duration") or 0),
                 "platform": platform, "canonical_url": can, "vid": vid, "page": page, "stream_url": "",
                 "stream_ext": "mp4", "height": meta.get("quality") or 0,
                 "referer": "https://www.bilibili.com/" if platform == "B站" else "",
                 "audio_url": "", "subtitles": [], "autosubs": [],
                 "cache_key": key, "cache_ready": True, "cache": "ready", "cache_size": meta.get("size", 0)}
            paths = cm.serve_paths(key)
            if paths.get("muxed"):
                s["cache_video"] = paths["muxed"]
                s["cache_audio"] = None
                s["audio_url"] = ""
                s["muxed"], s["video_has_audio"] = True, True
            else:
                s["cache_video"], s["cache_audio"] = paths["video"], paths["audio"]
                s["muxed"], s["video_has_audio"] = False, False
            with LOCK:
                SESSIONS[sid] = s
            cm.touch(key)
            log("resolve offline from cache", key)
            return sid, s
        raise
    if info.get("_type") == "playlist":
        info = (info.get("entries") or [info])[0]
    platform, can, vid, emb = vc.canonical(url)
    page = vc.page_of(url)
    fmt = vc.pick_video_stream(info, CONFIG["max_height"])
    if not fmt and info.get("url"):
        fmt = {"url": info["url"], "ext": "mp4"}
    if not fmt:
        raise RuntimeError("拿不到视频流（可能需要登录 cookies 或代理）")
    audio_fmt = pick_audio_stream(info)
    if not audio_fmt and (fmt.get("acodec") or "none") == "none":
        # 分离音频轨拿不到时，退回“视频+音频合一”的完整格式，宁可掉一点清晰度也不能没声音
        comb = pick_combined(info, CONFIG["max_height"])
        if comb:
            log("no audio-only stream; fallback to combined height", comb.get("height"), "ext", comb.get("ext"))
            fmt = comb
    sid = uuid.uuid4().hex[:12]
    s = {
        "sid": sid, "url": url, "ts": time.time(),
        "title": info.get("title") or "", "uploader": info.get("uploader") or "",
        "duration": int(info.get("duration") or 0), "platform": platform,
        "canonical_url": can, "vid": vid, "page": page,
        "stream_url": fmt.get("url"), "stream_ext": fmt.get("ext") or "mp4",
        "height": fmt.get("height") or 0,
        "referer": "https://www.bilibili.com/" if platform == "B站" else "",
        "audio_url": (audio_fmt or {}).get("url") or "",
        "video_has_audio": (fmt.get("acodec") or "none") != "none",
        "muxed": False,
        "subtitles": sorted((info.get("subtitles") or {}).keys()),
        "autosubs": sorted((info.get("automatic_captions") or {}).keys()),
    }
    key = cm.key_of(platform, vid, page)
    s["cache_key"] = key
    s["cache_ready"] = False
    if cm.lookup(platform, vid, page):
        paths = cm.serve_paths(key)
        meta = cm.get_meta(key) or {}
        if paths.get("muxed"):
            s.update({"cache_ready": True, "cache": "ready", "cache_size": meta.get("size", 0),
                      "cache_video": paths["muxed"], "cache_audio": None, "audio_url": "",
                      "muxed": True, "video_has_audio": True})
        else:
            s.update({"cache_ready": True, "cache": "ready", "cache_size": meta.get("size", 0),
                      "cache_video": paths["video"], "cache_audio": paths["audio"]})
            # 命中“只有 video.mp4”的老缓存：看真实文件里有没有音轨
            s["muxed"] = False
            s["video_has_audio"] = False if paths.get("audio") else _probe_has_audio(paths.get("video"))
        cm.touch(key)
    else:
        st = cm.status(key)
        s["cache"] = st.get("status") or "none"
        if CONFIG["cache_policy"] != "never" and CONFIG["cache_dir"] and s.get("stream_url"):
            try:
                st = cm.start(s, s["stream_url"], s.get("audio_url"), s.get("height"))
                s["cache"] = st.get("status") or "none"
            except Exception as e:
                log("cache start failed", repr(e)[:200])
    with LOCK:
        SESSIONS[sid] = s
    log("resolve", platform, vid or "", s["title"][:40], "height", s["height"], "cache", s.get("cache"),
        "audio", bool(s.get("audio_url")), "vhasaudio", bool(s.get("video_has_audio")))
    return sid, s


def pick_audio_stream(info):
    formats = info.get("formats") or []
    best, score = None, None
    for f in formats:
        u = f.get("url")
        if not u or f.get("acodec") in (None, "none"):
            continue
        if f.get("vcodec") not in (None, "none"):
            continue
        if not str(f.get("protocol") or "").startswith(("http", "m3u8")):
            continue
        sc = (f.get("tbr") or 0, f.get("filesize") or 0)
        if score is None or sc > score:
            best, score = f, sc
    return best


def _probe_has_audio(path):
    """ffprobe 判断文件里有没有音频流：老缓存里的 video.mp4 可能是“视频+音频合一”。"""
    if not path or not os.path.exists(path):
        return False
    ff = ""
    try:
        ff = vc.ffmpeg_path() or ""
    except Exception:
        ff = ""
    probe = os.path.join(os.path.dirname(ff), "ffprobe.exe" if os.name == "nt" else "ffprobe") if ff else "ffprobe"
    try:
        p = subprocess.run([probe, "-v", "error", "-select_streams", "a", "-show_entries", "stream=index",
                            "-of", "csv=p=0", path], capture_output=True, timeout=30)
        return bool((p.stdout or b"").strip())
    except Exception:
        return False


def pick_combined(info, max_height=1080):
    """视频+音频合一的格式（http 直链），分离音频轨不可用时兜底，保证有声音。"""
    best, score = None, None
    for f in info.get("formats") or []:
        u = f.get("url")
        if not u or f.get("acodec") in (None, "none") or f.get("vcodec") in (None, "none"):
            continue
        if not str(f.get("protocol") or "").startswith(("http", "m3u8")):
            continue
        h = f.get("height") or 0
        if max_height and h and h > max_height:
            continue
        sc = (h or 0, f.get("tbr") or 0)
        if score is None or sc > score:
            best, score = f, sc
    return best


def public(s):
    out = {k: s[k] for k in ("sid", "url", "title", "uploader", "duration", "platform",
                              "canonical_url", "vid", "stream_ext", "height", "subtitles", "autosubs")}
    out["audio"] = bool(s.get("audio_url") or s.get("cache_audio"))
    # 视频流本身是否自带音轨（muxed / 合一格式）：插件据此判断能不能静音视频
    out["video_has_audio"] = bool(s.get("video_has_audio"))
    out["muxed"] = bool(s.get("muxed"))
    out["cache"] = s.get("cache") or "none"
    out["cached"] = bool(s.get("cache_ready"))
    out["cache_size"] = s.get("cache_size", 0)
    out["cache_key"] = s.get("cache_key", "")
    out["page"] = s.get("page", 1)
    return out


def open_upstream(stream_url, referer, range_header=None):
    req = urllib.request.Request(stream_url)
    req.add_header("User-Agent", UA)
    if referer:
        req.add_header("Referer", referer)
    if range_header:
        req.add_header("Range", range_header)
    return urllib.request.urlopen(req, timeout=30)


def grab_frame_bytes(stream_url, referer, sec, fmt="jpg"):
    """经代理抓帧更稳：先把该秒附近下成临时片段再出图，避免上游不支持 Range。"""
    import subprocess
    ff = vc.ffmpeg_path()
    tmpdir = os.path.join(os.path.dirname(os.path.abspath(__file__)), "_tmp")
    os.makedirs(tmpdir, exist_ok=True)
    out = os.path.join(tmpdir, uuid.uuid4().hex + "." + ("png" if fmt == "png" else "jpg"))
    headers = []
    if str(stream_url).startswith("http"):
        headers = ["-user_agent", UA]
        if referer:
            headers += ["-headers", "Referer: %s\r\n" % referer]
    q = [] if fmt == "png" else ["-q:v", "2"]
    cmd = [ff, "-y", "-hide_banner", "-loglevel", "error"] + headers + [
        "-ss", "%.3f" % float(sec), "-i", stream_url, "-frames:v", "1", "-pix_fmt", "rgb24"] + q + [out]
    flags = subprocess.CREATE_NO_WINDOW if os.name == "nt" else 0
    p = subprocess.run(cmd, capture_output=True, timeout=120, creationflags=flags)
    if p.returncode != 0 or not os.path.exists(out) or os.path.getsize(out) < 1024:
        try:
            os.remove(out)
        except OSError:
            pass
        raise RuntimeError("ffmpeg 抓帧失败：" + p.stderr.decode("utf-8", "replace")[-300:])
    with open(out, "rb") as f:
        data = f.read()
    try:
        os.remove(out)
    except OSError:
        pass
    return data


def fetch_subs(url, langs):
    import yt_dlp, glob, tempfile, re as _re
    tmp = tempfile.mkdtemp(prefix="vsub-")
    opts = ytdlp_opts(writesubtitles=True, writeautomaticsub=True, subtitlesformat="vtt/srt/best",
                      subtitleslangs=[x.strip() for x in langs.split(",") if x.strip()],
                      outtmpl=os.path.join(tmp, "sub.%(ext)s"))
    with yt_dlp.YoutubeDL(opts) as ydl:
        ydl.extract_info(url, download=True)
    files = sorted(glob.glob(os.path.join(tmp, "sub.*.vtt"))) + sorted(glob.glob(os.path.join(tmp, "sub.*.srt")))
    if not files:
        return {"ok": False, "error": "该视频没有可用字幕（B站需要登录 cookies，YouTube 需要代理）"}
    def parse_vtt(path):
        raw = open(path, "r", encoding="utf-8", errors="replace").read().replace("\r\n", "\n")
        segs = []
        for block in raw.split("\n\n"):
            lines = [l.strip() for l in block.split("\n") if l.strip()]
            if not lines:
                continue
            idx = 0
            if lines[0].isdigit():
                idx = 1
            if idx >= len(lines) or "-->" not in lines[idx]:
                continue
            a, b = lines[idx].split("-->")[:2]
            start = _ts(a.strip())
            end = _ts(b.strip().split()[0])
            text = " ".join(lines[idx+1:])
            text = _re.sub(r"<[^>]+>", "", text).strip()
            if text:
                segs.append({"start": start, "end": end, "text": text})
        return segs
    def _ts(x):
        x = x.replace(",", ".")
        parts = x.split(":")
        try:
            if len(parts) == 3:
                return int(parts[0])*3600 + int(parts[1])*60 + float(parts[2])
            return int(parts[0])*60 + float(parts[1])
        except ValueError:
            return 0.0
    return {"ok": True, "lang": os.path.basename(files[0]).split(".")[1], "segments": parse_vtt(files[0])}


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, fmt, *args):
        pass

    def _json(self, obj, code=200):
        body = json.dumps(obj, ensure_ascii=False).encode("utf-8")
        self.send_response(code)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def _bytes(self, data, ctype, code=200, extra=None):
        self.send_response(code)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(data)))
        for k, v in (extra or {}).items():
            self.send_header(k, v)
        self.end_headers()
        self.wfile.write(data)

    def serve_file(self, path, ctype):
        size = os.path.getsize(path)
        rng = self.headers.get("Range")
        start, end = 0, size - 1
        if rng and rng.startswith("bytes="):
            part = rng[6:].split(",")[0]
            a, _, b = part.partition("-")
            try:
                if a:
                    start = int(a)
                    end = int(b) if b else size - 1
                elif b:
                    start = max(0, size - int(b))
                    end = size - 1
            except ValueError:
                start, end = 0, size - 1
        end = min(end, size - 1)
        length = max(0, end - start + 1)
        code = 206 if (rng and length != size) else 200
        self.send_response(code)
        self.send_header("Content-Type", ctype)
        self.send_header("Accept-Ranges", "bytes")
        self.send_header("Content-Length", str(length))
        if code == 206:
            self.send_header("Content-Range", "bytes %d-%d/%d" % (start, end, size))
        self.end_headers()
        with open(path, "rb") as f:
            f.seek(start)
            remain = length
            while remain > 0:
                chunk = f.read(min(256 * 1024, remain))
                if not chunk:
                    break
                self.wfile.write(chunk)
                remain -= len(chunk)

    def do_GET(self):
        u = urllib.parse.urlparse(self.path)
        q = urllib.parse.parse_qs(u.query)
        path = u.path
        try:
            if CONFIG["token"] and path != "/health":
                got = q.get("token", [""])[0] or self.headers.get("X-VC-Token", "")
                if got != CONFIG["token"]:
                    return self._json({"ok": False, "error": "token 不正确"}, 401)
            if path in ("/player", "/player/"):
                fp = os.path.join(SERVER_DIR, "player.html")
                with open(fp, "rb") as f:
                    data = f.read()
                return self._bytes(data, "text/html; charset=utf-8")
            if path == "/health":
                return self._json({"ok": True, "api": 6, "version": 1, "sessions": len(SESSIONS)})
            if path == "/resolve":
                raw = q.get("url", [""])[0]
                if not raw or raw.strip().lower() in ("undefined", "null") or not raw.strip().startswith(("http://", "https://")):
                    # 空/字面量 "undefined" 的请求直接挡掉，别再让 yt-dlp 白跑一两秒
                    log("resolve bad url", repr(raw)[:120], "ua", (self.headers.get("User-Agent") or "")[:120])
                    return self._json({"ok": False, "error": "视频链接为空或无效：" + str(raw)[:80]}, 400)
                try:
                    sid, s = resolve(raw)
                except Exception as e:
                    log("resolve failed", repr(e)[:300])
                    return self._json({"ok": False, "error": "解析失败：" + str(e)[:300]}, 400)
                return self._json({"ok": True, "session": public(s), "stream": "/stream/" + sid})
            if path.startswith("/stream/"):
                return self.stream(path[len("/stream/"):])
            if path.startswith("/audio/"):
                return self.stream(path[len("/audio/"):], audio=True)
            if path.startswith("/frame/"):
                sid = path[len("/frame/"):]
                s = SESSIONS.get(sid)
                if not s:
                    return self._json({"ok": False, "error": "会话过期，请重新打开"}, 404)
                sec = float(q.get("t", ["0"])[0])
                fmt = "png" if q.get("format", [CONFIG["frame_format"]])[0] == "png" else "jpg"
                try:
                    src = s.get("cache_video") or s["stream_url"]
                    data = grab_frame_bytes(src, s["referer"] if src.startswith("http") else "", sec, fmt)
                except Exception as e:
                    log("frame failed sid=%s t=%s fmt=%s err=%s" % (sid, sec, fmt, repr(e)[:200]))
                    return self._json({"ok": False, "error": str(e)[:300]}, 500)
                return self._bytes(data, "image/png" if fmt == "png" else "image/jpeg")
            if path.startswith("/subs/"):
                sid = path[len("/subs/"):]
                s = SESSIONS.get(sid)
                if not s:
                    return self._json({"ok": False, "error": "会话过期"}, 404)
                key = s.get("cache_key")
                if key:
                    cached_subs = cm.serve_paths(key).get("subs")
                    if cached_subs and os.path.exists(cached_subs):
                        try:
                            with open(cached_subs, "r", encoding="utf-8") as f:
                                data = json.load(f)
                            return self._json({"ok": True, "lang": data.get("lang", ""),
                                               "segments": data.get("segments", []), "cached": True})
                        except (OSError, ValueError):
                            pass
                res = fetch_subs(s["url"], q.get("langs", ["ai-zh,zh-CN,zh-Hans,zh,en"])[0])
                try:
                    if key and res.get("ok"):
                        cm.save_subs(key, res.get("segments") or [], res.get("lang", ""))
                except Exception:
                    pass
                return self._json(res)
            if path == "/cache/list":
                out = cm.list_cache()
                return self._json({"ok": True, "used": out["used"], "max": out["max"], "items": out["items"]})
            if path == "/cache/clear":
                for key in list(cm.load_index().keys()):
                    cm.delete(key)
                return self._json({"ok": True})
            if path.startswith("/cache/delete/"):
                return self._json({"ok": cm.delete(urllib.parse.unquote(path[len("/cache/delete/"):]))})
            if path.startswith("/cache/status/"):
                key = urllib.parse.unquote(path[len("/cache/status/"):])
                return self._json({"ok": True, "key": key, **cm.status(key)})
            if path == "/cache/start":
                try:
                    sid, s2 = resolve(q.get("url", [""])[0])
                except Exception as e:
                    return self._json({"ok": False, "error": str(e)[:300]}, 400)
                key = s2.get("cache_key") or ""
                return self._json({"ok": True, "key": key, **cm.status(key)})
            return self._json({"ok": False, "error": "not found"}, 404)
        except urllib.error.HTTPError as e:
            return self._json({"ok": False, "error": "上游 %s %s" % (e.code, e.reason)}, 502)
        except Exception as e:
            log("ERR", path, repr(e)[:200])
            return self._json({"ok": False, "error": str(e)[:300]}, 500)

    def stream(self, sid, audio=False):
        s = SESSIONS.get(sid)
        if not s:
            return self._json({"ok": False, "error": "会话过期，请重新打开"}, 404)
        if s.get("cache_ready"):
            cached_path = s.get("cache_audio") if audio else s.get("cache_video")
            if cached_path and os.path.exists(cached_path):
                return self.serve_file(cached_path, "audio/mp4" if audio else "video/mp4")
            log("stream cache miss", "audio" if audio else "video", sid, "path", str(cached_path))
        src_url = s.get("audio_url") if audio else s["stream_url"]
        if not src_url:
            # 这条日志正是“播放器静音了视频却没有音频源”的诊断锚点
            log("stream no source", "audio" if audio else "video", sid,
                "cache", s.get("cache"), "muxed", bool(s.get("muxed")), "vhasaudio", bool(s.get("video_has_audio")))
            return self._json({"ok": False, "error": "没有音频轨" if audio else "没有视频源"}, 404)
        rng = self.headers.get("Range")
        try:
            up = open_upstream(src_url, s["referer"], rng)
        except urllib.error.HTTPError as e:
            if e.code == 403:
                # 直链过期，重新解析一次
                try:
                    resolve(s["url"])
                except Exception:
                    pass
                return self._json({"ok": False, "error": "视频直链过期，请重新打开该笔记"}, 502)
            raise
        code = up.getcode()
        self.send_response(code)
        ctype = up.headers.get("Content-Type") or ""
        if audio:
            ctype = "audio/mp4"
        elif not ctype or "video" not in ctype:
            ex = (s["stream_ext"] or "mp4").lower()
            ctype = {"mp4": "video/mp4", "webm": "video/webm", "mkv": "video/x-matroska"}.get(ex, "video/mp4")
        self.send_header("Content-Type", ctype)
        for h in ("Content-Length", "Content-Range", "Accept-Ranges", "ETag", "Last-Modified"):
            v = up.headers.get(h)
            if v:
                self.send_header(h, v)
        self.end_headers()
        try:
            while True:
                chunk = up.read(256 * 1024)
                if not chunk:
                    break
                self.wfile.write(chunk)
        except (BrokenPipeError, ConnectionResetError):
            pass
        finally:
            up.close()


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--port", type=int, default=8799)
    ap.add_argument("--host", default="127.0.0.1")
    ap.add_argument("--cookies", default="")
    ap.add_argument("--proxy", default="")
    ap.add_argument("--max-height", type=int, default=1080)
    ap.add_argument("--token", default="")
    ap.add_argument("--cache-dir", default="")
    ap.add_argument("--cache-max-gb", type=float, default=5)
    ap.add_argument("--cache-policy", default="always", choices=["always", "never"])
    ap.add_argument("--pid-file", default=os.path.join(os.path.dirname(os.path.abspath(__file__)), "media_server.pid"))
    args = ap.parse_args()
    CONFIG["cookies"] = args.cookies
    CONFIG["proxy"] = args.proxy
    CONFIG["max_height"] = args.max_height
    CONFIG["token"] = args.token
    default_cache = os.environ.get("VC_CACHE_DIR") or (
        r"E:\Obsidian\_video_cache" if os.name == "nt"
        else os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "_video_cache"))
    CONFIG["cache_dir"] = args.cache_dir or default_cache
    CONFIG["cache_max_gb"] = args.cache_max_gb
    CONFIG["cache_policy"] = args.cache_policy
    try:
        cm.init(CONFIG["cache_dir"], args.cache_max_gb, args.cache_policy, args.max_height)
    except OSError as e:
        log("cache init failed", e)
        CONFIG["cache_dir"] = ""
    try:
        with open(args.pid_file, "w", encoding="utf-8") as f:
            f.write(str(os.getpid()))
    except OSError:
        pass
    class MediaServer(ThreadingHTTPServer):
        allow_reuse_address = False
        daemon_threads = True

    try:
        srv = MediaServer((args.host, args.port), Handler)
    except OSError as e:
        log("bind failed: %s" % e)
        raise SystemExit(2)
    log("media server on http://%s:%d (cookies=%s proxy=%s token=%s)" % (args.host, args.port, args.cookies or "-", args.proxy or "-", "on" if args.token else "off"))
    if args.host in ("0.0.0.0", "::"):
        import socket as _socket
        try:
            for ip in _socket.gethostbyname_ex(_socket.gethostname())[2]:
                if not ip.startswith("127."):
                    log("LAN: http://%s:%d" % (ip, args.port))
        except OSError:
            pass
    try:
        srv.serve_forever()
    except KeyboardInterrupt:
        pass


if __name__ == "__main__":
    main()
