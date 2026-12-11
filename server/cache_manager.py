# -*- coding: utf-8 -*-
r"""视频缓存管理：下载视频轨/音频轨到库外缓存目录，支持断点续传、进度、LRU 清理。

缓存目录结构：
  <cache>/index.json
  <cache>/<平台>-<vid>/meta.json
  <cache>/<平台>-<vid>/video.mp4
  <cache>/<平台>-<vid>/audio.m4a
  <cache>/<平台>-<vid>/subs.json
"""
import os, re, json, time, threading, shutil, subprocess, urllib.request, urllib.error

UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36"
_LOCK = threading.RLock()
_STATE = {}          # key -> {status, progress, total, error, started}
_THREADS = {}        # key -> thread
CFG = {"dir": "", "max_bytes": 5 * 1024 ** 3, "policy": "always", "max_height": 1080}


def log(*a):
    print(time.strftime("%H:%M:%S"), "[cache]", *a, flush=True)


def init(cache_dir, max_gb=5, policy="always", max_height=1080):
    CFG["dir"] = cache_dir
    CFG["max_bytes"] = int(max_gb * 1024 ** 3)
    CFG["policy"] = policy or "always"
    CFG["max_height"] = max_height
    os.makedirs(cache_dir, exist_ok=True)
    os.makedirs(os.path.join(cache_dir, "_tmp"), exist_ok=True)
    migrate_legacy_keys()


PAGE_RE = re.compile(r"[?&]p=(\d+)")


def page_of(url):
    """B站分 P 号；没有 p= 参数时算第 1 P。"""
    m = PAGE_RE.search(url or "")
    if not m:
        return 1
    try:
        return max(1, int(m.group(1)))
    except (TypeError, ValueError):
        return 1


def key_of(platform, vid, page=0):
    """缓存键：分 P（page>1）单独一个键，避免不同分 P 互相覆盖。"""
    key = "%s-%s" % (platform or "other", vid or "unknown")
    try:
        p = int(page or 0)
    except (TypeError, ValueError):
        p = 0
    if p > 1:
        key += "-p%d" % p
    return key


def dir_of(key):
    return os.path.join(CFG["dir"], key)


def _read(path, default=None):
    try:
        with open(path, "r", encoding="utf-8") as f:
            return json.load(f)
    except (OSError, ValueError):
        return default


def _write(path, obj):
    tmp = path + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(obj, f, ensure_ascii=False, indent=1)
    os.replace(tmp, path)


def load_index():
    with _LOCK:
        return _read(os.path.join(CFG["dir"], "index.json"), {}) or {}


def save_index(idx):
    with _LOCK:
        os.makedirs(CFG["dir"], exist_ok=True)
        _write(os.path.join(CFG["dir"], "index.json"), idx)


def migrate_legacy_keys():
    """老缓存键不含分 P 号：按 meta.url 里的 p= 改名成 -pN，避免不同分 P 共用一个目录。"""
    idx = load_index()
    changed = False
    for key in list(idx.keys()):
        if re.search(r"-p\d+$", key):
            continue
        meta = get_meta(key)
        if not meta or not (meta.get("vid") or meta.get("platform")):
            continue
        page = page_of(meta.get("url") or idx[key].get("url") or "")
        new_key = key_of(meta.get("platform"), meta.get("vid"), page)
        if page <= 1 or new_key == key:
            continue
        old_dir, new_dir = dir_of(key), dir_of(new_key)
        if os.path.exists(new_dir) or not os.path.isdir(old_dir):
            continue
        try:
            os.rename(old_dir, new_dir)
        except OSError as e:
            log("migrate rename failed", key, e)
            continue
        meta["key"] = new_key
        try:
            _write(os.path.join(new_dir, "meta.json"), meta)
        except OSError as e:
            log("migrate meta failed", new_key, e)
        idx[new_key] = idx.pop(key)
        idx[new_key]["url"] = meta.get("url") or idx[new_key].get("url") or ""
        changed = True
        log("migrated cache key", key, "->", new_key)
    if changed:
        save_index(idx)


def get_meta(key):
    return _read(os.path.join(dir_of(key), "meta.json"))


def is_ready(key):
    m = get_meta(key)
    if not m or m.get("status") != "ready":
        return False
    return os.path.exists(os.path.join(dir_of(key), "video.mp4"))


def lookup(platform, vid, page=0):
    """命中可用缓存时返回 key，否则 None。"""
    key = key_of(platform, vid, page)
    return key if is_ready(key) else None


def touch(key):
    m = get_meta(key)
    if not m:
        return
    m["last_played"] = int(time.time())
    _write(os.path.join(dir_of(key), "meta.json"), m)
    idx = load_index()
    if key in idx:
        idx[key]["last_played"] = m["last_played"]
        save_index(idx)


def serve_paths(key):
    d = dir_of(key)
    video = os.path.join(d, "video.mp4")
    audio = os.path.join(d, "audio.m4a")
    subs = os.path.join(d, "subs.json")
    muxed = os.path.join(d, "muxed.mp4")
    return {
        "muxed": muxed if os.path.exists(muxed) else None,
        "video": video if os.path.exists(video) else None,
        "audio": audio if os.path.exists(audio) else None,
        "subs": subs if os.path.exists(subs) else None,
    }


def save_subs(key, segments, lang=""):
    try:
        d = dir_of(key)
        os.makedirs(d, exist_ok=True)
        _write(os.path.join(d, "subs.json"), {"lang": lang, "segments": segments})
    except OSError as e:
        log("save subs failed", e)


def status(key):
    with _LOCK:
        st = _STATE.get(key)
    if st:
        return st
    m = get_meta(key)
    if is_ready(key):
        return {"status": "ready", "size": m.get("size", 0), "progress": 1.0}
    return {"status": "none", "size": 0, "progress": 0.0}


def _mux(vpath, apath, out):
    """把视频轨+音频轨合并为单文件，播放端就不需要双轨同步了。"""
    try:
        import video_common as vc
        ff = vc.ffmpeg_path()
        flags = subprocess.CREATE_NO_WINDOW if os.name == "nt" else 0
        r = subprocess.run([ff, "-y", "-hide_banner", "-loglevel", "error",
                            "-i", vpath, "-i", apath, "-c", "copy", "-movflags", "+faststart", out],
                           capture_output=True, timeout=300, creationflags=flags)
        if r.returncode == 0 and os.path.exists(out) and os.path.getsize(out) > 1024:
            return True
        log("mux failed", r.stderr.decode("utf-8", "replace")[-200:])
    except Exception as e:
        log("mux error", repr(e)[:200])
    return False


def _download(url, dest, referer, on_progress=None):
    """带 Range 断点续传的下载；返回最终大小。"""
    part = dest + ".part"
    have = os.path.getsize(part) if os.path.exists(part) else 0
    headers = {"User-Agent": UA}
    if referer:
        headers["Referer"] = referer
    if have:
        headers["Range"] = "bytes=%d-" % have
    req = urllib.request.Request(url, headers=headers)
    with urllib.request.urlopen(req, timeout=40) as resp:
        code = resp.getcode()
        if have and code != 206:
            have = 0
            part = dest + ".part"
            open(part, "wb").close()
            req2 = urllib.request.Request(url, headers={"User-Agent": UA, **({"Referer": referer} if referer else {})})
            resp = urllib.request.urlopen(req2, timeout=40)
        total = have + int(resp.headers.get("Content-Length") or 0)
        mode = "ab" if have else "wb"
        done = have
        with open(part, mode) as f:
            while True:
                chunk = resp.read(256 * 1024)
                if not chunk:
                    break
                f.write(chunk)
                done += len(chunk)
                if on_progress:
                    on_progress(done, total)
    os.replace(part, dest)
    return os.path.getsize(dest)


def start(session, video_url, audio_url, quality=""):
    """后台下载视频轨+音频轨；重复调用返回已有状态。"""
    key = key_of(session.get("platform"), session.get("vid"), session.get("page"))
    with _LOCK:
        if _STATE.get(key, {}).get("status") == "downloading":
            return {"status": "downloading", "key": key, "progress": _STATE[key].get("progress", 0)}
        if is_ready(key):
            return {"status": "ready", "key": key}
        d = dir_of(key)
        os.makedirs(d, exist_ok=True)
        meta = get_meta(key) or {}
        meta.update({
            "key": key, "platform": session.get("platform"), "vid": session.get("vid"),
            "url": session.get("url"), "canonical_url": session.get("canonical_url"),
            "title": session.get("title"), "uploader": session.get("uploader"),
            "duration": session.get("duration"), "quality": quality or session.get("height"),
            "status": "downloading", "cached_at": int(time.time()), "size": 0,
        })
        _write(os.path.join(d, "meta.json"), meta)
        _STATE[key] = {"status": "downloading", "progress": 0.0, "total": 0, "error": "", "started": int(time.time())}
        t = threading.Thread(target=_worker, args=(key, session, video_url, audio_url), daemon=True)
        _THREADS[key] = t
        t.start()
    return {"status": "downloading", "key": key, "progress": 0.0}


def _worker(key, session, video_url, audio_url):
    d = dir_of(key)
    referer = session.get("referer") or ""
    try:
        def prog(done, total):
            with _LOCK:
                _STATE.setdefault(key, {})
                _STATE[key].update({"progress": min(1.0, done / total) if total else 0.0, "total": total})
        vpath = os.path.join(d, "video.mp4")
        vsize = _download(video_url, vpath, referer, prog)
        asize = 0
        if audio_url:
            apath = os.path.join(d, "audio.m4a")
            asize = _download(audio_url, apath, referer)
        meta = get_meta(key) or {}
        muxed = False
        if asize:
            muxed = _mux(vpath, os.path.join(d, "audio.m4a"), os.path.join(d, "muxed.mp4"))
        meta.update({"status": "ready", "video_size": vsize, "audio_size": asize, "muxed": muxed,
                     "size": vsize + asize, "cached_at": meta.get("cached_at") or int(time.time())})
        _write(os.path.join(d, "meta.json"), meta)
        idx = load_index()
        idx[key] = {k: meta.get(k) for k in ("title", "uploader", "duration", "quality", "size", "cached_at", "url", "platform", "vid")}
        idx[key]["last_played"] = int(time.time())
        save_index(idx)
        with _LOCK:
            _STATE[key] = {"status": "ready", "progress": 1.0, "total": meta["size"]}
        log("cached", key, meta["size"])
        lru_enforce(protect=set(getattr(session, "_playing", []) or []))
    except Exception as e:
        log("download failed", key, repr(e)[:200])
        meta = get_meta(key) or {}
        meta.update({"status": "failed", "error": str(e)[:300]})
        try:
            _write(os.path.join(d, "meta.json"), meta)
        except OSError:
            pass
        with _LOCK:
            _STATE[key] = {"status": "failed", "progress": 0.0, "error": str(e)[:300]}


def delete(key):
    d = dir_of(key)
    path = os.path.abspath(d)
    if not path.startswith(os.path.abspath(CFG["dir"]) + os.sep):
        return False
    if os.path.isdir(path):
        shutil.rmtree(path, ignore_errors=True)
    idx = load_index()
    idx.pop(key, None)
    save_index(idx)
    with _LOCK:
        _STATE.pop(key, None)
    return True


def total_used():
    total = 0
    idx = load_index()
    for key in list(idx.keys()):
        total += int(idx[key].get("size") or 0)
    return total


def lru_enforce(protect=None):
    protect = protect or set()
    idx = load_index()
    maxb = CFG["max_bytes"]
    used = sum(int(v.get("size") or 0) for v in idx.values())
    if used <= maxb:
        return
    items = sorted(idx.items(), key=lambda kv: int(kv[1].get("last_played") or kv[1].get("cached_at") or 0))
    for key, info in items:
        if used <= maxb:
            break
        if key in protect or _STATE.get(key, {}).get("status") == "downloading":
            continue
        size = int(info.get("size") or 0)
        if delete(key):
            used -= size
            log("lru evicted", key, size)


def list_cache():
    idx = load_index()
    out = []
    for key, info in idx.items():
        d = {"key": key, "status": status(key).get("status"), "size": info.get("size", 0)}
        d.update({k: info.get(k) for k in ("title", "platform", "vid", "duration", "cached_at", "last_played")})
        out.append(d)
    return {"used": total_used(), "max": CFG["max_bytes"], "items": out}
