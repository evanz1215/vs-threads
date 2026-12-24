import * as crypto from 'crypto';
import * as vscode from 'vscode';
import { ThreadsClient, parsePostLink } from './threadsClient';

export class ThreadsFeedViewProvider implements vscode.WebviewViewProvider {
  public static readonly viewType = 'vsThreads.feedView';

  private view?: vscode.WebviewView;
  private autoLoadMedia: boolean;
  private currentVariant: 'for_you' | 'following' | 'search' = 'for_you';
  private searchQuery = '';
  private searchRecent = false;
  // Bumped per list load so a slow response cannot land in a list opened after it
  private feedSeq = 0;

  constructor(
    private readonly context: vscode.ExtensionContext,
    private readonly client: ThreadsClient,
    private readonly onImportCookie: (mode?: 'quick' | 'clipboard' | 'file' | 'detected') => Promise<void>,
    private readonly getDetectedCookieFile: () => string | null
  ) {
    // Default false: never auto-load images/avatars/videos unless clicked
    this.autoLoadMedia = this.context.globalState.get<boolean>('vsThreads.autoLoadMedia', false);
  }

  public resolveWebviewView(webviewView: vscode.WebviewView): void {
    this.view = webviewView;
    webviewView.webview.options = {
      enableScripts: true,
      localResourceRoots: [],
    };
    webviewView.webview.html = this.getHtml();

    webviewView.webview.onDidReceiveMessage(async msg => {
      switch (msg?.type) {
        case 'ready':
          this.syncState();
          if (this.client.hasCookies()) {
            await this.loadFeed(this.currentVariant);
          }
          break;
        case 'switchVariant':
          if (msg.variant === 'for_you' || msg.variant === 'following') {
            this.currentVariant = msg.variant;
            await this.loadFeed(this.currentVariant);
          }
          break;
        case 'searchSort':
          this.searchRecent = msg.recent === true;
          await this.refresh();
          break;
        case 'refresh':
          await this.refresh();
          break;
        case 'loadMore':
          await this.loadMore();
          break;
        case 'openPost':
          if (typeof msg.username === 'string' && typeof msg.code === 'string') {
            await this.loadPostDetail(msg.username, msg.code);
          }
          break;
        case 'closeDetail':
          this.client.clearReplyPages();
          break;
        case 'loadMoreReplies':
          if (typeof msg.code === 'string') {
            await this.loadMoreReplies(msg.code);
          }
          break;
        case 'openExternal':
          if (typeof msg.url === 'string' && msg.url.startsWith('https://www.threads.com/')) {
            await vscode.env.openExternal(vscode.Uri.parse(msg.url));
          }
          break;
        case 'copyText':
          if (typeof msg.text === 'string' && msg.text.length > 0) {
            await vscode.env.clipboard.writeText(msg.text);
          }
          break;
        case 'toggleStealth':
          await this.toggleStealth();
          break;
        case 'importCookie':
          await this.onImportCookie(msg.mode);
          break;
        case 'loadImage':
          if (typeof msg.url === 'string' && typeof msg.reqId === 'string') {
            try {
              const dataUrl = await this.client.fetchImageDataUrl(msg.url);
              this.postMessage({ type: 'imageLoaded', reqId: msg.reqId, dataUrl });
            } catch {
              this.postMessage({ type: 'imageError', reqId: msg.reqId });
            }
          }
          break;
      }
    });
  }

  public syncState(): void {
    const detected = this.getDetectedCookieFile();
    this.postMessage({
      type: 'state',
      hasCookies: this.client.hasCookies(),
      autoLoadMedia: this.autoLoadMedia,
      variant: this.currentVariant,
      searchQuery: this.searchQuery,
      searchRecent: this.searchRecent,
      detectedCookieName: detected ? detected.split(/[\\/]/).pop() : null,
    });
  }

  public async toggleStealth(): Promise<void> {
    this.autoLoadMedia = !this.autoLoadMedia;
    await this.context.globalState.update('vsThreads.autoLoadMedia', this.autoLoadMedia);
    this.syncState();
  }

  public async refresh(): Promise<void> {
    this.syncState();
    if (!this.client.hasCookies()) return;
    await this.loadFeed(this.currentVariant);
  }

  private async promptInput(options: vscode.InputBoxOptions): Promise<string> {
    if (!this.client.hasCookies()) {
      vscode.window.showWarningMessage('請先匯入 Threads Cookie');
      return '';
    }
    return ((await vscode.window.showInputBox(options)) || '').trim();
  }

  public async openSearch(): Promise<void> {
    const query = await this.promptInput({ prompt: '搜尋 Threads 貼文', placeHolder: '輸入關鍵字' });
    if (!query) return;
    this.view?.show();
    this.currentVariant = 'search';
    this.searchQuery = query;
    await this.refresh();
  }

  public async openLink(): Promise<void> {
    const input = await this.promptInput({
      prompt: '貼上 Threads 貼文連結',
      placeHolder: 'https://www.threads.com/@username/post/...',
      validateInput: v => (!v.trim() || parsePostLink(v) ? undefined : '這不是 Threads 貼文連結'),
    });
    const link = parsePostLink(input);
    if (link) {
      this.view?.show();
      this.postMessage({ type: 'openLink', ...link });
    }
  }

  private async loadFeed(variant: 'for_you' | 'following' | 'search'): Promise<void> {
    if (!this.client.hasCookies()) {
      this.syncState();
      return;
    }
    const seq = ++this.feedSeq;
    this.postMessage({ type: 'loading', target: 'feed' });
    try {
      const data =
        variant === 'search'
          ? await this.client.search(this.searchQuery, this.searchRecent)
          : await this.client.fetchFeed(variant);
      if (seq !== this.feedSeq) return;
      this.postMessage({
        type: 'feedData',
        variant,
        chains: data.chains,
        hasNextPage: data.hasNextPage,
        isLoggedIn: data.isLoggedIn,
      });
    } catch (err: any) {
      if (seq !== this.feedSeq) return;
      this.postMessage({
        type: 'error',
        target: 'feed',
        message: err?.message || '載入動態失敗',
      });
    }
  }

  private async loadMore(): Promise<void> {
    if (!this.client.hasCookies()) return;
    const seq = this.feedSeq;
    this.postMessage({ type: 'loading', target: 'more' });
    try {
      const more =
        this.currentVariant === 'search' ? await this.client.fetchMoreSearch() : await this.client.fetchMoreFeed();
      if (seq !== this.feedSeq) return;
      this.postMessage({
        type: 'moreFeedData',
        chains: more.chains,
        hasNextPage: more.hasNextPage,
      });
    } catch (err: any) {
      if (seq !== this.feedSeq) return;
      this.postMessage({
        type: 'error',
        target: 'more',
        message: err?.message || '載入下一頁失敗',
      });
    }
  }

  private async loadPostDetail(username: string, code: string): Promise<void> {
    if (!this.client.hasCookies()) return;
    try {
      const detail = await this.client.fetchPostDetail(username, code);
      this.postMessage({
        type: 'postDetailData',
        username,
        code,
        detail,
      });
    } catch (err: any) {
      this.postMessage({
        type: 'error',
        target: 'detail',
        code,
        message: err?.message || '載入留言串失敗',
      });
    }
  }

  private async loadMoreReplies(code: string): Promise<void> {
    try {
      const more = await this.client.fetchMoreReplies(code);
      this.postMessage({ type: 'moreRepliesData', code, ...more });
    } catch {
      this.postMessage({ type: 'error', target: 'replies', code });
    }
  }

  private postMessage(message: unknown): void {
    this.view?.webview.postMessage(message);
  }

  private getHtml(): string {
    const nonce = crypto.randomBytes(16).toString('base64');
    return /* html */ `<!DOCTYPE html>
<html lang="zh-TW">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; media-src https://*.cdninstagram.com https://*.fbcdn.net; style-src 'unsafe-inline'; script-src 'nonce-${nonce}';">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<style>
  :root {
    color-scheme: light dark;
  }
  * {
    box-sizing: border-box;
  }
  body {
    margin: 0;
    padding: 0;
    font-family: var(--vscode-font-family);
    font-size: var(--vscode-font-size, 13px);
    color: var(--vscode-foreground);
    background: var(--vscode-sideBar-background);
    line-height: 1.5;
  }
  button {
    font-family: inherit;
    font-size: 12px;
    cursor: pointer;
    border: none;
    background: none;
    color: inherit;
  }
  .topbar {
    position: sticky;
    top: 0;
    z-index: 10;
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 6px;
    padding: 6px 10px;
    background: var(--vscode-sideBar-background);
    border-bottom: 1px solid var(--vscode-panel-border, rgba(128,128,128,0.22));
  }
  .tabs {
    display: flex;
    gap: 4px;
  }
  .tab {
    padding: 3px 8px;
    border-radius: 3px;
    color: var(--vscode-descriptionForeground);
  }
  .tab:hover {
    color: var(--vscode-foreground);
    background: var(--vscode-toolbar-hoverBackground);
  }
  .tab.active {
    color: var(--vscode-foreground);
    font-weight: 600;
    background: var(--vscode-toolbar-activeBackground, rgba(128,128,128,0.18));
  }
  .pill {
    padding: 2px 7px;
    border-radius: 3px;
    font-size: 11px;
    color: var(--vscode-descriptionForeground);
    border: 1px solid var(--vscode-panel-border, rgba(128,128,128,0.28));
  }
  .pill.on {
    color: var(--vscode-textLink-foreground);
    border-color: var(--vscode-textLink-foreground);
  }
  .backbar {
    position: sticky;
    top: 0;
    z-index: 11;
    display: flex;
    align-items: center;
    justify-content: space-between;
    padding: 6px 10px;
    background: var(--vscode-sideBar-background);
    border-bottom: 1px solid var(--vscode-panel-border, rgba(128,128,128,0.22));
  }
  .back-btn {
    padding: 3px 6px;
    border-radius: 3px;
    font-weight: 600;
  }
  .back-btn:hover {
    background: var(--vscode-toolbar-hoverBackground);
  }
  .notice {
    padding: 8px 12px;
    font-size: 12px;
    color: var(--vscode-editorWarning-foreground, #cca700);
    border-bottom: 1px solid var(--vscode-panel-border, rgba(128,128,128,0.2));
  }
  .onboarding {
    padding: 18px 14px;
    display: flex;
    flex-direction: column;
    gap: 10px;
  }
  .onboarding h3 {
    margin: 0;
    font-size: 13px;
    font-weight: 600;
  }
  .onboarding p {
    margin: 0;
    font-size: 12px;
    color: var(--vscode-descriptionForeground);
  }
  .btn-primary, .btn-secondary {
    width: 100%;
    padding: 6px 10px;
    border-radius: 3px;
    text-align: center;
  }
  .btn-primary {
    background: var(--vscode-button-background);
    color: var(--vscode-button-foreground);
  }
  .btn-primary:hover {
    background: var(--vscode-button-hoverBackground);
  }
  .btn-secondary {
    background: var(--vscode-button-secondaryBackground);
    color: var(--vscode-button-secondaryForeground);
  }
  .btn-secondary:hover {
    background: var(--vscode-button-secondaryHoverBackground);
  }
  .chain {
    border-bottom: 1px solid var(--vscode-panel-border, rgba(128,128,128,0.2));
    padding: 10px 12px;
  }
  .chain:hover {
    background: var(--vscode-list-hoverBackground, rgba(128,128,128,0.06));
  }
  .post {
    position: relative;
  }
  .post + .post {
    margin-top: 8px;
    padding-top: 8px;
    border-top: 1px dashed rgba(128,128,128,0.18);
  }
  .post.target-post {
    background: var(--vscode-editor-selectionBackground, rgba(128,128,128,0.12));
    margin: -10px -12px;
    padding: 10px 12px;
  }
  .repost-label {
    font-size: 11px;
    color: var(--vscode-descriptionForeground);
    margin-bottom: 4px;
  }
  .header {
    display: flex;
    align-items: center;
    gap: 6px;
    margin-bottom: 4px;
  }
  .avatar {
    width: 18px;
    height: 18px;
    border-radius: 50%;
    object-fit: cover;
    background: rgba(128,128,128,0.2);
    flex-shrink: 0;
  }
  body.manual-media .avatar {
    display: none;
  }
  .author {
    font-weight: 600;
    font-size: 12.5px;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .handle {
    color: var(--vscode-descriptionForeground);
    font-size: 11.5px;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .spacer {
    flex: 1;
  }
  .time {
    color: var(--vscode-descriptionForeground);
    font-size: 11px;
    flex-shrink: 0;
  }
  .ext-link {
    color: var(--vscode-descriptionForeground);
    font-size: 12px;
    padding: 0 3px;
    border-radius: 2px;
  }
  .ext-link:hover {
    color: var(--vscode-textLink-foreground);
    background: var(--vscode-toolbar-hoverBackground);
  }
  .text {
    white-space: pre-wrap;
    word-break: break-word;
    font-size: 12.5px;
    cursor: text;
    user-select: text;
    -webkit-user-select: text;
  }
  .media-box {
    margin-top: 6px;
  }
  .media-chips {
    display: flex;
    flex-wrap: wrap;
    gap: 5px;
  }
  .media-chip {
    font-size: 11px;
    padding: 2px 7px;
    border-radius: 3px;
    color: var(--vscode-textLink-foreground);
    background: var(--vscode-textBlockQuote-background, rgba(128,128,128,0.12));
    border: 1px solid var(--vscode-panel-border, rgba(128,128,128,0.22));
  }
  .media-chip:hover {
    background: var(--vscode-toolbar-hoverBackground);
  }
  .media-chip:disabled {
    opacity: 0.6;
    cursor: default;
  }
  .media-grid {
    display: flex;
    flex-wrap: wrap;
    gap: 6px;
    margin-top: 5px;
  }
  .media-slot {
    position: relative;
    max-width: 100%;
  }
  .media-thumb {
    max-height: 210px;
    max-width: 100%;
    border-radius: 4px;
    display: block;
    background: rgba(128,128,128,0.14);
    object-fit: contain;
  }
  .media-video {
    max-height: 240px;
    max-width: 100%;
    border-radius: 4px;
    display: block;
    background: #000;
  }
  .overlay-actions {
    position: absolute;
    top: 4px;
    right: 4px;
    display: flex;
    gap: 4px;
  }
  .overlay-btn {
    font-size: 10px;
    padding: 1px 5px;
    border-radius: 3px;
    background: rgba(0, 0, 0, 0.72);
    color: #fff;
  }
  .overlay-btn:hover {
    background: rgba(0, 0, 0, 0.9);
  }
  .play-overlay-btn {
    position: absolute;
    left: 5px;
    bottom: 5px;
    font-size: 11px;
    padding: 2px 7px;
    border-radius: 3px;
    background: rgba(0, 0, 0, 0.78);
    color: #fff;
  }
  .play-overlay-btn:hover {
    background: rgba(0, 0, 0, 0.92);
  }
  .quoted {
    margin-top: 6px;
    padding: 6px 8px;
    border-left: 2px solid var(--vscode-textBlockQuote-border, rgba(128,128,128,0.45));
    background: var(--vscode-textBlockQuote-background, rgba(128,128,128,0.08));
    border-radius: 0 3px 3px 0;
    font-size: 12px;
  }
  .quoted-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    font-size: 11px;
    color: var(--vscode-descriptionForeground);
    margin-bottom: 2px;
  }
  .quoted-link {
    cursor: pointer;
  }
  .quoted-link:hover {
    color: var(--vscode-textLink-foreground);
    text-decoration: underline;
  }
  .quoted-body {
    white-space: pre-wrap;
    word-break: break-word;
    cursor: text;
    user-select: text;
    -webkit-user-select: text;
  }
  .meta {
    display: flex;
    gap: 12px;
    margin-top: 6px;
    font-size: 11px;
    color: var(--vscode-descriptionForeground);
    cursor: default;
  }
  .meta.clickable {
    cursor: pointer;
    padding: 3px 6px;
    margin: 4px -6px -2px;
    border-radius: 3px;
  }
  .meta.clickable:hover {
    color: var(--vscode-foreground);
    background: var(--vscode-toolbar-hoverBackground);
  }
  .section-label {
    padding: 6px 12px;
    font-size: 11px;
    font-weight: 600;
    color: var(--vscode-descriptionForeground);
    background: rgba(128,128,128,0.06);
    border-bottom: 1px solid var(--vscode-panel-border, rgba(128,128,128,0.2));
  }
  .search-bar {
    display: flex;
    align-items: center;
    gap: 4px;
  }
  .search-bar span {
    flex: 1;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .search-bar .tab {
    flex-shrink: 0;
  }
  .status-box {
    padding: 14px 12px;
    text-align: center;
    font-size: 12px;
    color: var(--vscode-descriptionForeground);
  }
  .error-box {
    padding: 12px;
    font-size: 12px;
    color: var(--vscode-errorForeground);
  }
  .load-more-wrap {
    padding: 10px 12px 20px;
  }
  .hidden {
    display: none !important;
  }
</style>
</head>
<body class="manual-media">
  <div id="feedScreen">
    <div class="topbar">
      <div class="tabs">
        <button id="tabForYou" class="tab active" data-variant="for_you">為你推薦</button>
        <button id="tabFollowing" class="tab" data-variant="following">追蹤中</button>
      </div>
      <button id="autoMediaBtn" class="pill" title="預設關閉以節省記憶體與流量；點擊貼文上的媒體按鈕才會單獨載入">自動載圖: 關</button>
    </div>
    <div id="searchBar" class="section-label search-bar hidden">
      <span id="searchLabel"></span>
      <button id="sortTop" class="tab">熱門</button>
      <button id="sortRecent" class="tab">最新</button>
    </div>
    <div id="loginWarning" class="notice hidden">目前 Cookie 未處於完整登入態（可能缺少或過期的 sessionid），建議重新匯入。</div>
    <div id="onboarding" class="onboarding hidden"></div>
    <div id="feedList"></div>
    <div id="feedStatus" class="status-box hidden"></div>
    <div id="loadMoreWrap" class="load-more-wrap hidden">
      <button id="loadMoreBtn" class="btn-secondary">載入更多動態</button>
    </div>
  </div>

  <div id="detailScreen" class="hidden">
    <div class="backbar">
      <button id="backBtn" class="back-btn">← 返回動態列表</button>
      <button id="feedBtn" class="back-btn hidden">動態列表</button>
      <button id="detailExtBtn" class="ext-link" title="在瀏覽器開啟">↗ 原串</button>
    </div>
    <div id="detailContent"></div>
  </div>

<script nonce="${nonce}">
  const vscode = acquireVsCodeApi();

  let state = {
    hasCookies: false,
    autoLoadMedia: false,
    variant: 'for_you',
    detectedCookieName: null,
  };
  let savedScrollY = 0;
  let reqCounter = 0;
  const pendingImages = new Map();
  const resolvedImages = new Map();

  const feedScreen = document.getElementById('feedScreen');
  const detailScreen = document.getElementById('detailScreen');
  const feedList = document.getElementById('feedList');
  const feedStatus = document.getElementById('feedStatus');
  const onboarding = document.getElementById('onboarding');
  const loginWarning = document.getElementById('loginWarning');
  const loadMoreWrap = document.getElementById('loadMoreWrap');
  const loadMoreBtn = document.getElementById('loadMoreBtn');
  const detailContent = document.getElementById('detailContent');
  const backBtn = document.getElementById('backBtn');
  const feedBtn = document.getElementById('feedBtn');
  const autoMediaBtn = document.getElementById('autoMediaBtn');
  const tabForYou = document.getElementById('tabForYou');
  const tabFollowing = document.getElementById('tabFollowing');
  const searchBar = document.getElementById('searchBar');
  const searchLabel = document.getElementById('searchLabel');
  const sortTop = document.getElementById('sortTop');
  const sortRecent = document.getElementById('sortRecent');

  function esc(str) {
    return String(str || '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function fmtTime(unixSec) {
    if (!unixSec) return '';
    const diff = Math.max(1, Math.floor(Date.now() / 1000) - unixSec);
    if (diff < 60) return diff + 's';
    if (diff < 3600) return Math.floor(diff / 60) + 'm';
    if (diff < 86400) return Math.floor(diff / 3600) + 'h';
    if (diff < 86400 * 30) return Math.floor(diff / 86400) + 'd';
    const d = new Date(unixSec * 1000);
    return (d.getMonth() + 1) + '/' + d.getDate();
  }

  function fmtNum(n) {
    if (!n) return '0';
    if (n >= 10000) return (n / 10000).toFixed(1).replace(/\\.0$/, '') + '萬';
    if (n >= 1000) return (n / 1000).toFixed(1).replace(/\\.0$/, '') + 'k';
    return String(n);
  }

  const imgObserver = new IntersectionObserver(entries => {
    for (const entry of entries) {
      if (!entry.isIntersecting) continue;
      const img = entry.target;
      imgObserver.unobserve(img);
      requestImageForImgEl(img);
    }
  }, { rootMargin: '120px' });

  function requestImageForImgEl(imgEl) {
    const url = imgEl.dataset.src;
    if (!url) return;
    if (resolvedImages.has(url)) {
      imgEl.src = resolvedImages.get(url);
      return;
    }
    const reqId = 'img_' + (++reqCounter);
    pendingImages.set(reqId, { kind: 'imgEl', el: imgEl, url });
    vscode.postMessage({ type: 'loadImage', reqId, url });
  }

  function observeAutoImages(container) {
    if (!state.autoLoadMedia) return;
    container.querySelectorAll('img[data-src]').forEach(img => {
      if (!img.getAttribute('src')) imgObserver.observe(img);
    });
  }

  function destroyVideosIn(container) {
    container.querySelectorAll('video').forEach(v => {
      try {
        v.pause();
        v.removeAttribute('src');
        v.load();
      } catch {}
    });
  }

  function renderOnboarding() {
    if (state.hasCookies) {
      onboarding.classList.add('hidden');
      return;
    }
    feedList.innerHTML = '';
    loadMoreWrap.classList.add('hidden');
    feedStatus.classList.add('hidden');
    onboarding.classList.remove('hidden');

    const detectedBtn = state.detectedCookieName
      ? '<button class="btn-primary" data-import="detected">一鍵匯入專案內的 ' + esc(state.detectedCookieName) + '</button>'
      : '';

    onboarding.innerHTML =
      '<h3>設定 Threads Cookie</h3>' +
      '<p>支援 Netscape cookies.txt、Cookie-Editor JSON 陣列或純字串，將加密存入 VS Code SecretStorage。</p>' +
      detectedBtn +
      '<button class="' + (detectedBtn ? 'btn-secondary' : 'btn-primary') + '" data-import="file">選擇 Cookie 檔案 (.txt / .json)</button>' +
      '<button class="btn-secondary" data-import="clipboard">從剪貼簿直接匯入</button>';
  }

  function renderMediaHtml(mediaList) {
    if (!Array.isArray(mediaList) || mediaList.length === 0) return '';

    if (!state.autoLoadMedia) {
      const chips = [];
      mediaList.forEach((m, idx) => {
        const num = mediaList.length > 1 ? ' ' + (idx + 1) : '';
        if (m.type === 'video') {
          if (m.previewUrl) {
            chips.push(
              '<button class="media-chip" data-load-thumb="' + esc(m.previewUrl) + '" data-video-url="' + esc(m.videoUrl || '') + '" data-label="🎬 影片縮圖' + num + '">🎬 載入縮圖' + num + '</button>'
            );
          }
          if (m.videoUrl) {
            chips.push(
              '<button class="media-chip" data-load-video="' + esc(m.videoUrl) + '" data-label="▶ 播放影片' + num + '">▶ 播放影片' + num + '</button>'
            );
          }
        } else if (m.previewUrl) {
          chips.push(
            '<button class="media-chip" data-load-thumb="' + esc(m.previewUrl) + '" data-label="🖼 載入圖片' + num + '">🖼 載入圖片' + num + '</button>'
          );
        }
      });

      const thumbCount = mediaList.filter(m => m.previewUrl).length;
      if (thumbCount > 1) {
        chips.push('<button class="media-chip" data-load-all="1">展開全部縮圖 (' + thumbCount + ')</button>');
      }

      return (
        '<div class="media-box">' +
          '<div class="media-chips">' + chips.join('') + '</div>' +
          '<div class="media-grid hidden"></div>' +
        '</div>'
      );
    }

    // When autoLoadMedia is ON: thumbnails lazy-load on scroll, but videos still only stream on click!
    const slots = mediaList.map((m, idx) => {
      const num = mediaList.length > 1 ? ' ' + (idx + 1) : '';
      if (!m.previewUrl && m.videoUrl) {
        return (
          '<div class="media-slot">' +
            '<button class="media-chip" data-load-video="' + esc(m.videoUrl) + '" data-label="▶ 播放影片' + num + '">▶ 播放影片' + num + '</button>' +
          '</div>'
        );
      }
      const playBtn = m.videoUrl
        ? '<button class="play-overlay-btn" data-replace-with-video="' + esc(m.videoUrl) + '">▶ 點擊播放影片</button>'
        : '';
      return (
        '<div class="media-slot">' +
          '<img class="media-thumb" data-src="' + esc(m.previewUrl) + '" alt="" />' +
          playBtn +
        '</div>'
      );
    }).join('');

    return '<div class="media-box"><div class="media-grid">' + slots + '</div></div>';
  }

  function renderQuotedHtml(q) {
    if (!q) return '';
    const openAttrs = q.code
      ? ' class="quoted-link" data-open-user="' + esc(q.username) + '" data-open-code="' + esc(q.code) + '" title="點擊展開此引用串文"'
      : '';
    const copyBtn = q.text ? '<button class="ext-link" data-copy-quoted="1" title="複製引用內文">⧉</button>' : '';
    return (
      '<div class="quoted">' +
        '<div class="quoted-head"><span' + openAttrs + '>@' + esc(q.username) + '</span>' + copyBtn + '</div>' +
        (q.text ? '<div class="quoted-body">' + esc(q.text) + '</div>' : '') +
        renderMediaHtml(q.media) +
      '</div>'
    );
  }

  function renderPostHtml(post, isTarget) {
    const verified = post.isVerified ? ' ✓' : '';
    const repost = post.repostedBy
      ? '<div class="repost-label">↻ @' + esc(post.repostedBy) + ' 轉發</div>'
      : '';
    const avatar = state.autoLoadMedia && post.avatarUrl
      ? '<img class="avatar" data-src="' + esc(post.avatarUrl) + '" alt="" />'
      : '';
    const copyBtn = post.text
      ? '<button class="ext-link" data-copy-post="1" title="複製內文">⧉</button>'
      : '';
    const metaAttrs = isTarget
      ? ' class="meta"'
      : ' class="meta clickable" data-open-user="' + esc(post.username) + '" data-open-code="' + esc(post.code) + '" title="點擊展開留言串"';

    return (
      '<div class="post' + (isTarget ? ' target-post' : '') + '">' +
        repost +
        '<div class="header">' +
          avatar +
          '<span class="author">' + esc(post.fullName) + verified + '</span>' +
          '<span class="handle">@' + esc(post.username) + '</span>' +
          '<span class="spacer"></span>' +
          '<span class="time">' + esc(fmtTime(post.takenAt)) + '</span>' +
          copyBtn +
          '<button class="ext-link" data-copy-link="' + esc(post.url) + '" title="複製連結">🔗</button>' +
          '<button class="ext-link" data-ext-url="' + esc(post.url) + '" title="在瀏覽器開啟">↗</button>' +
        '</div>' +
        (post.text ? '<div class="text">' + esc(post.text) + '</div>' : '') +
        renderMediaHtml(post.media) +
        renderQuotedHtml(post.quotedPost) +
        '<div' + metaAttrs + '>' +
          '<span>💬 ' + fmtNum(post.replyCount) + '</span>' +
          '<span>♥ ' + fmtNum(post.likeCount) + '</span>' +
          (post.repostCount ? '<span>↻ ' + fmtNum(post.repostCount) + '</span>' : '') +
        '</div>' +
      '</div>'
    );
  }

  function renderChainEl(chain) {
    const div = document.createElement('div');
    div.className = 'chain';
    div.innerHTML = chain.posts.map(p => renderPostHtml(p, false)).join('');
    return div;
  }

  function updateUIState() {
    document.body.classList.toggle('manual-media', !state.autoLoadMedia);
    autoMediaBtn.classList.toggle('on', Boolean(state.autoLoadMedia));
    autoMediaBtn.textContent = state.autoLoadMedia ? '自動載圖: 開' : '自動載圖: 關';
    tabForYou.classList.toggle('active', state.variant === 'for_you');
    tabFollowing.classList.toggle('active', state.variant === 'following');
    searchBar.classList.toggle('hidden', state.variant !== 'search');
    sortTop.classList.toggle('active', !state.searchRecent);
    sortRecent.classList.toggle('active', Boolean(state.searchRecent));
    searchLabel.textContent = '搜尋：' + state.searchQuery;
    renderOnboarding();
  }

  function mountThumbIntoGrid(chipBtn, url, videoUrl) {
    const box = chipBtn.closest('.media-box');
    const grid = box && box.querySelector('.media-grid');
    if (!grid || !url) return;

    const origLabel = chipBtn.getAttribute('data-label') || '🖼 載入圖片';

    const finishMount = (dataUrl) => {
      grid.classList.remove('hidden');
      chipBtn.classList.add('hidden');
      chipBtn.disabled = false;
      chipBtn.textContent = origLabel;

      const slot = document.createElement('div');
      slot.className = 'media-slot';

      const img = document.createElement('img');
      img.className = 'media-thumb';
      img.src = dataUrl;
      slot.appendChild(img);

      const actions = document.createElement('div');
      actions.className = 'overlay-actions';
      const closeBtn = document.createElement('button');
      closeBtn.className = 'overlay-btn';
      closeBtn.textContent = '✕ 收合';
      closeBtn.addEventListener('click', ev => {
        ev.stopPropagation();
        destroyVideosIn(slot);
        slot.remove();
        chipBtn.classList.remove('hidden');
        if (grid.children.length === 0) grid.classList.add('hidden');
      });
      actions.appendChild(closeBtn);
      slot.appendChild(actions);

      if (videoUrl) {
        const playBtn = document.createElement('button');
        playBtn.className = 'play-overlay-btn';
        playBtn.textContent = '▶ 播放影片';
        playBtn.setAttribute('data-replace-with-video', videoUrl);
        slot.appendChild(playBtn);
      }

      grid.appendChild(slot);
    };

    if (resolvedImages.has(url)) {
      finishMount(resolvedImages.get(url));
      return;
    }

    chipBtn.disabled = true;
    chipBtn.textContent = '載入中...';
    const reqId = 'img_' + (++reqCounter);
    pendingImages.set(reqId, {
      kind: 'chip',
      url,
      onLoad: finishMount,
      onError: () => {
        chipBtn.disabled = false;
        chipBtn.textContent = origLabel + ' (重試)';
      },
    });
    vscode.postMessage({ type: 'loadImage', reqId, url });
  }

  function mountVideoIntoGrid(chipBtn, videoUrl) {
    const box = chipBtn.closest('.media-box');
    const grid = box && box.querySelector('.media-grid');
    if (!grid || !videoUrl) return;

    grid.classList.remove('hidden');
    chipBtn.classList.add('hidden');

    const slot = document.createElement('div');
    slot.className = 'media-slot';

    const video = document.createElement('video');
    video.className = 'media-video';
    video.controls = true;
    video.playsInline = true;
    video.autoplay = true;
    video.src = videoUrl;
    slot.appendChild(video);

    const actions = document.createElement('div');
    actions.className = 'overlay-actions';
    const closeBtn = document.createElement('button');
    closeBtn.className = 'overlay-btn';
    closeBtn.textContent = '✕ 關閉影片';
    closeBtn.addEventListener('click', ev => {
      ev.stopPropagation();
      destroyVideosIn(slot);
      slot.remove();
      chipBtn.classList.remove('hidden');
      if (grid.children.length === 0) grid.classList.add('hidden');
    });
    actions.appendChild(closeBtn);
    slot.appendChild(actions);

    grid.appendChild(slot);
  }

  tabForYou.addEventListener('click', () => {
    if (state.variant !== 'for_you') {
      vscode.postMessage({ type: 'switchVariant', variant: 'for_you' });
    }
  });

  tabFollowing.addEventListener('click', () => {
    if (state.variant !== 'following') {
      vscode.postMessage({ type: 'switchVariant', variant: 'following' });
    }
  });

  sortTop.addEventListener('click', () => {
    if (state.searchRecent) vscode.postMessage({ type: 'searchSort', recent: false });
  });

  sortRecent.addEventListener('click', () => {
    if (!state.searchRecent) vscode.postMessage({ type: 'searchSort', recent: true });
  });

  autoMediaBtn.addEventListener('click', () => {
    vscode.postMessage({ type: 'toggleStealth' });
  });

  loadMoreBtn.addEventListener('click', () => {
    triggerLoadMore(true);
  });

  // One entry per opened post; each keeps its own DOM so going back restores it as it was
  const levels = [];

  function findLevel(code) {
    return levels.find(l => l.code === code);
  }

  function updateBackbar() {
    const nested = levels.length > 1;
    backBtn.textContent = nested ? '← 返回上一篇' : '← 返回動態列表';
    feedBtn.classList.toggle('hidden', !nested);
  }

  function openDetail(username, code) {
    const existing = findLevel(code);
    if (existing) {
      backToLevel(levels.indexOf(existing));
      return;
    }
    const top = levels[levels.length - 1];
    if (top) {
      top.scrollY = window.scrollY;
      top.el.querySelectorAll('video').forEach(v => v.pause());
      top.el.classList.add('hidden');
    } else {
      savedScrollY = window.scrollY;
    }

    const el = document.createElement('div');
    el.innerHTML =
      '<div class="detail-body"></div>' +
      '<div class="load-more-wrap hidden"><button class="btn-secondary">載入更多回覆</button></div>' +
      '<div class="status-box">正在展開討論串...</div>';
    const [body, moreWrap, status] = el.children;
    const moreBtn = moreWrap.firstElementChild;
    moreBtn.addEventListener('click', () => {
      moreBtn.disabled = true;
      moreBtn.textContent = '載入中...';
      vscode.postMessage({ type: 'loadMoreReplies', code });
    });
    levels.push({
      code,
      url: 'https://www.threads.com/@' + username + '/post/' + code,
      el, body, moreWrap, moreBtn, status,
      replyTotal: 0,
      replyIds: new Set(),
      scrollY: 0,
    });
    detailContent.appendChild(el);
    updateBackbar();
    feedScreen.classList.add('hidden');
    detailScreen.classList.remove('hidden');
    window.scrollTo(0, 0);
    vscode.postMessage({ type: 'openPost', username, code });
  }

  function backToLevel(index) {
    if (index === levels.length - 1) return;
    for (const l of levels.splice(index + 1)) {
      destroyVideosIn(l.el);
      l.el.remove();
    }
    updateBackbar();
    if (index >= 0) {
      levels[index].el.classList.remove('hidden');
      window.scrollTo(0, levels[index].scrollY);
    } else {
      detailScreen.classList.add('hidden');
      feedScreen.classList.remove('hidden');
      window.scrollTo(0, savedScrollY);
      vscode.postMessage({ type: 'closeDetail' });
    }
  }

  backBtn.addEventListener('click', () => backToLevel(levels.length - 2));
  feedBtn.addEventListener('click', () => backToLevel(-1));

  document.getElementById('detailExtBtn').addEventListener('click', () => {
    const top = levels[levels.length - 1];
    if (top) {
      vscode.postMessage({ type: 'openExternal', url: top.url });
    }
  });

  function appendReplies(level, replies, hasMore) {
    for (const rc of replies) {
      if (level.replyIds.has(rc.id)) continue;
      level.replyIds.add(rc.id);
      const el = renderChainEl(rc);
      level.body.appendChild(el);
      observeAutoImages(el);
    }
    const label = level.body.querySelector('.section-label');
    if (label) {
      const loaded = level.replyIds.size;
      label.textContent = '回覆 (已載入 ' + loaded + ' / ' + Math.max(loaded, level.replyTotal) + ')';
    }
    level.moreBtn.disabled = false;
    level.moreBtn.textContent = '載入更多回覆';
    level.moreWrap.classList.toggle('hidden', !hasMore);
  }

  let loadingMore = false;
  let loadMoreFailed = false;

  function triggerLoadMore(manual) {
    if (loadingMore) return;
    if (!manual && loadMoreFailed) return;
    if (!detailScreen.classList.contains('hidden')) return;
    if (loadMoreWrap.classList.contains('hidden')) return;
    loadingMore = true;
    loadMoreFailed = false;
    loadMoreBtn.textContent = '載入中...';
    vscode.postMessage({ type: 'loadMore' });
  }

  // Prefetch 750px ahead of reaching the bottom so scrolling feels seamless
  const loadMoreObserver = new IntersectionObserver(entries => {
    if (entries.some(e => e.isIntersecting)) {
      triggerLoadMore(false);
    }
  }, { rootMargin: '750px' });
  loadMoreObserver.observe(loadMoreWrap);

  window.addEventListener('scroll', () => {
    if (window.innerHeight + window.scrollY >= document.body.offsetHeight - 750) {
      triggerLoadMore(false);
    }
  }, { passive: true });

  document.body.addEventListener('click', e => {
    const target = e.target;
    if (!(target instanceof HTMLElement)) return;

    const importBtn = target.closest('[data-import]');
    if (importBtn) {
      vscode.postMessage({ type: 'importCookie', mode: importBtn.getAttribute('data-import') });
      return;
    }

    const extBtn = target.closest('[data-ext-url]');
    if (extBtn) {
      e.stopPropagation();
      vscode.postMessage({ type: 'openExternal', url: extBtn.getAttribute('data-ext-url') });
      return;
    }

    const copyLinkBtn = target.closest('[data-copy-link]');
    if (copyLinkBtn) {
      e.stopPropagation();
      vscode.postMessage({ type: 'copyText', text: copyLinkBtn.getAttribute('data-copy-link') });
      copyLinkBtn.textContent = '✓';
      setTimeout(() => { copyLinkBtn.textContent = '🔗'; }, 1200);
      return;
    }

    const copyPostBtn = target.closest('[data-copy-post]');
    if (copyPostBtn instanceof HTMLElement) {
      e.stopPropagation();
      const postEl = copyPostBtn.closest('.post');
      const textEl = postEl && postEl.querySelector(':scope > .text');
      if (textEl && textEl.textContent) {
        vscode.postMessage({ type: 'copyText', text: textEl.textContent });
        copyPostBtn.textContent = '✓';
        setTimeout(() => { copyPostBtn.textContent = '⧉'; }, 1200);
      }
      return;
    }

    const copyQuotedBtn = target.closest('[data-copy-quoted]');
    if (copyQuotedBtn instanceof HTMLElement) {
      e.stopPropagation();
      const qEl = copyQuotedBtn.closest('.quoted');
      const bodyEl = qEl && qEl.querySelector('.quoted-body');
      if (bodyEl && bodyEl.textContent) {
        vscode.postMessage({ type: 'copyText', text: bodyEl.textContent });
        copyQuotedBtn.textContent = '✓';
        setTimeout(() => { copyQuotedBtn.textContent = '⧉'; }, 1200);
      }
      return;
    }

    const thumbChip = target.closest('[data-load-thumb]');
    if (thumbChip instanceof HTMLButtonElement) {
      e.stopPropagation();
      mountThumbIntoGrid(
        thumbChip,
        thumbChip.getAttribute('data-load-thumb'),
        thumbChip.getAttribute('data-video-url')
      );
      return;
    }

    const videoChip = target.closest('[data-load-video]');
    if (videoChip instanceof HTMLButtonElement) {
      e.stopPropagation();
      mountVideoIntoGrid(videoChip, videoChip.getAttribute('data-load-video'));
      return;
    }

    const replaceVideoBtn = target.closest('[data-replace-with-video]');
    if (replaceVideoBtn instanceof HTMLElement) {
      e.stopPropagation();
      const vUrl = replaceVideoBtn.getAttribute('data-replace-with-video');
      const slot = replaceVideoBtn.closest('.media-slot');
      if (slot && vUrl) {
        const img = slot.querySelector('img');
        if (img) img.remove();
        replaceVideoBtn.remove();
        const video = document.createElement('video');
        video.className = 'media-video';
        video.controls = true;
        video.playsInline = true;
        video.autoplay = true;
        video.src = vUrl;
        slot.insertBefore(video, slot.firstChild);
      }
      return;
    }

    const loadAllBtn = target.closest('[data-load-all]');
    if (loadAllBtn instanceof HTMLButtonElement) {
      e.stopPropagation();
      const chipsWrap = loadAllBtn.parentElement;
      if (chipsWrap) {
        chipsWrap.querySelectorAll('button[data-load-thumb]:not(.hidden)').forEach(btn => {
          if (btn instanceof HTMLButtonElement && !btn.disabled) {
            mountThumbIntoGrid(
              btn,
              btn.getAttribute('data-load-thumb'),
              btn.getAttribute('data-video-url')
            );
          }
        });
        loadAllBtn.remove();
      }
      return;
    }

    const openEl = target.closest('[data-open-user][data-open-code]');
    if (openEl) {
      const username = openEl.getAttribute('data-open-user');
      const code = openEl.getAttribute('data-open-code');
      if (username && code) {
        openDetail(username, code);
      }
    }
  });

  let cachedFeedChains = [];
  const renderedChainIds = new Set();

  function rerenderCachedFeed() {
    if (!state.hasCookies || cachedFeedChains.length === 0) return;
    destroyVideosIn(feedList);
    feedList.innerHTML = '';
    for (const c of cachedFeedChains) {
      feedList.appendChild(renderChainEl(c));
    }
    observeAutoImages(feedList);
  }

  window.addEventListener('message', event => {
    const msg = event.data;
    if (!msg) return;

    switch (msg.type) {
      case 'state': {
        const modeChanged = state.autoLoadMedia !== msg.autoLoadMedia;
        state = { ...state, ...msg };
        updateUIState();
        if (modeChanged) {
          rerenderCachedFeed();
        }
        break;
      }
      case 'loading': {
        if (msg.target === 'feed') {
          backToLevel(-1);
          window.scrollTo(0, 0);
          onboarding.classList.add('hidden');
          destroyVideosIn(feedList);
          feedList.innerHTML = '';
          loadMoreWrap.classList.add('hidden');
          loadMoreFailed = false;
          feedStatus.className = 'status-box';
          feedStatus.textContent = '正在讀取新動態...';
        } else if (msg.target === 'more') {
          loadingMore = true;
          loadMoreBtn.textContent = '載入中...';
        }
        break;
      }
      case 'feedData': {
        loadingMore = false;
        loadMoreFailed = false;
        state.variant = msg.variant;
        updateUIState();
        loginWarning.classList.toggle('hidden', Boolean(msg.isLoggedIn));
        cachedFeedChains = [];
        renderedChainIds.clear();
        destroyVideosIn(feedList);
        feedList.innerHTML = '';
        for (const c of (msg.chains || [])) {
          if (!renderedChainIds.has(c.id)) {
            renderedChainIds.add(c.id);
            cachedFeedChains.push(c);
          }
        }
        if (cachedFeedChains.length === 0) {
          feedStatus.className = 'status-box';
          feedStatus.textContent = msg.variant === 'search'
            ? '找不到符合的貼文。'
            : '目前沒有可顯示的貼文，請確認 Cookie 是否有效。';
        } else {
          feedStatus.classList.add('hidden');
          for (const c of cachedFeedChains) {
            feedList.appendChild(renderChainEl(c));
          }
          observeAutoImages(feedList);
        }
        loadMoreBtn.textContent = '載入更多動態';
        loadMoreWrap.classList.toggle('hidden', !msg.hasNextPage);
        break;
      }
      case 'moreFeedData': {
        loadingMore = false;
        loadMoreFailed = false;
        const moreChains = msg.chains || [];
        for (const c of moreChains) {
          if (renderedChainIds.has(c.id)) continue;
          renderedChainIds.add(c.id);
          cachedFeedChains.push(c);
          const el = renderChainEl(c);
          feedList.appendChild(el);
          observeAutoImages(el);
        }
        feedStatus.classList.add('hidden');
        loadMoreBtn.textContent = '載入更多動態';
        loadMoreWrap.classList.toggle('hidden', !msg.hasNextPage);
        // Re-check if viewport still needs another batch (e.g. short text posts)
        if (msg.hasNextPage) {
          loadMoreObserver.unobserve(loadMoreWrap);
          loadMoreObserver.observe(loadMoreWrap);
        }
        break;
      }
      case 'openLink':
        openDetail(msg.username, msg.code);
        break;
      case 'postDetailData': {
        const level = findLevel(msg.code);
        if (!level) break;
        level.status.classList.add('hidden');
        const d = msg.detail || {};
        let html = '';
        if (Array.isArray(d.parents) && d.parents.length > 0) {
          html += '<div class="chain">' + d.parents.map(p => renderPostHtml(p, false)).join('') + '</div>';
        }
        if (d.target) {
          level.url = d.target.url;
          level.replyTotal = d.target.replyCount;
          html += '<div class="chain">' + renderPostHtml(d.target, true) + '</div>';
        }
        if (Array.isArray(d.continuation) && d.continuation.length > 0) {
          html += '<div class="chain">' + d.continuation.map(p => renderPostHtml(p, false)).join('') + '</div>';
        }
        const replies = d.replies || [];
        if (replies.length > 0 || d.hasMoreReplies) {
          html += '<div class="section-label"></div>';
        } else {
          html += '<div class="status-box">尚無顯示的回覆，可點右上角「↗ 原串」在瀏覽器檢視。</div>';
        }
        level.body.innerHTML = html;
        observeAutoImages(level.body);
        level.replyIds.clear();
        appendReplies(level, replies, d.hasMoreReplies);
        break;
      }
      case 'moreRepliesData': {
        const level = findLevel(msg.code);
        if (level) appendReplies(level, msg.replies, msg.hasMoreReplies);
        break;
      }
      case 'error': {
        if (msg.target === 'replies') {
          const level = findLevel(msg.code);
          if (level) {
            level.moreBtn.disabled = false;
            level.moreBtn.textContent = '載入失敗，點擊重試';
          }
          break;
        }
        loadingMore = false;
        if (msg.target === 'more') {
          loadMoreFailed = true;
          loadMoreBtn.textContent = '載入失敗，點擊重試';
        } else if (msg.target === 'detail') {
          const level = findLevel(msg.code);
          if (level) {
            level.status.className = 'error-box';
            level.status.textContent = msg.message;
          }
        } else {
          feedStatus.className = 'error-box';
          feedStatus.textContent = msg.message;
        }
        break;
      }
      case 'imageLoaded': {
        const item = pendingImages.get(msg.reqId);
        if (item) {
          pendingImages.delete(msg.reqId);
          resolvedImages.set(item.url, msg.dataUrl);
          if (item.kind === 'imgEl') {
            item.el.src = msg.dataUrl;
          } else if (item.kind === 'chip' && item.onLoad) {
            item.onLoad(msg.dataUrl);
          }
        }
        break;
      }
      case 'imageError': {
        const item = pendingImages.get(msg.reqId);
        if (item) {
          pendingImages.delete(msg.reqId);
          if (item.kind === 'chip' && item.onError) {
            item.onError();
          }
        }
        break;
      }
    }
  });

  vscode.postMessage({ type: 'ready' });
</script>
</body>
</html>`;
  }
}
