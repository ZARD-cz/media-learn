const { Plugin, ItemView, Notice, PluginSettingTab, Setting, requestUrl } = require('obsidian');
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');

const VIEW_TYPE = 'video-capture-view';
const SHOT_DIR = '99 附件/视频截图';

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

class PlayerView extends ItemView {
  constructor(leaf, plugin) { super(leaf); this.plugin = plugin; this.notePath = ''; this.videoUrl = ''; }
  getViewType() { return VIEW_TYPE; }
  getDisplayText() { return '视频播放器'; }
  getIcon() { return 'play-circle'; }
  async onOpen() { this.contentEl.addClass('video-capture-container'); }
  async onClose() { this.contentEl.empty(); }
  open(url, notePath) {
    this.videoUrl = url; this.notePath = notePath || '';
    this.contentEl.empty();
    this.contentEl.addClass('video-capture-container');
    const iframe = this.contentEl.createEl('iframe', { cls: 'video-capture-frame' });
    const port = this.plugin.settings.serverPort;
    iframe.src = 'http://127.0.0.1:' + port + '/player?url=' + encodeURIComponent(url) + '&note=' + encodeURIComponent(this.notePath);
    iframe.setAttribute('allow', 'autoplay; fullscreen');
  }
}

module.exports = class VideoCapturePlugin extends Plugin {
  async onload() {
    this.settings = Object.assign({}, DEFAULTS, await this.loadData());
    await this.ensureServer();

    this.registerView(VIEW_TYPE, (leaf) => new PlayerView(leaf, this));
    this.addRibbonIcon('play-circle', '打开视频播放器', () => this.openForActiveNote());

    this.addCommand({
      id: 'open-player', name: '打开视频播放器（读当前笔记的 url）',
      callback: () => this.openForActiveNote()
    });
    this.addCommand({
      id: 'record-shot', name: '记时间戳 + 截图',
      hotkeys: [{ modifiers: ['Ctrl', 'Alt'], key: 'T' }],
      callback: () => this.postToPlayer('ts_shot')
    });
    this.addCommand({
      id: 'record-subs', name: '记时间戳 + 附近字幕',
      hotkeys: [{ modifiers: ['Ctrl', 'Alt', 'Shift'], key: 'T' }],
      callback: () => this.postToPlayer('ts_subs')
    });
    this.addCommand({
      id: 'record-ts', name: '只记时间戳',
      hotkeys: [{ modifiers: ['Ctrl', 'Alt'], key: 'S' }],
      callback: () => this.postToPlayer('ts_only')
    });

    this.registerDomEvent(window, 'message', (ev) => this.onMessage(ev));
    this.addSettingTab(new VideoCaptureSettings(this));
  }

  onMessage(ev) {
    const d = ev.data;
    if (!d || d.source !== 'video-capture') return;
    if (d.action === 'ready') { this.lastSid = d.sid; return; }
    this.handleAction(d).catch((e) => new Notice('视频笔记写入失败：' + (e && e.message || e)));
  }

  postToPlayer(action) {
    const view = this.getPlayerView();
    if (!view || !view.iframe) { new Notice('先打开视频播放器'); return; }
    view.iframe.contentWindow.postMessage({ source: 'video-capture-host', action: action }, '*');
  }

  getPlayerView() {
    const leaves = this.app.workspace.getLeavesOfType(VIEW_TYPE);
    for (const l of leaves) if (l.view instanceof PlayerView) return l.view;
    return null;
  }

  async openForActiveNote() {
    const f = this.app.workspace.getActiveFile();
    let url = '';
    if (f) {
      const cache = this.app.metadataCache.getFileCache(f);
      url = (cache && cache.frontmatter && cache.frontmatter.url) || '';
    }
    if (!url) { new Notice('当前笔记没有 url 属性（或没有打开笔记）'); return; }
    await this.ensureServer();
    let leaf = this.app.workspace.getLeavesOfType(VIEW_TYPE)[0];
    if (!leaf) leaf = this.app.workspace.getLeaf('tab');
    await leaf.setViewState({ type: VIEW_TYPE, active: true });
    const view = leaf.view;
    if (view && view.open) view.open(url, f.path);
    this.app.workspace.revealLeaf(leaf);
  }

  async ensureServer() {
    const port = this.settings.serverPort;
    try { const r = await requestUrl({ url: 'http://127.0.0.1:' + port + '/health', method: 'GET' }); if (r.status === 200) return; } catch (e) {}
    const script = this.settings.serverScript;
    if (!script || !fs.existsSync(script)) return;
    const dir = path.dirname(this.settings.pythonPath);
    const pyw = fs.existsSync(path.join(dir, 'pythonw.exe')) ? path.join(dir, 'pythonw.exe') : this.settings.pythonPath;
    try {
      const args = ['-X', 'utf8', script, '--port', String(port)];
      if (this.settings.cookieFile && fs.existsSync(this.settings.cookieFile)) args.push('--cookies', this.settings.cookieFile);
      spawn(pyw, args, { detached: true, stdio: 'ignore', windowsHide: true }).unref();
      await new Promise((r) => setTimeout(r, 2500));
    } catch (e) { new Notice('启动视频服务失败：' + e.message); }
  }

  async handleAction(d) {
    const notePath = d.note || (this.app.workspace.getActiveFile() || {}).path;
    if (!notePath) { new Notice('不知道写哪篇笔记'); return; }
    const t = d.t || 0, tt = d.tText || tsText(t), url = d.url || '';
    const head = '- [' + tt + '](' + linkFor(url, t) + ')';
    const lines = [head];
    if (d.action === 'ts_shot' || d.action === 'ts_only' || d.action === 'ts_subs' || d.action === 'clip') {
      if (d.action === 'ts_shot') {
        const embed = await this.saveShot(notePath, tt, d.sid, t);
        if (embed) lines.push('  ' + embed);
      }
      if (d.action === 'ts_subs' && d.near) {
        for (const s of d.near) lines.push('  > [' + tsText(s.start) + '] ' + s.text);
      }
      if (d.action === 'clip' && d.seg) {
        lines.push('  > [' + tsText(d.seg.start) + '] ' + d.seg.text);
      }
      await this.insertLines(notePath, lines);
      new Notice('已记录 ' + tt);
    }
  }

  async saveShot(notePath, tt, sid, t) {
    if (!sid) { new Notice('还没有视频会话，稍后再试'); return ''; }
    const fmt = this.settings.shotFormat || 'jpg';
    const url = 'http://127.0.0.1:' + this.settings.serverPort + '/frame/' + sid + '?t=' + t + '&format=' + fmt;
    const r = await requestUrl({ url: url, method: 'GET' });
    const buf = r.arrayBuffer;
    if (!buf || buf.byteLength < 1024) { new Notice('抓帧失败'); return ''; }
    const base = safeName(notePath.split('/').pop().replace(/\.md$/, ''));
    const name = safeName(base + ' ' + tt.replace(/:/g, '-')) + '.' + fmt;
    const dir = SHOT_DIR;
    if (!this.app.vault.getAbstractFileByPath(dir)) { try { await this.app.vault.createFolder(dir); } catch (e) {} }
    const vpath = dir + '/' + name;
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

class VideoCaptureSettings extends PluginSettingTab {
  constructor(plugin) { super(plugin.app, plugin); this.plugin = plugin; }
  display() {
    const c = this.containerEl; c.empty();
    new Setting(c).setName('服务端口').addText((t) => t.setValue(String(this.plugin.settings.serverPort)).onChange(async (v) => { this.plugin.settings.serverPort = parseInt(v) || 8799; await this.plugin.saveData(this.plugin.settings); }));
    new Setting(c).setName('服务脚本路径').addText((t) => t.setValue(this.plugin.settings.serverScript).onChange(async (v) => { this.plugin.settings.serverScript = v.trim(); await this.plugin.saveData(this.plugin.settings); }));
    new Setting(c).setName('Python 路径').addText((t) => t.setValue(this.plugin.settings.pythonPath).onChange(async (v) => { this.plugin.settings.pythonPath = v.trim(); await this.plugin.saveData(this.plugin.settings); }));
    new Setting(c).setName('cookies.txt 路径').addText((t) => t.setValue(this.plugin.settings.cookieFile).onChange(async (v) => { this.plugin.settings.cookieFile = v.trim(); await this.plugin.saveData(this.plugin.settings); }));
    new Setting(c).setName('截图格式').addDropdown((d) => d.addOption('jpg', 'jpg').addOption('png', 'png').setValue(this.plugin.settings.shotFormat).onChange(async (v) => { this.plugin.settings.shotFormat = v; await this.plugin.saveData(this.plugin.settings); }));
    new Setting(c).setName('图片显示宽度').addText((t) => t.setValue(String(this.plugin.settings.imageWidth)).onChange(async (v) => { this.plugin.settings.imageWidth = parseInt(v) || 600; await this.plugin.saveData(this.plugin.settings); }));
  }
}
