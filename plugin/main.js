const { Plugin, ItemView, Notice, PluginSettingTab, Setting, requestUrl, Modal, Platform } = require('obsidian');
let spawn = null, fs = null, path = null;
try { if (Platform.isDesktopApp) { spawn = require('child_process').spawn; fs = require('fs'); path = require('path'); } } catch (e) {}
let API_BASE = 'http://127.0.0.1:8799';
let API_TOKEN = '';

const VIEW_TYPE = 'video-capture-view';
const SHOT_DIR = '99 附件/视频截图';
const LOG_FILE = 'E:\\Obsidian\\media-learn\\video-capture.log';
const DEFAULTS = {
  serverPort: 8799,
  serverScript: 'E:\\Obsidian\\media-learn\\server\\media_server.py',
  pythonPath: 'C:\\Users\\11797\\AppData\\Local\\Programs\\Python\\Python313\\python.exe',
  cookieFile: 'E:\\Obsidian\\media-learn\\cookies.txt',
  imageWidth: 600,
  shotFormat: 'jpg',
  baseUrl: 'http://127.0.0.1:8799',
  token: ''
};

function tsText(t) {
  t = Math.max(0, Math.floor(t || 0));
  const h = Math.floor(t / 3600), m = Math.floor((t % 3600) / 60), s = t % 60;
  const mm = (m < 10 ? '0' : '') + m, ss = (s < 10 ? '0' : '') + s;
  return h ? (h + ':' + mm + ':' + ss) : (mm + ':' + ss);
}
function linkFor(url, t) {
  if (!url) return '';
  if (url.indexOf('bilibili.com') >= 0) {
    const m = /[?&]p=(\d+)/.exec(url);
    const base = url.split('?')[0].replace(/\/$/, '');
    return m ? base + '/?p=' + m[1] + '&t=' + Math.floor(t) : base + '/?t=' + Math.floor(t);
  }
  if (url.indexOf('youtu') >= 0) return url + (url.indexOf('?') >= 0 ? '&' : '?') + 't=' + Math.floor(t) + 's';
  return url + '#t=' + Math.floor(t);
}
function apiHeaders() { return API_TOKEN ? { 'X-VC-Token': API_TOKEN } : {}; }
function safeName(s) { return String(s).replace(/[\\/:*?"<>|#^\[\]]/g, '_').trim().slice(0, 100); }
function logLine(msg) { try { fs.appendFileSync(LOG_FILE, new Date().toISOString() + ' ' + msg + '\n'); } catch (e) {} }

class VideoPlayerView extends ItemView {
  constructor(leaf, plugin) { super(leaf); this.plugin = plugin; this.notePath = ''; this.videoUrl = ''; this.sid = ''; this.segs = []; this.video = null; }
  getViewType() { return VIEW_TYPE; }
  getDisplayText() { return '视频播放器'; }
  getIcon() { return 'play-circle'; }
  async onOpen() { this.contentEl.addClass('video-capture-container'); }
  async onClose() {
    if (this._cachePoll) clearInterval(this._cachePoll);
    this._cachePoll = null;
    if (this._watch) { clearInterval(this._watch); this._watch = null; }
    // 关掉视图要真的停掉媒体：只清 DOM 的话 video/audio 会继续在后台播放、继续下载
    for (const el of [this.audio, this.video]) {
      if (!el) continue;
      try { el.pause(); } catch (e) {}
      try { el.removeAttribute('src'); el.load(); } catch (e) {}
    }
    this.audio = null; this.video = null; this.ended = true; this.wantPlay = false;
    this.contentEl.empty();
  }

  async load(url, notePath) {
    logLine('load url=' + String(url).slice(0, 200) + ' note=' + (notePath || ''));
    if (!url || url === 'undefined' || url === 'null' || !/^https?:/i.test(String(url))) {
      // 空链接直接拦掉：否则会拿字符串 "undefined" 去请求 /resolve，服务端报
      // 「'undefined' is not a valid URL」，白等一两秒
      if (this.contentEl) { this.contentEl.empty(); this.contentEl.createDiv({ cls: 'vc-status', text: '这条笔记没有可用的视频链接（frontmatter 里的 url 为空）' }); }
      return;
    }
    this.videoUrl = url; this.notePath = notePath || '';
    // 换视频/重开播放器时先显式停掉上一轮的媒体元素：从 DOM 移除不会暂停播放，
    // 残留的 video/audio 会继续出声、继续被看门狗驱动，表现为“反复播一小段/自动暂停”。
    if (this._watch) { clearInterval(this._watch); this._watch = null; }
    for (const el of [this.audio, this.video]) {
      if (!el) continue;
      try { el.pause(); } catch (e) {}
      try { el.removeAttribute('src'); el.load(); } catch (e) {}
    }
    this.audio = null; this.video = null; this.ended = false;
    const c = this.contentEl; c.empty(); c.addClass('video-capture-container');
    const bar = c.createDiv({ cls: 'vc-bar' });
    const bShot = bar.createEl('button', { text: '📌 时间戳+截图', cls: 'mod-cta' });
    const bSubs = bar.createEl('button', { text: '📝 时间戳+字幕' });
    const bOnly = bar.createEl('button', { text: '⏱ 仅时间戳' });
    const bDraw = bar.createEl('button', { text: '🔤 字幕' });
    const bCache = bar.createEl('button', { text: '💾 缓存' });
    const bMute = bar.createEl('button', { text: '🔊' });
    const clock = bar.createEl('span', { cls: 'vc-clock', text: '--:--' });
    const stage = c.createDiv({ cls: 'vc-stage' });
    const status = stage.createDiv({ cls: 'vc-status', text: '正在解析视频…' });
    this.video = null;
    const port = this.plugin.settings.serverPort;
    const ok = Platform.isMobile ? !!(await this.plugin.health(0)) : await this.plugin.ensureServer();
    if (!ok) {
      status.setText(Platform.isMobile
        ? '连不上电脑端的视频服务：请确认电脑已运行 media_server.py --host 0.0.0.0 --token xxx，手机与电脑在同一 Wi-Fi，且插件设置里的服务地址/token 正确。'
        : '本机视频服务没起来，请检查设置里的服务脚本与 Python 路径。');
      return;
    }
    let j;
    try { j = await requestUrl({ url: API_BASE + '/resolve?url=' + encodeURIComponent(url), headers: apiHeaders(), method: 'GET' }).json; }
    catch (e) { status.setText('解析失败：' + (e && e.message || e)); return; }
    if (!j || !j.ok) { status.setText('解析失败：' + ((j && j.error) || '未知错误')); return; }
    const s = j.session; this.sid = s.sid; this.segs = [];
    logLine('resolved sid=' + s.sid + ' audio=' + !!s.audio + ' vhasaudio=' + !!s.video_has_audio
      + ' muxed=' + !!s.muxed + ' cache=' + s.cache + ' cached=' + !!s.cached + ' dur=' + s.duration + ' page=' + (s.page || 1));
    this.cacheState = { status: s.cached ? 'ready' : (s.cache || 'none'), size: s.cache_size || 0, key: s.cache_key || '', progress: 0 };
    const fmtSize = (n) => !n ? '' : (n >= 1073741824 ? (n / 1073741824).toFixed(2) + ' GB' : (n >= 1048576 ? Math.round(n / 1048576) + ' MB' : Math.round(n / 1024) + ' KB'));
    const updCache = () => {
      const st = this.cacheState || {};
      if (st.status === 'ready') bCache.setText('💾 已缓存 ' + fmtSize(st.size));
      else if (st.status === 'downloading') bCache.setText('💾 缓存中 ' + Math.round((st.progress || 0) * 100) + '%');
      else if (st.status === 'failed') bCache.setText('💾 缓存失败');
      else bCache.setText('💾 缓存');
    };
    updCache();
    const pollCache = async () => {
      if (!this.cacheState || !this.cacheState.key) return;
      try {
        const r = await requestUrl({ url: API_BASE + '/cache/status/' + encodeURIComponent(this.cacheState.key), headers: apiHeaders(), method: 'GET' }).json;
        if (r && r.ok) { this.cacheState.status = r.status; this.cacheState.progress = r.progress || 0; if (r.total) this.cacheState.size = 0; updCache(); }
      } catch (e) {}
    };
    const startPoll = () => {
      if (this._cachePoll) clearInterval(this._cachePoll);
      this._cachePoll = setInterval(async () => {
        await pollCache();
        if (this.cacheState.status !== 'downloading') {
          clearInterval(this._cachePoll); this._cachePoll = null;
          if (this.cacheState.status === 'ready') {
            try { const r = await requestUrl({ url: API_BASE + '/cache/list', headers: apiHeaders(), method: 'GET' }).json; const it = (r.items || []).find((x) => x.key === this.cacheState.key); if (it) this.cacheState.size = it.size; updCache(); } catch (e) {}
            new Notice('视频已缓存完成');
          }
        }
      }, 2000);
    };
    if (this.cacheState.status === 'downloading') startPoll();
    bCache.onclick = async () => {
      if (!this.cacheState.key) { new Notice('没有缓存标识'); return; }
      try {
        await requestUrl({ url: API_BASE + '/cache/start?url=' + encodeURIComponent(this.videoUrl), headers: apiHeaders(), method: 'GET' });
        this.cacheState.status = 'downloading'; this.cacheState.progress = 0; updCache(); startPoll();
      } catch (e) { new Notice('启动缓存失败：' + (e && e.message || e)); }
    };
    this.register(() => { if (this._cachePoll) clearInterval(this._cachePoll); });
    status.remove();
    const v = stage.createEl('video', { cls: 'vc-video' });
    v.controls = true; v.autoplay = true; v.preload = 'auto';
    v.src = API_BASE + '/stream/' + s.sid + (API_TOKEN ? ('?token=' + encodeURIComponent(API_TOKEN)) : '');
    const dbg = (tag) => {
      try {
        logLine('media ' + tag + ' t=' + v.currentTime.toFixed(2) + ' dur=' + (isFinite(v.duration) ? v.duration.toFixed(2) : '?')
          + ' rs=' + v.readyState + ' buf=' + (v.buffered.length ? v.buffered.end(v.buffered.length - 1).toFixed(2) : '-'));
      } catch (e) {}
    };
    v.onerror = () => { dbg('video-error ' + (v.error && v.error.code)); status.setText('视频加载失败（直链可能过期，重开播放器）'); };
    v.addEventListener('loadedmetadata', () => dbg('loadedmetadata'));
    // 4 秒后回报真实的音频解码字节数，用来判断“有声音”这件事到底断在哪一层
    setTimeout(() => {
      if (this.video !== v) return;
      let bytes = -1;
      try { bytes = v.webkitAudioDecodedByteCount; } catch (e) {}
      logLine('audio-probe sid=' + s.sid + ' muted=' + v.muted + ' decodedBytes=' + bytes
        + ' rs=' + v.readyState + ' t=' + v.currentTime.toFixed(2) + ' vhasaudio=' + !!s.video_has_audio);
    }, 4000);
    v.ontimeupdate = () => {
      clock.setText(tsText(v.currentTime) + ' / ' + tsText(s.duration));
      // 只在音频确实在播放且有足够缓冲时纠偏，避免把正在缓冲的音频反复 seek 成“复读一小段”
      if (this.audio && !this.audio.paused && this.audio.readyState >= 3 && Math.abs(this.audio.currentTime - v.currentTime) > 0.75) {
        this.audio.currentTime = v.currentTime;
      }
      this.syncSubs();
    };
    bMute.onclick = () => {
      v.muted = !v.muted;
      bMute.setText(v.muted ? '🔇' : '🔊');
      logLine('manual mute toggle muted=' + v.muted + ' sid=' + s.sid);
    };
    this.wantPlay = false;
    // 只有真正建出可选音频源时才静音视频；否则一律保持有声
    const giveUpAudio = (why) => {
      this.audio = null;
      try { au0.pause(); } catch (e) {}
      v.muted = false;
      logLine('audio fallback (' + why + ') -> unmute video sid=' + s.sid);
    };
    let au0 = null;
    v.muted = false;
    if (s.audio) {
      const au = stage.createEl('audio', { cls: 'vc-audio' });
      au0 = au;
      au.src = API_BASE + '/audio/' + s.sid + (API_TOKEN ? ('?token=' + encodeURIComponent(API_TOKEN)) : '');
      au.preload = 'auto';
      au.volume = 1;
      v.muted = true;
      this.audio = au;
      logLine('audio element sid=' + s.sid + ' vhasaudio=' + !!s.video_has_audio + ' muxed=' + !!s.muxed);
      au.addEventListener('error', () => {
        const code = au.error && au.error.code;
        logLine('audio error code=' + code + ' vhasaudio=' + !!s.video_has_audio);
        if (s.video_has_audio) { giveUpAudio('error ' + code); new Notice('音频轨加载失败，已切回视频自带音轨'); }
        else { this.audio = null; new Notice('音频轨加载失败，这条视频可能没有声音'); }
      });
      v.onseeked = () => { au.currentTime = v.currentTime; };
      // 兜底：6 秒还拿不到音频数据就不硬等，视频流自带音轨时直接取消静音
      setTimeout(() => {
        if (this.video !== v || this.audio !== au) return;
        if (v.muted && au.readyState < 2) {
          logLine('audio stall rs=' + au.readyState + ' vhasaudio=' + !!s.video_has_audio);
          if (s.video_has_audio) { giveUpAudio('stalled'); new Notice('音频轨没响应，已切回视频自带音轨'); }
        }
      }, 6000);
    } else if (!s.video_has_audio) {
      logLine('WARN no audio track at all sid=' + s.sid + ' muxed=' + !!s.muxed + ' cached=' + !!s.cached);
      new Notice('⚠️ 这条视频没有可用的音频轨');
    }
    const resume = () => {
      const v0 = this.video;
      if (!v0 || !this.wantPlay || this.ended || v0.ended) return;
      if (v0.paused) { const r = v0.play(); if (r && r.catch) r.catch(() => {}); }
      const au = this.audio;
      if (!au) return;
      if (v0.paused || v0.readyState < 2) {
        if (!au.paused) au.pause();
        return;
      }
      if (au.paused) {
        au.currentTime = v0.currentTime;
        const q = au.play(); if (q && q.catch) q.catch(() => {});
      } else if (Math.abs(au.currentTime - v0.currentTime) > 0.5) {
        au.currentTime = v0.currentTime;
      }
    };
    v.addEventListener('waiting', () => { dbg('waiting'); if (this.audio && !this.audio.paused) this.audio.pause(); });
    v.addEventListener('stalled', () => { dbg('stalled'); if (this.audio && !this.audio.paused) this.audio.pause(); });
    v.addEventListener('seeking', () => { if (this.audio && !this.audio.paused) this.audio.pause(); });
    v.addEventListener('playing', () => { dbg('playing'); resume(); });
    v.addEventListener('canplay', () => { if (this.wantPlay) resume(); });
    v.addEventListener('seeked', () => { if (this.audio) this.audio.currentTime = v.currentTime; if (this.wantPlay) resume(); });
    v.addEventListener('ended', () => {
      this.ended = true; this.wantPlay = false;
      if (this.audio) this.audio.pause();
      dbg('ended');
    });
    v.onplay = () => {
      this.ended = false;
      this.wantPlay = true;
      if (this.audio) { this.audio.currentTime = v.currentTime; const r = this.audio.play(); if (r && r.catch) r.catch(() => {}); }
    };
    v.onpause = () => {
      // 播完时的 pause 不是用户操作：不能再被“失焦自动恢复”拉回开头重播
      if (this.ended || v.ended || (isFinite(v.duration) && v.duration > 0 && v.duration - v.currentTime < 0.35)) {
        this.ended = true; this.wantPlay = false;
        if (this.audio) this.audio.pause();
        return;
      }
      if (this.wantPlay && (document.visibilityState === 'hidden' || !document.hasFocus())) { setTimeout(resume, 150); return; }
      this.wantPlay = false;
      if (this.audio) this.audio.pause();
    };
    this.registerDomEvent(document, 'visibilitychange', () => { if (document.visibilityState === 'hidden') setTimeout(resume, 200); else resume(); });
    this.registerDomEvent(window, 'blur', () => setTimeout(resume, 200));
    if (this._watch) clearInterval(this._watch);
    this._watch = setInterval(resume, 1000);
    this.register(() => { if (this._watch) clearInterval(this._watch); });
    this.video = v;
    const drawer = c.createDiv({ cls: 'vc-drawer' });
    const lines = drawer.createDiv({ cls: 'vc-lines' });
    this.drawer = drawer; this.lines = lines;
    const toggleDrawer = async () => {
      drawer.classList.toggle('closed');
      if (!drawer.classList.contains('closed') && this.segs.length === 0) await this.loadSubs();
    };
    this.loadSubs();
    bDraw.onclick = toggleDrawer;
    bShot.onclick = () => this.plugin.record('ts_shot');
    bSubs.onclick = () => this.plugin.record('ts_subs');
    bOnly.onclick = () => this.plugin.record('ts_only');
    logLine('player ready sid=' + s.sid + ' url=' + url + ' note=' + this.notePath);
  }

  async loadSubs() {
    const port = this.plugin.settings.serverPort;
    try {
      const j = await requestUrl({ url: API_BASE + '/subs/' + this.sid + '?langs=ai-zh,zh-CN,zh-Hans,zh,en', headers: apiHeaders(), method: 'GET' }).json;
      this.segs = (j && j.ok && j.segments) ? j.segments : [];
    } catch (e) { this.segs = []; logLine('loadSubs failed ' + e); }
    logLine('loadSubs segments=' + this.segs.length);
    this.lines.empty();
    if (!this.segs.length) { this.lines.createDiv({ cls: 'vc-status', text: '没有字幕（B站需要 cookies，YouTube 需要代理）' }); return; }
    this.rows = [];
    for (const sg of this.segs) {
      const row = this.lines.createDiv({ cls: 'vc-line' });
      const t = row.createEl('span', { cls: 'vc-t', text: tsText(sg.start) });
      t.onclick = () => { if (this.video) { this.video.currentTime = sg.start; this.video.play(); } };
      row.createEl('span', { cls: 'vc-x', text: sg.text });
      this.rows.push({ row: row, sg: sg });
      const clip = row.createEl('button', { cls: 'vc-clip', text: '摘录' });
      clip.onclick = () => this.plugin.insertClip(this, sg);
    }
  }

  syncSubs() {
    if (!this.rows || !this.rows.length || !this.video) return;
    const t = this.video.currentTime;
    let idx = -1;
    for (let i = 0; i < this.rows.length; i++) {
      const sg = this.rows[i].sg;
      if (t >= sg.start && t <= (sg.end || sg.start + 3)) { idx = i; break; }
      if (sg.start <= t) idx = i; else break;
    }
    if (idx === this.activeIdx) return;
    this.activeIdx = idx;
    for (let i = 0; i < this.rows.length; i++) this.rows[i].row.classList.toggle('vc-active', i === idx);
    if (idx >= 0 && this.drawer && !this.drawer.classList.contains('closed')) {
      const el = this.rows[idx].row;
      const box = this.lines;
      const top = el.offsetTop - box.clientHeight / 2 + el.clientHeight / 2;
      const target = Math.max(0, Math.min(top, box.scrollHeight - box.clientHeight));
      box.scrollTo({ top: target, behavior: 'smooth' });
    }
  }

  near(win) {
    const t = this.video ? this.video.currentTime : 0;
    return this.segs.filter((s) => s.end >= t - win && s.start <= t + win);
  }
}

module.exports = class VideoCapturePlugin extends Plugin {
  async onload() {
    this.settings = Object.assign({}, DEFAULTS, await this.loadData());
    API_BASE = (this.settings.baseUrl || ('http://127.0.0.1:' + this.settings.serverPort)).replace(/\/$/, '');
    API_TOKEN = this.settings.token || '';
    logLine('plugin loaded; base=' + API_BASE + ' mobile=' + Platform.isMobile);
    this.registerView(VIEW_TYPE, (leaf) => new VideoPlayerView(leaf, this));
    this.addRibbonIcon('play-circle', '打开视频播放器', () => this.openForActiveNote());
    this.addCommand({ id: 'open-player', name: '打开视频播放器（读当前笔记的 url）', callback: () => this.openForActiveNote() });
    this.addCommand({ id: 'record-shot', name: '记时间戳 + 截图', hotkeys: [{ modifiers: ['Ctrl', 'Alt'], key: 'T' }], callback: () => this.record('ts_shot') });
    this.addCommand({ id: 'record-subs', name: '记时间戳 + 附近字幕', hotkeys: [{ modifiers: ['Ctrl', 'Alt', 'Shift'], key: 'T' }], callback: () => this.record('ts_subs') });
    this.addCommand({ id: 'record-ts', name: '只记时间戳', hotkeys: [{ modifiers: ['Ctrl', 'Alt'], key: 'S' }], callback: () => this.record('ts_only') });
    this.addSettingTab(new VideoCaptureSettings(this));
    this.ensureServer().then((ok) => logLine('ensureServer at load: ' + ok));
  }

  applyBase() {
    API_BASE = (this.settings.baseUrl || ('http://127.0.0.1:' + this.settings.serverPort)).replace(/\/$/, '');
    API_TOKEN = this.settings.token || '';
    logLine('base changed to ' + API_BASE);
  }

  view() {
    for (const l of this.app.workspace.getLeavesOfType(VIEW_TYPE)) if (l.view instanceof VideoPlayerView) return l.view;
    return null;
  }

  async openForActiveNote() {
    const f = this.app.workspace.getActiveFile();
    let url = '';
    if (f) { const cache = this.app.metadataCache.getFileCache(f); url = (cache && cache.frontmatter && cache.frontmatter.url) || ''; }
    url = String(url || '').trim().replace(/^["']+|["']+$/g, '');
    if (!url || url === 'undefined' || url === 'null') { new UrlPrompt(this, f ? f.path : '').open(); return; }
    let leaf = this.app.workspace.getLeavesOfType(VIEW_TYPE)[0];
    if (!leaf) leaf = this.app.workspace.getLeaf('tab');
    await leaf.setViewState({ type: VIEW_TYPE, active: true });
    if (leaf.view && leaf.view.load) await leaf.view.load(url, f ? f.path : '');
    this.app.workspace.revealLeaf(leaf);
  }

  async ensureServer() {
    if (Platform.isMobile) return false;
    const port = this.settings.serverPort;
    const h = await this.health(port);
    if (h && h.api >= 6) return true;
    if (h) { logLine('old server api=' + h.api + ', restarting'); await this.killOld(); }
    const script = this.settings.serverScript;
    if (!script || !fs.existsSync(script)) { logLine('server script missing'); return false; }
    const dir = path.dirname(this.settings.pythonPath);
    const pyw = fs.existsSync(path.join(dir, 'pythonw.exe')) ? path.join(dir, 'pythonw.exe') : this.settings.pythonPath;
    try {
      const args = ['-X', 'utf8', script, '--port', String(port)];
      if (this.settings.cookieFile && fs.existsSync(this.settings.cookieFile)) args.push('--cookies', this.settings.cookieFile);
      const srvLog = path.join(path.dirname(script), 'media_server.log');
      const fd = fs.openSync(srvLog, 'a');
      spawn(pyw, args, { detached: true, stdio: ['ignore', fd, fd], windowsHide: true, cwd: path.dirname(script) }).unref();
      logLine('spawned server: ' + pyw + ' ' + args.join(' '));
    } catch (e) { logLine('spawn error ' + e); return false; }
    for (let i = 0; i < 16; i++) {
      await new Promise((r) => setTimeout(r, 500));
      const hh = await this.health(port);
      if (hh && hh.api >= 6) return true;
    }
    return false;
  }

  async killOld() {
    try {
      const pidFile = path.join(path.dirname(this.settings.serverScript), 'media_server.pid');
      if (fs.existsSync(pidFile)) {
        const pid = fs.readFileSync(pidFile, 'utf8').trim();
        if (pid) { spawn('taskkill', ['/PID', pid, '/F'], { stdio: 'ignore', windowsHide: true }); logLine('taskkill pid ' + pid); }
      }
      const port = this.settings.serverPort;
      const ps = "Get-NetTCPConnection -LocalPort " + port + " -State Listen -ErrorAction SilentlyContinue | ForEach-Object { Stop-Process -Id $_.OwningProcess -Force -ErrorAction SilentlyContinue }";
      spawn('powershell.exe', ['-NoProfile', '-Command', ps], { stdio: 'ignore', windowsHide: true });
      await new Promise((r) => setTimeout(r, 2200));
      logLine('port ' + port + ' cleared');
    } catch (e) { logLine('killOld error ' + e); }
  }

  async health(port) {
    try { const r = await requestUrl({ url: API_BASE + '/health', headers: apiHeaders(), method: 'GET' }); return r.json; } catch (e) { return null; }
  }

  async ping(port) {
    try { const r = await requestUrl({ url: API_BASE + '/health', headers: apiHeaders(), method: 'GET' }); return r.status === 200; } catch (e) { return false; }
  }

  async record(action) {
    const v = this.view();
    if (!v || !v.video || !v.sid) { new Notice('先打开视频播放器'); return; }
    const t = v.video.currentTime || 0, tt = tsText(t), url = v.videoUrl;
    const lines = ['- [' + tt + '](' + linkFor(url, t) + ')'];
    try {
      if (action === 'ts_shot') { const embed = await this.saveShot(v.notePath, tt, v.sid, t); if (embed) lines.push('  ' + embed); }
      if (action === 'ts_subs') {
        if (!v.segs.length) await v.loadSubs();
        for (const s of v.near(5)) lines.push('  > [' + tsText(s.start) + '] ' + s.text);
      }
      await this.insertLines(v.notePath, lines);
      new Notice('已记录 ' + tt);
    } catch (e) { logLine('record error ' + e); new Notice('写入失败：' + (e && e.message || e)); }
  }

  async insertClip(v, sg) {
    try {
      await this.insertLines(v.notePath, ['- [' + tsText(sg.start) + '](' + linkFor(v.videoUrl, sg.start) + ')', '  > ' + sg.text]);
      new Notice('已摘录');
    } catch (e) { new Notice('写入失败：' + (e && e.message || e)); }
  }

  async saveShot(notePath, tt, sid, t) {
    const fmt = this.settings.shotFormat || 'jpg';
    let r;
    try { r = await requestUrl({ url: API_BASE + '/frame/' + sid + '?t=' + t + '&format=' + fmt, headers: apiHeaders(), method: 'GET' }); }
    catch (e) { logLine('frame request failed: ' + e); new Notice('抓帧失败：' + (e && e.message || e)); return ''; }
    const buf = r.arrayBuffer;
    logLine('frame status=' + r.status + ' bytes=' + (buf ? buf.byteLength : 0));
    if (!buf || buf.byteLength < 1024) { new Notice('抓帧失败：返回数据过小'); return ''; }
    const base = safeName(String(notePath).split('/').pop().replace(/\.md$/, ''));
    const name = safeName(base + ' ' + tt.replace(/:/g, '-')) + '.' + fmt;
    if (!this.app.vault.getAbstractFileByPath(SHOT_DIR)) { try { await this.app.vault.createFolder(SHOT_DIR); } catch (e) {} }
    const vpath = SHOT_DIR + '/' + name;
    const existing = this.app.vault.getAbstractFileByPath(vpath);
    if (existing) await this.app.vault.modifyBinary(existing, buf);
    else await this.app.vault.createBinary(vpath, buf);
    return '![[' + vpath + '|' + this.settings.imageWidth + ']]';
  }

  async insertLines(notePath, lines) {
    if (!notePath) { new Notice('不知道写哪篇笔记'); return; }
    const file = this.app.vault.getAbstractFileByPath(notePath);
    if (!file) { new Notice('找不到笔记：' + notePath); return; }
    const text = await this.app.vault.read(file);
    const blockLines = lines.map((l) => String(l).replace(/\s+$/, ''));
    const nl = text.indexOf('\r\n') >= 0 ? '\r\n' : '\n';
    const all = text.split(/\r?\n/);
    const marker = '## 时间戳笔记';
    const markerIdx = all.findIndex((l) => l.trim() === marker);
    let insertAt;
    if (markerIdx >= 0) {
      let i = markerIdx + 1;
      while (i < all.length && !/^#{1,2}\s/.test(all[i])) i++;
      insertAt = i;
    } else {
      // 没有该小节：在文件末尾追加一个
      all.push('', marker, '');
      insertAt = all.length;
    }
    while (insertAt > 0 && all[insertAt - 1].trim() === '') insertAt--;
    const before = all.slice(0, insertAt);
    let after = all.slice(insertAt);
    while (after.length && after[0].trim() === '') after = after.slice(1);
    const parts = before.concat([''], blockLines);
    if (after.length) parts.push('');
    const out = parts.concat(after);
    while (out.length && out[out.length - 1] === '') out.pop();
    await this.app.vault.modify(file, out.join(nl) + nl);
    logLine('insert into ' + notePath + ' at section end');
  }
};

class UrlPrompt extends Modal {
  constructor(plugin, notePath) { super(plugin.app); this.plugin = plugin; this.notePath = notePath; }
  onOpen() {
    const c = this.contentEl; c.empty(); c.createEl('h3', { text: '输入视频链接' });
    const input = c.createEl('input', { type: 'text', placeholder: 'https://www.bilibili.com/video/BV...' });
    input.style.width = '100%'; c.createEl('br');
    const btn = c.createEl('button', { text: '打开播放器', cls: 'mod-cta' });
    btn.onclick = async () => {
      const url = input.value.trim(); if (!url) return; this.close();
      let leaf = this.plugin.app.workspace.getLeavesOfType(VIEW_TYPE)[0];
      if (!leaf) leaf = this.plugin.app.workspace.getLeaf('tab');
      await leaf.setViewState({ type: VIEW_TYPE, active: true });
      if (leaf.view && leaf.view.load) await leaf.view.load(url, this.notePath);
      this.plugin.app.workspace.revealLeaf(leaf);
    };
    setTimeout(() => input.focus(), 50);
  }
}

class VideoCaptureSettings extends PluginSettingTab {
  constructor(plugin) { super(plugin.app, plugin); this.plugin = plugin; }
  display() {
    const c = this.containerEl; c.empty();
    const add = (name, key, isNum) => new Setting(c).setName(name).addText((t) => t.setValue(String(this.plugin.settings[key] || '')).onChange(async (v) => {
      this.plugin.settings[key] = isNum ? parseInt(v) || 0 : v.trim();
      await this.plugin.saveData(this.plugin.settings);
      if (key === 'baseUrl' || key === 'token' || key === 'serverPort') this.plugin.applyBase();
    }));
    add('服务端口', 'serverPort', true);
    add('服务脚本路径', 'serverScript');
    add('Python 路径', 'pythonPath');
    add('cookies.txt 路径', 'cookieFile');
    add('图片显示宽度', 'imageWidth', true);
    add('服务地址（手机端填电脑局域网地址）', 'baseUrl');
    add('访问 token（手机端与电脑端一致）', 'token');
    new Setting(c).setName('截图格式').addDropdown((d) => d.addOption('jpg', 'jpg').addOption('png', 'png').setValue(this.plugin.settings.shotFormat).onChange(async (v) => { this.plugin.settings.shotFormat = v; await this.plugin.saveData(this.plugin.settings); }));
    const fmt = (n) => !n ? '0 B' : (n >= 1073741824 ? (n / 1073741824).toFixed(2) + ' GB' : (n >= 1048576 ? Math.round(n / 1048576) + ' MB' : Math.round(n / 1024) + ' KB'));
    new Setting(c).setName('视频缓存用量').setDesc('缓存目录由服务端 --cache-dir 决定（默认 E:\Obsidian\_video_cache，上限 5GB）').addButton((b) => b.setButtonText('查用量').onClick(async () => {
      try { const r = await requestUrl({ url: API_BASE + '/cache/list', headers: apiHeaders(), method: 'GET' }).json; new Notice('已缓存 ' + (r.items || []).length + ' 个视频 · 已用 ' + fmt(r.used) + ' / 上限 ' + fmt(r.max)); }
      catch (e) { new Notice('查询失败：' + (e && e.message || e)); }
    })).addButton((b) => b.setButtonText('清理全部').onClick(async () => {
      try { await requestUrl({ url: API_BASE + '/cache/clear', headers: apiHeaders(), method: 'GET' }); new Notice('缓存已清空'); }
      catch (e) { new Notice('清理失败：' + (e && e.message || e)); }
    }));
  }
}
