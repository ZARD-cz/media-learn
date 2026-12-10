const { Plugin, ItemView, Notice, PluginSettingTab, Setting, requestUrl } = require('obsidian');
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');

const VIEW_TYPE = 'video-capture-view';
const SHOT_DIR = '99 附件/视频截图';
const LOG_FILE = 'E:\\Obsidian\\media-learn\\video-capture.log';

const DEFAULTS = {
  serverPort: 8799,
  serverScript: 'E:\\Obsidian\\media-learn\\server\\media_server.py',
  pythonPath: 'C:\\Users\\11797\\AppData\\Local\\Programs\\Python\\Python313\\python.exe',
  cookieFile: 'E:\\Obsidian\\media-learn\\cookies.txt',
  imageWidth: 600,
  shotFormat: 'jpg'
};

function tsText(t) {
  t = Math.max(0, Math.floor(t || 0));
  const h = Math.floor(t / 3600), m = Math.floor((t % 3600) / 60), s = t % 60;
  const mm = (m < 10 ? '0' : '') + m, ss = (s < 10 ? '0' : '') + s;
  return h ? (h + ':' + mm + ':' + ss) : (mm + ':' + ss);
}
function linkFor(url, t) {
  if (!url) return '';
  if (url.indexOf('bilibili.com') >= 0) return url.split('?')[0].replace(/\/$/, '') + '/?t=' + Math.floor(t);
  if (url.indexOf('youtu') >= 0) return url + (url.indexOf('?') >= 0 ? '&' : '?') + 't=' + Math.floor(t) + 's';
  return url + '#t=' + Math.floor(t);
}
function safeName(s) { return String(s).replace(/[\\/:*?"<>|#^\[\]]/g, '_').trim().slice(0, 100); }

function logLine(msg) {
  try { fs.appendFileSync(LOG_FILE, new Date().toISOString() + ' ' + msg + '\n'); } catch (e) {}
}

class PlayerView extends ItemView {
  constructor(leaf, plugin) { super(leaf); this.plugin = plugin; this.notePath = ''; this.videoUrl = ''; this.frame = null; }
  getViewType() { return VIEW_TYPE; }
  getDisplayText() { return '视频播放器'; }
  getIcon() { return 'play-circle'; }
  async onOpen() { this.contentEl.addClass('video-capture-container'); }
  async onClose() { this.contentEl.empty(); }

  async load(url, notePath) {
    this.videoUrl = url; this.notePath = notePath || '';
    this.contentEl.empty();
    this.contentEl.addClass('video-capture-container');
    const status = this.contentEl.createDiv({ cls: 'video-capture-status' });
    const port = this.plugin.settings.serverPort;
    const ok = await this.plugin.ensureServer();
    if (!ok) {
      status.setText('本机视频服务没起来：请检查 ' + this.plugin.settings.serverScript + ' 与 Python 路径（设置页可改）。');
      return;
    }
    status.setText('正在打开：' + url);
    const src = 'http://127.0.0.1:' + port + '/player?url=' + encodeURIComponent(url) + '&note=' + encodeURIComponent(this.notePath);
    logLine('opening player url=' + url + ' note=' + this.notePath);
    let frame = null;
    try {
      frame = this.contentEl.createEl('webview', { cls: 'video-capture-frame' });
      frame.setAttribute('src', src);
      frame.setAttribute('allowpopups', 'true');
    } catch (e) { logLine('webview failed: ' + e); frame = null; }
    if (!frame) {
      frame = this.contentEl.createEl('iframe', { cls: 'video-capture-frame' });
      frame.setAttribute('src', src);
    }
    this.frame = frame;
    status.setText('');
    setTimeout(() => { status.setText(''); }, 1500);
    try { frame.addEventListener('did-fail-load', (e) => status.setText('加载失败：' + (e.errorDescription || '') + '（可在浏览器打开：' + src + '）')); } catch (e) {}
  }
}

module.exports = class VideoCapturePlugin extends Plugin {
  async onload() {
    this.settings = Object.assign({}, DEFAULTS, await this.loadData());
    logLine('plugin loaded; settings port=' + this.settings.serverPort);
    this.registerView(VIEW_TYPE, (leaf) => new PlayerView(leaf, this));
    this.addRibbonIcon('play-circle', '打开视频播放器', () => this.openForActiveNote());
    this.addCommand({ id: 'open-player', name: '打开视频播放器（读当前笔记的 url）', callback: () => this.openForActiveNote() });
    this.addCommand({ id: 'record-shot', name: '记时间戳 + 截图', hotkeys: [{ modifiers: ['Ctrl', 'Alt'], key: 'T' }], callback: () => this.postToPlayer('ts_shot') });
    this.addCommand({ id: 'record-subs', name: '记时间戳 + 附近字幕', hotkeys: [{ modifiers: ['Ctrl', 'Alt', 'Shift'], key: 'T' }], callback: () => this.postToPlayer('ts_subs') });
    this.addCommand({ id: 'record-ts', name: '只记时间戳', hotkeys: [{ modifiers: ['Ctrl', 'Alt'], key: 'S' }], callback: () => this.postToPlayer('ts_only') });
    this.registerDomEvent(window, 'message', (ev) => this.onMessage(ev));
    this.addSettingTab(new VideoCaptureSettings(this));
    this.ensureServer().then((ok) => logLine('ensureServer at load: ' + ok));
  }

  onMessage(ev) {
    const d = ev.data;
    if (!d || d.source !== 'video-capture') return;
    if (d.action === 'ready') { this.lastSid = d.sid; return; }
    this.handleAction(d).catch((e) => { logLine('action error: ' + e); new Notice('视频笔记写入失败：' + (e && e.message || e)); });
  }

  postToPlayer(action) {
    const view = this.getPlayerView();
    if (!view || !view.frame) { new Notice('先打开视频播放器'); return; }
    const w = view.frame.contentWindow;
    if (w) w.postMessage({ source: 'video-capture-host', action: action }, '*');
  }

  getPlayerView() {
    for (const l of this.app.workspace.getLeavesOfType(VIEW_TYPE)) if (l.view instanceof PlayerView) return l.view;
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
    const view = leaf.view;
    if (view && view.load) await view.load(url, f.path);
    this.app.workspace.revealLeaf(leaf);
  }

  async ensureServer() {
    const port = this.settings.serverPort;
    if (await this.ping(port)) return true;
    const script = this.settings.serverScript;
    if (!script || !fs.existsSync(script)) { logLine('server script missing: ' + script); return false; }
    const dir = path.dirname(this.settings.pythonPath);
    const pyw = fs.existsSync(path.join(dir, 'pythonw.exe')) ? path.join(dir, 'pythonw.exe') : this.settings.pythonPath;
    try {
      const args = ['-X', 'utf8', script, '--port', String(port)];
      if (this.settings.cookieFile && fs.existsSync(this.settings.cookieFile)) args.push('--cookies', this.settings.cookieFile);
      const child = spawn(pyw, args, { detached: true, stdio: 'ignore', windowsHide: true, cwd: path.dirname(script) });
      child.unref();
      logLine('spawned server: ' + pyw + ' ' + args.join(' '));
    } catch (e) { logLine('spawn error: ' + e); return false; }
    for (let i = 0; i < 16; i++) { await new Promise((r) => setTimeout(r, 500)); if (await this.ping(port)) return true; }
    logLine('server did not answer on port ' + port);
    return false;
  }

  async ping(port) {
    try { const r = await requestUrl({ url: 'http://127.0.0.1:' + port + '/health', method: 'GET' }); return r.status === 200; } catch (e) { return false; }
  }

  async handleAction(d) {
    const notePath = d.note || (this.app.workspace.getActiveFile() || {}).path;
    if (!notePath) { new Notice('不知道写哪篇笔记'); return; }
    const t = d.t || 0, tt = d.tText || tsText(t), url = d.url || '';
    const lines = ['- [' + tt + '](' + linkFor(url, t) + ')'];
    if (d.action === 'ts_shot') {
      const embed = await this.saveShot(notePath, tt, d.sid, t);
      if (embed) lines.push('  ' + embed);
    } else if (d.action === 'ts_subs') {
      if (d.near) for (const s of d.near) lines.push('  > [' + tsText(s.start) + '] ' + s.text);
    } else if (d.action === 'clip') {
      if (d.seg) lines.push('  > [' + tsText(d.seg.start) + '] ' + d.seg.text);
    }
    await this.insertLines(notePath, lines);
    new Notice('已记录 ' + tt);
  }

  async saveShot(notePath, tt, sid, t) {
    if (!sid) { new Notice('还没有视频会话，稍后再试'); return ''; }
    const fmt = this.settings.shotFormat || 'jpg';
    const url = 'http://127.0.0.1:' + this.settings.serverPort + '/frame/' + sid + '?t=' + t + '&format=' + fmt;
    const r = await requestUrl({ url: url, method: 'GET' });
    const buf = r.arrayBuffer;
    if (!buf || buf.byteLength < 1024) { new Notice('抓帧失败'); return ''; }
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
    const file = this.app.vault.getAbstractFileByPath(notePath);
    if (!file) { new Notice('找不到笔记：' + notePath); return; }
    let text = await this.app.vault.read(file);
    const block = lines.join('\n');
    const marker = '## 时间戳笔记';
    const idx = text.indexOf(marker);
    if (idx >= 0) {
      const next = text.indexOf('\n## ', idx + marker.length);
      const at = next >= 0 ? next : text.length;
      const before = text.slice(0, at).replace(/\s+$/, '');
      const after = text.slice(at);
      text = before + '\n\n' + block + '\n' + (after ? after.replace(/^\n+/, '\n') : '');
    } else {
      text = text.replace(/\s+$/, '') + '\n\n' + marker + '\n\n' + block + '\n';
    }
    await this.app.vault.modify(file, text);
  }
};

class UrlPrompt extends require('obsidian').Modal {
  constructor(plugin, notePath) { super(plugin.app); this.plugin = plugin; this.notePath = notePath; }
  onOpen() {
    const c = this.contentEl; c.empty(); c.createEl('h3', { text: '输入视频链接' });
    const input = c.createEl('input', { type: 'text', placeholder: 'https://www.bilibili.com/video/BV...' });
    input.style.width = '100%';
    c.createEl('br');
    const btn = c.createEl('button', { text: '打开播放器' });
    btn.onclick = async () => {
      const url = input.value.trim();
      if (!url) return;
      this.close();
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
    const add = (name, key, isNum) => new Setting(c).setName(name).addText((t) => t.setValue(String(this.plugin.settings[key] || '')).onChange(async (v) => { this.plugin.settings[key] = isNum ? parseInt(v) || 0 : v.trim(); await this.plugin.saveData(this.plugin.settings); }));
    add('服务端口', 'serverPort', true);
    add('服务脚本路径', 'serverScript');
    add('Python 路径', 'pythonPath');
    add('cookies.txt 路径', 'cookieFile');
    add('图片显示宽度', 'imageWidth', true);
    new Setting(c).setName('截图格式').addDropdown((d) => d.addOption('jpg', 'jpg').addOption('png', 'png').setValue(this.plugin.settings.shotFormat).onChange(async (v) => { this.plugin.settings.shotFormat = v; await this.plugin.saveData(this.plugin.settings); }));
  }
}
