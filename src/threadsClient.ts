export interface MediaItem {
  type: 'image' | 'video';
  previewUrl: string;
  videoUrl?: string;
  width?: number;
  height?: number;
}

export interface QuotedPost {
  username: string;
  fullName: string;
  text: string;
  code?: string;
  url?: string;
  media: MediaItem[];
}

export interface ThreadPost {
  id: string;
  rawId: string;
  viewStateItemType: number;
  code: string;
  username: string;
  fullName: string;
  avatarUrl: string;
  isVerified: boolean;
  text: string;
  takenAt: number;
  likeCount: number;
  replyCount: number;
  repostCount: number;
  media: MediaItem[];
  quotedPost?: QuotedPost;
  repostedBy?: string;
  url: string;
}

export interface ThreadChain {
  id: string;
  posts: ThreadPost[];
}

export interface FeedResult {
  chains: ThreadChain[];
  hasNextPage: boolean;
  isLoggedIn: boolean;
}

export interface PostDetailResult {
  parents: ThreadPost[];
  target: ThreadPost | null;
  continuation: ThreadPost[];
  replies: ThreadChain[];
  hasMoreReplies: boolean;
}

export interface MoreRepliesResult {
  replies: ThreadChain[];
  hasMoreReplies: boolean;
}

export interface ParsedCookies {
  cookieHeader: string;
  csrfToken: string;
  hasSessionId: boolean;
  count: number;
}

interface FeedStateItem {
  id: string;
  pk: string;
  viewStateItemType: number;
}

interface PaginationSession {
  variant: 'for_you' | 'following';
  lsd: string;
  dtsg: string;
  actorId: string;
  endCursor: string | null;
  hasNextPage: boolean;
  feedSessionId: string;
  paginationSource: string;
  directQueryDocId: string;
  baseVars: Record<string, unknown>;
  jsUrls: string[];
}

interface PagedQuery {
  referer: string;
  session: PaginationSession;
  variables: Record<string, unknown>;
  cursor: string | null;
}

const USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const IG_APP_ID = '238260118697367';
// shortcut: fallback doc_ids; directQueryDocId is read from HTML and paginationDocId auto-refreshes from JS bundles on rotation
const DEFAULT_FEED_DIRECT_DOC_ID = '29340070872298659';
const DEFAULT_FEED_PAGINATION_DOC_ID = '30398783936376301';
const REPLIES_QUERY = 'BarcelonaPostPageDirectRepliesRefetchQuery';
const SEARCH_QUERY = 'BarcelonaSearchResultsRefetchableQuery';
const DEFAULT_PAGED_DOC_IDS = { [REPLIES_QUERY]: '40815288891449698', [SEARCH_QUERY]: '28980978494913160' };
const STALE_DOC_ID_RE = /PersistedQuery|document|doc_id|Unknown operation|missing_required_variable/i;

function isAllowedCookieDomain(domain?: string): boolean {
  if (!domain) return true;
  const d = domain.toLowerCase();
  return d.includes('threads.com') || d.includes('threads.net') || d.includes('instagram.com');
}

export function parseCookieInput(raw: string): ParsedCookies {
  const text = raw.trim();
  if (!text) {
    throw new Error('Cookie 內容為空');
  }

  const map = new Map<string, string>();

  if (text.startsWith('[') || text.startsWith('{')) {
    const parsed = JSON.parse(text);
    const list = Array.isArray(parsed) ? parsed : Array.isArray(parsed.cookies) ? parsed.cookies : [parsed];
    for (const item of list) {
      if (item && typeof item.name === 'string' && typeof item.value === 'string') {
        if (isAllowedCookieDomain(item.domain)) {
          map.set(item.name.trim(), item.value.trim());
        }
      }
    }
  } else if (text.includes('\t') || text.startsWith('# Netscape') || text.startsWith('# HTTP Cookie')) {
    for (const rawLine of text.split(/\r?\n/)) {
      let line = rawLine.trim();
      if (!line) continue;
      if (line.startsWith('#HttpOnly_')) {
        line = line.slice('#HttpOnly_'.length);
      } else if (line.startsWith('#')) {
        continue;
      }
      const cols = line.split('\t');
      if (cols.length >= 7 && isAllowedCookieDomain(cols[0])) {
        const name = cols[5].trim();
        const val = cols.slice(6).join('\t').trim();
        if (name) map.set(name, val);
      }
    }
  } else {
    const cleaned = text.replace(/^cookie\s*:\s*/i, '');
    for (const part of cleaned.split(';')) {
      const idx = part.indexOf('=');
      if (idx > 0) {
        const name = part.slice(0, idx).trim();
        const val = part.slice(idx + 1).trim();
        if (name) map.set(name, val);
      }
    }
  }

  if (map.size === 0) {
    throw new Error('無法辨識 Cookie 格式，請使用 Netscape cookies.txt、Cookie-Editor JSON 或 key=value 字串');
  }

  const cookieHeader = Array.from(map.entries())
    .map(([k, v]) => `${k}=${v}`)
    .join('; ');

  return {
    cookieHeader,
    csrfToken: map.get('csrftoken') || '',
    hasSessionId: Boolean(map.get('sessionid')),
    count: map.size,
  };
}

export function parsePostLink(text: string): { username: string; code: string } | null {
  const m = text.match(/\bthreads\.(?:com|net)\/(?:@([\w.]+)\/post|t)\/([\w-]+)/i);
  // /t/ links carry no username; Threads redirects any username to the real author
  return m && { username: m[1] || 'x', code: m[2] };
}

function walkJson(node: unknown, visitor: (obj: any) => void): void {
  if (!node || typeof node !== 'object') return;
  visitor(node);
  if (Array.isArray(node)) {
    for (const item of node) walkJson(item, visitor);
  } else {
    for (const key of Object.keys(node as Record<string, unknown>)) {
      walkJson((node as Record<string, unknown>)[key], visitor);
    }
  }
}

function extractSjsBlocks(html: string): any[] {
  const blocks: any[] = [];
  const re = /<script type="application\/json"[^>]*data-sjs[^>]*>([\s\S]*?)<\/script>/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(html)) !== null) {
    try {
      blocks.push(JSON.parse(m[1]));
    } catch {
      // Ignore malformed non-Relay script blocks
    }
  }
  return blocks;
}

function pickBestCandidate(candidates: any[] | undefined): { url: string; width?: number; height?: number } | null {
  if (!Array.isArray(candidates) || candidates.length === 0) return null;
  const valid = candidates.filter(c => typeof c?.url === 'string' && c.url.startsWith('https://'));
  if (valid.length === 0) return null;
  const sorted = [...valid].sort((a, b) => (a.width || 9999) - (b.width || 9999));
  const medium = sorted.find(c => (c.width || 0) >= 400) || sorted[sorted.length - 1];
  return { url: medium.url, width: medium.width, height: medium.height };
}

function pickBestVideo(versions: any[] | undefined): string | undefined {
  if (!Array.isArray(versions) || versions.length === 0) return undefined;
  const valid = versions.filter(v => typeof v?.url === 'string' && isAllowedMediaHost(v.url));
  if (valid.length === 0) return undefined;
  const sorted = [...valid].sort((a, b) => (a.width || 9999) - (b.width || 9999));
  return sorted[0].url;
}

function extractMedia(post: any): MediaItem[] {
  const items: MediaItem[] = [];
  if (Array.isArray(post.carousel_media) && post.carousel_media.length > 0) {
    for (const cm of post.carousel_media) {
      const best = pickBestCandidate(cm?.image_versions2?.candidates);
      const videoUrl = pickBestVideo(cm?.video_versions);
      if (best || videoUrl) {
        items.push({
          type: videoUrl ? 'video' : 'image',
          previewUrl: best?.url || '',
          videoUrl,
          width: best?.width,
          height: best?.height,
        });
      }
    }
    return items;
  }

  const best = pickBestCandidate(post.image_versions2?.candidates);
  const videoUrl = pickBestVideo(post.video_versions);
  if (best || videoUrl) {
    items.push({
      type: videoUrl ? 'video' : 'image',
      previewUrl: best?.url || '',
      videoUrl,
      width: best?.width,
      height: best?.height,
    });
  } else if (post.giphy_media_info?.images?.fixed_height?.url) {
    items.push({ type: 'image', previewUrl: post.giphy_media_info.images.fixed_height.url });
  }
  return items;
}

function extractPostText(post: any): string {
  if (typeof post.caption?.text === 'string' && post.caption.text.length > 0) {
    return post.caption.text;
  }
  const fragments = post.text_post_app_info?.text_fragments?.fragments;
  if (Array.isArray(fragments)) {
    return fragments.map((f: any) => f?.plaintext || '').join('');
  }
  return '';
}

export function normalizePost(rawPost: any): ThreadPost | null {
  if (!rawPost || typeof rawPost !== 'object') return null;

  let repostedBy: string | undefined;
  let actual = rawPost;
  const reposted = rawPost.text_post_app_info?.share_info?.reposted_post;
  if (reposted && typeof reposted === 'object' && reposted.user?.username) {
    repostedBy = rawPost.user?.username;
    actual = reposted;
  }

  const username = actual.user?.username;
  const code = actual.code;
  if (!username || !code) return null;

  const info = actual.text_post_app_info || {};
  const rawQuoted = info.share_info?.quoted_post || info.share_info?.quoted_attachment_post;
  let quotedPost: QuotedPost | undefined;
  if (rawQuoted && typeof rawQuoted === 'object' && rawQuoted.user?.username) {
    const qUser = rawQuoted.user.username;
    const qCode = rawQuoted.code;
    quotedPost = {
      username: qUser,
      fullName: rawQuoted.user.full_name || qUser,
      text: extractPostText(rawQuoted),
      code: qCode,
      url: qCode ? `https://www.threads.com/@${qUser}/post/${qCode}` : undefined,
      media: extractMedia(rawQuoted),
    };
  }

  const pk = String(actual.pk || actual.id || code);
  const rawId = String(rawPost.id || actual.id || pk);
  const viewStateItemType =
    typeof rawPost.view_state_item_type === 'number'
      ? rawPost.view_state_item_type
      : typeof actual.view_state_item_type === 'number'
      ? actual.view_state_item_type
      : 132;

  return {
    id: pk,
    rawId,
    viewStateItemType,
    code,
    username,
    fullName: actual.user?.full_name || username,
    avatarUrl: actual.user?.profile_pic_url || '',
    isVerified: Boolean(actual.user?.is_verified),
    text: extractPostText(actual),
    takenAt: typeof actual.taken_at === 'number' ? actual.taken_at : 0,
    likeCount: typeof actual.like_count === 'number' ? actual.like_count : 0,
    replyCount: typeof info.direct_reply_count === 'number' ? info.direct_reply_count : 0,
    repostCount:
      (typeof info.repost_count === 'number' ? info.repost_count : 0) +
      (typeof info.quote_count === 'number' ? info.quote_count : 0),
    media: extractMedia(actual),
    quotedPost,
    repostedBy,
    url: actual.permalink || `https://www.threads.com/@${username}/post/${code}`,
  };
}

function extractChainsFromNode(root: any): {
  chains: ThreadChain[];
  endCursor: string | null;
  hasNextPage: boolean;
  feedSessionId?: string;
  paginationSource?: string;
} {
  const chains: ThreadChain[] = [];
  const seenIds = new Set<string>();
  let endCursor: string | null = null;
  let hasNextPage = false;
  let feedSessionId: string | undefined;
  let paginationSource: string | undefined;

  walkJson(root, obj => {
    if (obj?.feedData && typeof obj.feedData === 'object') {
      if (typeof obj.feedData.session_id === 'string') {
        feedSessionId = obj.feedData.session_id;
      }
      if (typeof obj.feedData.pagination_source === 'string') {
        paginationSource = obj.feedData.pagination_source;
      }
    }
    if (obj?.page_info && typeof obj.page_info === 'object' && Array.isArray(obj.edges)) {
      if (typeof obj.page_info.end_cursor === 'string') {
        endCursor = obj.page_info.end_cursor;
        hasNextPage = Boolean(obj.page_info.has_next_page);
      } else if (obj.page_info.has_next_page === false) {
        hasNextPage = false;
      }
    }
    if (Array.isArray(obj?.thread_items)) {
      const posts = obj.thread_items
        .map((item: any) => normalizePost(item?.post))
        .filter((p: ThreadPost | null): p is ThreadPost => p !== null);
      if (posts.length > 0) {
        const chainId = posts[0].id;
        if (!seenIds.has(chainId)) {
          seenIds.add(chainId);
          chains.push({ id: chainId, posts });
        }
      }
    }
  });

  return { chains, endCursor, hasNextPage, feedSessionId, paginationSource };
}

export function parseFeedHtml(html: string, variant: 'for_you' | 'following'): {
  chains: ThreadChain[];
  session: PaginationSession;
  isLoggedIn: boolean;
} {
  const blocks = extractSjsBlocks(html);
  const allChains: ThreadChain[] = [];
  const seenIds = new Set<string>();
  let lsd = '';
  let dtsg = '';
  let actorId = '';
  let endCursor: string | null = null;
  let hasNextPage = false;
  let feedSessionId = '';
  let paginationSource = variant === 'following' ? 'text_post_feed_following' : 'text_post_feed_threads';
  let directQueryDocId = DEFAULT_FEED_DIRECT_DOC_ID;
  let baseVars: Record<string, unknown> = {};

  for (const block of blocks) {
    const extracted = extractChainsFromNode(block);
    for (const c of extracted.chains) {
      if (!seenIds.has(c.id)) {
        seenIds.add(c.id);
        allChains.push(c);
      }
    }
    if (extracted.endCursor) {
      endCursor = extracted.endCursor;
      hasNextPage = extracted.hasNextPage;
    }
    if (extracted.feedSessionId) feedSessionId = extracted.feedSessionId;
    if (extracted.paginationSource) paginationSource = extracted.paginationSource;

    walkJson(block, obj => {
      if (Array.isArray(obj)) {
        if ((obj[0] === 'DTSGInitialData' || obj[0] === 'DTSGInitData') && obj[2]?.token) {
          dtsg = obj[2].token;
        } else if (obj[0] === 'LSD' && obj[2]?.token) {
          lsd = obj[2].token;
        } else if (typeof obj[0] === 'string' && obj[0].includes('RelayAPIConfig') && obj[2]?.actorID) {
          actorId = String(obj[2].actorID);
        }
      } else if (obj && typeof obj === 'object') {
        if (obj.queryName === 'BarcelonaFeedDirectQuery' && obj.queryID) {
          directQueryDocId = String(obj.queryID);
        }
        const keys = Object.keys(obj);
        if (keys.some(k => k.startsWith('__relay_internal__pv__')) && keys.length > Object.keys(baseVars).length) {
          baseVars = obj;
        }
      }
    });
  }

  const unescaped = html.replace(/\\\//g, '/');
  const jsUrls = [
    ...new Set(
      [...unescaped.matchAll(/https:\/\/[^"'\s\\>]+\/rsrc\.php\/[^"'\s\\>]+\.js[^"'\s\\>]*/g)].map(m =>
        m[0].replace(/&amp;/g, '&')
      )
    ),
  ];

  const isLoggedIn = Boolean(dtsg && actorId && actorId !== '0');
  return {
    chains: allChains,
    session: {
      variant,
      lsd,
      dtsg,
      actorId,
      endCursor,
      hasNextPage,
      feedSessionId,
      paginationSource,
      directQueryDocId,
      baseVars,
      jsUrls,
    },
    isLoggedIn,
  };
}

function nextCursor(connection: any): string | null {
  const pageInfo = connection?.page_info;
  return (pageInfo?.has_next_page && pageInfo.end_cursor) || null;
}

export function parseSearchHtml(html: string): {
  chains: ThreadChain[];
  cursor: string | null;
  variables: Record<string, unknown>;
} {
  let results: any;
  let variables: Record<string, unknown> = {};
  for (const block of extractSjsBlocks(html)) {
    walkJson(block, obj => {
      if (obj?.queryName === 'BarcelonaSearchResultsQuery' && obj.variables) variables = obj.variables;
      if (obj?.result?.data?.searchResults) results = obj.result.data.searchResults;
    });
  }
  if (!Array.isArray(results?.edges)) {
    throw new Error('讀取搜尋結果失敗，請確認 Cookie 是否有效');
  }
  return { chains: extractChainsFromNode(results).chains, cursor: nextCursor(results), variables };
}

function parseDirectReplies(directReplies: any): { replies: ThreadChain[]; cursor: string | null } {
  const replies: ThreadChain[] = [];
  for (const edge of directReplies?.edges || []) {
    const postEdges = edge?.node?.posts?.edges;
    if (!Array.isArray(postEdges)) continue;
    const posts = postEdges
      .map((pe: any) => normalizePost(pe?.node))
      .filter((p: ThreadPost | null): p is ThreadPost => p !== null);
    if (posts.length > 0) replies.push({ id: posts[0].id, posts });
  }
  return { replies, cursor: nextCursor(directReplies) };
}

export function parsePostDetailHtml(
  html: string,
  targetCode: string
): PostDetailResult & { replyCursor: string | null; replyVariables: Record<string, unknown> } {
  const blocks = extractSjsBlocks(html);
  const parents: ThreadPost[] = [];
  const seenParents = new Set<string>();
  let continuation: ThreadPost[] = [];
  const replies: ThreadChain[] = [];
  const seenReplies = new Set<string>();
  const mergedMediaByCode = new Map<string, any>();
  let replyCursor: string | null = null;
  let replyVariables: Record<string, unknown> = {};

  for (const block of blocks) {
    walkJson(block, obj => {
      if (obj?.queryName === 'BarcelonaPostPageDownwardQuery' && obj.variables) {
        replyVariables = obj.variables;
      }
      const data = obj?.result?.data;
      if (!data || typeof data !== 'object') return;

      const media = data.media;
      if (media && typeof media === 'object') {
        const code = media.code || (media.id && mergedMediaByCode.get(targetCode)?.id === media.id ? targetCode : '');
        if (code) {
          const prev = mergedMediaByCode.get(code) || {};
          mergedMediaByCode.set(code, {
            ...prev,
            ...media,
            user: { ...(prev.user || {}), ...(media.user || {}) },
            text_post_app_info: { ...(prev.text_post_app_info || {}), ...(media.text_post_app_info || {}) },
          });
        }

        const upEdges = media.text_post_app_info?.containing_thread?.posts?.edges;
        if (Array.isArray(upEdges)) {
          for (const edge of upEdges) {
            const p = normalizePost(edge?.node);
            if (p && p.code !== targetCode && !seenParents.has(p.id)) {
              seenParents.add(p.id);
              parents.push(p);
            }
          }
        }

        // The author's own follow-up posts are not part of direct_replies
        // shortcut: first page only, paginate if a self_thread ever reports has_next_page
        const selfEdges = media.text_post_app_info?.self_thread?.posts?.edges;
        if (Array.isArray(selfEdges)) {
          continuation = selfEdges
            .map((edge: any) => normalizePost(edge?.node))
            .filter((p: ThreadPost | null): p is ThreadPost => p !== null);
        }

        const directReplies = media.text_post_app_info?.direct_replies;
        if (Array.isArray(directReplies?.edges)) {
          const page = parseDirectReplies(directReplies);
          replyCursor = page.cursor;
          for (const chain of page.replies) {
            if (!seenReplies.has(chain.id)) {
              seenReplies.add(chain.id);
              replies.push(chain);
            }
          }
        }
      }

      if (Array.isArray(obj?.thread_items)) {
        const chainPosts = obj.thread_items
          .map((it: any) => normalizePost(it?.post))
          .filter((p: ThreadPost | null): p is ThreadPost => p !== null);
        if (chainPosts.length > 0 && !seenReplies.has(chainPosts[0].id)) {
          const idx = chainPosts.findIndex((p: ThreadPost) => p.code === targetCode);
          if (idx >= 0) {
            for (const up of chainPosts.slice(0, idx)) {
              if (!seenParents.has(up.id)) {
                seenParents.add(up.id);
                parents.push(up);
              }
            }
            const existing = mergedMediaByCode.get(targetCode);
            if (!existing?.user?.username) {
              mergedMediaByCode.set(targetCode, obj.thread_items[idx].post);
            }
          } else {
            seenReplies.add(chainPosts[0].id);
            replies.push({ id: chainPosts[0].id, posts: chainPosts });
          }
        }
      }
    });
  }

  const target = normalizePost(mergedMediaByCode.get(targetCode)) || null;
  return { parents, target, continuation, replies, hasMoreReplies: replyCursor !== null, replyCursor, replyVariables };
}

function isAllowedMediaHost(rawUrl: string): boolean {
  try {
    const u = new URL(rawUrl);
    if (u.protocol !== 'https:') return false;
    const h = u.hostname.toLowerCase();
    return (
      h.endsWith('.cdninstagram.com') ||
      h.endsWith('.fbcdn.net') ||
      h === 'scontent.cdninstagram.com' ||
      h.endsWith('.threads.com')
    );
  } catch {
    return false;
  }
}

export class ThreadsClient {
  private cookies: ParsedCookies | null = null;
  private session: PaginationSession | null = null;
  private paginationDocId = DEFAULT_FEED_PAGINATION_DOC_ID;
  private pagedDocIds: Record<string, string> = { ...DEFAULT_PAGED_DOC_IDS };
  private searchPage: PagedQuery | null = null;
  private searchSeq = 0;
  private replyPages = new Map<string, PagedQuery>();
  private pendingSeenPks = new Set<string>();
  private loadedThreads: FeedStateItem[][] = [];
  private lastRequestTimeMs = 0;
  private imageCache = new Map<string, string>();
  private readonly maxImageCache = 150;

  public setCookieInput(raw: string): ParsedCookies {
    this.cookies = parseCookieInput(raw);
    this.session = null;
    this.replyPages.clear();
    this.searchPage = null;
    this.pendingSeenPks.clear();
    this.loadedThreads = [];
    return this.cookies;
  }

  public clearCookies(): void {
    this.cookies = null;
    this.session = null;
    this.replyPages.clear();
    this.searchPage = null;
    this.pendingSeenPks.clear();
    this.loadedThreads = [];
  }

  public hasCookies(): boolean {
    return this.cookies !== null;
  }

  private recordLoadedChains(chains: ThreadChain[]): void {
    for (const chain of chains) {
      const items: FeedStateItem[] = [];
      for (const p of chain.posts) {
        if (/^\d+$/.test(p.id)) {
          this.pendingSeenPks.add(p.id);
        }
        items.push({
          id: p.rawId,
          pk: p.id,
          viewStateItemType: p.viewStateItemType,
        });
      }
      if (items.length > 0) {
        this.loadedThreads.push(items);
      }
    }
    if (this.loadedThreads.length > 80) {
      this.loadedThreads = this.loadedThreads.slice(-80);
    }
  }

  private flushFeedViewInfo(): string {
    const list = Array.from(this.pendingSeenPks).map(pk => ({
      media_id: pk,
      media_pct: 1,
      time_info: { 10: 2500, 25: 2500, 50: 2500, 75: 2500 },
      version: 24,
    }));
    this.pendingSeenPks.clear();
    return JSON.stringify(list);
  }

  private buildFeedState(isHeadLoad: boolean, variant: 'for_you' | 'following'): string {
    const reqTime = this.lastRequestTimeMs || Date.now();
    this.lastRequestTimeMs = Date.now();

    if (isHeadLoad && variant === 'following') {
      return JSON.stringify({
        last_n_items: [],
        last_request_time_ms: reqTime,
        num_organic_items: 0,
        num_organic_thread_items: 0,
        num_total_items: 0,
        num_total_thread_items: 0,
        position_sensitive_items: [],
      });
    }

    const recent = this.loadedThreads.slice(-10);
    const totalThreadItems = this.loadedThreads.reduce((sum, items) => sum + items.length, 0);
    return JSON.stringify({
      last_n_items: recent.map(items => ({
        thread_items: items.map(it => ({
          post: { id: it.id, view_state_item_type: it.viewStateItemType },
        })),
      })),
      last_request_time_ms: reqTime,
      num_organic_items: isHeadLoad ? 0 : this.loadedThreads.length,
      num_organic_thread_items: isHeadLoad ? 0 : totalThreadItems,
      num_total_items: isHeadLoad ? 0 : this.loadedThreads.length,
      num_total_thread_items: isHeadLoad ? 0 : totalThreadItems,
      position_sensitive_items: [],
    });
  }

  private getDocumentHeaders(): Record<string, string> {
    if (!this.cookies) {
      throw new Error('尚未設定 Cookie');
    }
    return {
      Cookie: this.cookies.cookieHeader,
      'User-Agent': USER_AGENT,
      Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
      'Accept-Language': 'zh-TW,zh;q=0.9,en;q=0.8',
      'Sec-Fetch-Dest': 'document',
      'Sec-Fetch-Mode': 'navigate',
      'Sec-Fetch-Site': 'none',
    };
  }

  public async fetchFeed(variant: 'for_you' | 'following'): Promise<FeedResult> {
    // Fast pull-to-refresh via GraphQL if session is already initialized:
    // flushes seen post impressions (feed_view_info) so Meta serves brand-new posts!
    if (this.session && this.session.dtsg && this.session.lsd && this.loadedThreads.length > 0) {
      try {
        return await this.refreshViaGraphql(variant);
      } catch {
        // Fallback to full HTML bootstrap if tokens expired
      }
    }

    const path = variant === 'following' ? '/following' : '/';
    const res = await fetch(`https://www.threads.com${path}`, {
      headers: this.getDocumentHeaders(),
      redirect: 'follow',
    });
    if (!res.ok) {
      throw new Error(`Threads 回應錯誤 (HTTP ${res.status})`);
    }
    const html = await res.text();
    const parsed = parseFeedHtml(html, variant);
    this.session = parsed.session;
    this.loadedThreads = [];
    this.lastRequestTimeMs = Date.now();
    this.recordLoadedChains(parsed.chains);

    let chains = [...parsed.chains];
    // Cold-start SSR only embeds ~4 chains; fetch one extra page right away
    if (chains.length <= 5 && this.session.hasNextPage && this.session.lsd) {
      try {
        const more = await this.fetchMoreFeed();
        const existing = new Set(chains.map(c => c.id));
        for (const c of more.chains) {
          if (!existing.has(c.id)) {
            existing.add(c.id);
            chains.push(c);
          }
        }
      } catch {
        // Keep initial SSR chains if extra page fails
      }
    }

    return {
      chains,
      hasNextPage: Boolean(this.session?.hasNextPage && this.session?.endCursor),
      isLoggedIn: parsed.isLoggedIn,
    };
  }

  private async refreshViaGraphql(variant: 'for_you' | 'following'): Promise<FeedResult> {
    const s = this.session!;
    s.variant = variant;
    s.paginationSource = variant === 'following' ? 'text_post_feed_following' : 'text_post_feed_threads';

    const headState = this.buildFeedState(true, variant);
    const viewInfo = this.flushFeedViewInfo();
    this.loadedThreads = [];

    const vars = {
      ...s.baseVars,
      variant,
      data: {
        feed_state: headState,
        feed_view_info: viewInfo,
        pagination_source: s.paginationSource,
        reason: 'pull_to_refresh',
      },
    };

    let res = await this.postGraphql(s.directQueryDocId, 'BarcelonaFeedDirectQuery', vars);
    if (res.needsDocIdRefresh) {
      const discovered = await this.discoverDocId(s.jsUrls, 'BarcelonaFeedDirectQuery');
      if (discovered && discovered !== s.directQueryDocId) {
        s.directQueryDocId = discovered;
        res = await this.postGraphql(s.directQueryDocId, 'BarcelonaFeedDirectQuery', vars);
      }
    }

    if (res.chains.length === 0 && !res.endCursor) {
      throw new Error('Refresh returned empty feed');
    }

    if (res.endCursor) s.endCursor = res.endCursor;
    s.hasNextPage = Boolean(res.hasNextPage && s.endCursor);
    if (res.feedSessionId) s.feedSessionId = res.feedSessionId;
    if (res.paginationSource) s.paginationSource = res.paginationSource;
    this.recordLoadedChains(res.chains);

    const chains = [...res.chains];
    if (chains.length <= 5 && s.hasNextPage) {
      try {
        const more = await this.fetchMoreFeed();
        const existing = new Set(chains.map(c => c.id));
        for (const c of more.chains) {
          if (!existing.has(c.id)) {
            existing.add(c.id);
            chains.push(c);
          }
        }
      } catch {
        // Keep head chains
      }
    }

    return {
      chains,
      hasNextPage: Boolean(s.hasNextPage && s.endCursor),
      isLoggedIn: Boolean(s.dtsg),
    };
  }

  public async fetchMoreFeed(): Promise<FeedResult> {
    if (!this.cookies || !this.session || !this.session.endCursor) {
      return { chains: [], hasNextPage: false, isLoggedIn: Boolean(this.session?.dtsg) };
    }

    const collected: ThreadChain[] = [];
    const seen = new Set<string>();

    // Step up to 2 cursors if a batch happens to contain only filtered suggested-user cards
    for (let attempt = 0; attempt < 2; attempt++) {
      if (!this.session.endCursor) break;

      let result = await this.queryPagination(this.paginationDocId);
      if (result.needsDocIdRefresh) {
        const discovered = await this.discoverDocId(
          this.session.jsUrls,
          'BarcelonaFeedPaginationDirectQuery'
        );
        if (discovered && discovered !== this.paginationDocId) {
          this.paginationDocId = discovered;
          result = await this.queryPagination(this.paginationDocId);
        }
      }

      if (result.transientError) {
        if (collected.length > 0) break;
        throw new Error('載入更多動態暫時失敗，請點擊重試');
      }

      if (result.endCursor) {
        this.session.endCursor = result.endCursor;
      }
      this.session.hasNextPage = Boolean(result.hasNextPage && this.session.endCursor);
      if (result.feedSessionId) this.session.feedSessionId = result.feedSessionId;
      if (result.paginationSource) this.session.paginationSource = result.paginationSource;

      this.recordLoadedChains(result.chains);
      for (const c of result.chains) {
        if (!seen.has(c.id)) {
          seen.add(c.id);
          collected.push(c);
        }
      }

      if (collected.length > 0 || !this.session.hasNextPage) {
        break;
      }
    }

    return {
      chains: collected,
      hasNextPage: this.session.hasNextPage,
      isLoggedIn: Boolean(this.session.dtsg),
    };
  }

  private async queryPagination(docId: string): Promise<{
    chains: ThreadChain[];
    endCursor: string | null;
    hasNextPage: boolean;
    feedSessionId?: string;
    paginationSource?: string;
    needsDocIdRefresh: boolean;
    transientError: boolean;
  }> {
    const s = this.session!;
    const vars = {
      ...s.baseVars,
      variant: s.variant,
      after: s.endCursor,
      before: null,
      first: 10,
      last: null,
      data: {
        feed_state: this.buildFeedState(false, s.variant),
        feed_view_info: this.flushFeedViewInfo(),
        pagination_source: s.paginationSource,
        reason: 'pagination',
        ...(s.feedSessionId ? { session_id: s.feedSessionId } : {}),
      },
    };

    return this.postGraphql(docId, 'BarcelonaFeedPaginationDirectQuery', vars);
  }

  private sendGraphql(
    s: PaginationSession,
    referer: string,
    docId: string,
    friendlyName: string,
    variables: Record<string, unknown>
  ): Promise<Response> {
    const body = new URLSearchParams({
      av: s.actorId || '0',
      __user: '0',
      __a: '1',
      fb_dtsg: s.dtsg,
      lsd: s.lsd,
      fb_api_req_friendly_name: friendlyName,
      variables: JSON.stringify(variables),
      doc_id: docId,
    });
    return fetch('https://www.threads.com/api/graphql/', {
      method: 'POST',
      headers: {
        Cookie: this.cookies!.cookieHeader,
        'User-Agent': USER_AGENT,
        'Content-Type': 'application/x-www-form-urlencoded',
        'X-FB-LSD': s.lsd,
        'X-CSRFToken': this.cookies!.csrfToken,
        'X-IG-App-ID': IG_APP_ID,
        'X-FB-Friendly-Name': friendlyName,
        'Sec-Fetch-Dest': 'empty',
        'Sec-Fetch-Mode': 'cors',
        'Sec-Fetch-Site': 'same-origin',
        Origin: 'https://www.threads.com',
        Referer: referer,
      },
      body: body.toString(),
    });
  }

  private async postGraphql(
    docId: string,
    friendlyName: string,
    variables: Record<string, unknown>
  ): Promise<{
    chains: ThreadChain[];
    endCursor: string | null;
    hasNextPage: boolean;
    feedSessionId?: string;
    paginationSource?: string;
    needsDocIdRefresh: boolean;
    transientError: boolean;
  }> {
    const s = this.session!;
    const refererPath = s.variant === 'following' ? '/following' : '/';
    let res: Response;
    try {
      res = await this.sendGraphql(s, `https://www.threads.com${refererPath}`, docId, friendlyName, variables);
    } catch {
      return {
        chains: [],
        endCursor: null,
        hasNextPage: true,
        needsDocIdRefresh: false,
        transientError: true,
      };
    }

    if (!res.ok) {
      return {
        chains: [],
        endCursor: null,
        hasNextPage: true,
        needsDocIdRefresh: res.status === 400,
        transientError: res.status !== 400,
      };
    }

    const raw = (await res.text()).replace(/^for\s*\(;;\);/, '').trim();
    const lines = raw.split(/\r?\n/).filter(Boolean);

    const allChains: ThreadChain[] = [];
    const seen = new Set<string>();
    let endCursor: string | null = null;
    let hasNextPage = false;
    let feedSessionId: string | undefined;
    let paginationSource: string | undefined;
    let needsDocIdRefresh = false;
    let transientError = false;

    for (const line of lines) {
      try {
        const json = JSON.parse(line);
        if (json?.__ar === 1 && json?.error) {
          transientError = true;
          continue;
        }
        const extracted = extractChainsFromNode(json);
        for (const c of extracted.chains) {
          if (!seen.has(c.id)) {
            seen.add(c.id);
            allChains.push(c);
          }
        }
        if (extracted.endCursor) {
          endCursor = extracted.endCursor;
          hasNextPage = extracted.hasNextPage;
        }
        if (extracted.feedSessionId) feedSessionId = extracted.feedSessionId;
        if (extracted.paginationSource) paginationSource = extracted.paginationSource;

        if (Array.isArray(json?.errors) && !json?.data) {
          const msg = json.errors.map((e: any) => String(e?.message || '')).join(' ');
          if (STALE_DOC_ID_RE.test(msg)) {
            needsDocIdRefresh = true;
          } else {
            transientError = true;
          }
        }
      } catch {
        transientError = true;
      }
    }

    return {
      chains: allChains,
      endCursor,
      hasNextPage,
      feedSessionId,
      paginationSource,
      needsDocIdRefresh,
      transientError: transientError && allChains.length === 0 && !endCursor,
    };
  }

  private async discoverDocId(jsUrls: string[], opName: string): Promise<string | null> {
    const escapedOp = opName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const re = new RegExp(`__d\\("${escapedOp}_threadsRelayOperation"[\\s\\S]{0,120}?exports="(\\d+)"`);
    const batchSize = 30;
    for (let i = 0; i < jsUrls.length; i += batchSize) {
      const slice = jsUrls.slice(i, i + batchSize);
      const found = await Promise.all(
        slice.map(async u => {
          try {
            const js = await (await fetch(u)).text();
            const m = js.match(re);
            return m ? m[1] : null;
          } catch {
            return null;
          }
        })
      );
      const hit = found.find(Boolean);
      if (hit) return hit;
    }
    return null;
  }

  public async fetchPostDetail(username: string, code: string): Promise<PostDetailResult> {
    if (!/^[\w.]+$/.test(username) || !/^[\w-]+$/.test(code)) {
      throw new Error('無效的貼文參數');
    }
    const url = `https://www.threads.com/@${username}/post/${code}`;
    const res = await fetch(url, {
      headers: this.getDocumentHeaders(),
      redirect: 'follow',
    });
    if (!res.ok) {
      throw new Error(`讀取貼文失敗 (HTTP ${res.status})`);
    }
    const html = await res.text();
    const { replyCursor, replyVariables, ...detail } = parsePostDetailHtml(html, code);
    if (!detail.target) {
      throw new Error('找不到這則貼文，可能已刪除、不公開，或 Cookie 已失效');
    }
    this.replyPages.set(code, {
      referer: url,
      session: parseFeedHtml(html, 'for_you').session,
      variables: replyVariables,
      cursor: replyCursor,
    });
    return detail;
  }

  public clearReplyPages(): void {
    this.replyPages.clear();
  }

  public async fetchMoreReplies(code: string): Promise<MoreRepliesResult> {
    const page = this.replyPages.get(code);
    if (!this.cookies || !page?.cursor) {
      return { replies: [], hasMoreReplies: false };
    }

    const directReplies = await this.fetchNextPage(
      page,
      REPLIES_QUERY,
      data => data?.media?.text_post_app_info?.direct_replies
    );
    return { replies: parseDirectReplies(directReplies).replies, hasMoreReplies: page.cursor !== null };
  }

  public async search(query: string, recent = false): Promise<FeedResult> {
    this.searchPage = null;
    const seq = ++this.searchSeq;
    const url = `https://www.threads.com/search?q=${encodeURIComponent(query)}${recent ? '&filter=recent' : ''}`;
    const res = await fetch(url, { headers: this.getDocumentHeaders(), redirect: 'follow' });
    if (!res.ok) {
      throw new Error(`搜尋失敗 (HTTP ${res.status})`);
    }
    const html = await res.text();
    const { chains, cursor, variables } = parseSearchHtml(html);
    const { session, isLoggedIn } = parseFeedHtml(html, 'for_you');
    // A slower, older search must not replace the cursor of the current one
    if (seq === this.searchSeq) {
      this.searchPage = { referer: url, session, variables, cursor };
    }
    return { chains, hasNextPage: cursor !== null, isLoggedIn };
  }

  public async fetchMoreSearch(): Promise<FeedResult> {
    const page = this.searchPage;
    if (!this.cookies || !page?.cursor) {
      return { chains: [], hasNextPage: false, isLoggedIn: Boolean(page?.session.dtsg) };
    }
    const results = await this.fetchNextPage(page, SEARCH_QUERY, data => data?.searchResults);
    return {
      chains: extractChainsFromNode(results).chains,
      hasNextPage: page.cursor !== null,
      isLoggedIn: Boolean(page.session.dtsg),
    };
  }

  /** Returns the next connection ({ edges, page_info }) and advances page.cursor. */
  private async fetchNextPage(page: PagedQuery, opName: string, pick: (data: any) => any): Promise<any> {
    let connection = await this.queryPage(page, opName, pick);
    if (connection === 'stale') {
      const discovered = await this.discoverDocId(page.session.jsUrls, opName);
      if (discovered && discovered !== this.pagedDocIds[opName]) {
        this.pagedDocIds[opName] = discovered;
        connection = await this.queryPage(page, opName, pick);
      }
    }
    if (!Array.isArray(connection?.edges)) {
      throw new Error('載入更多失敗，請點擊重試');
    }
    page.cursor = nextCursor(connection);
    return connection;
  }

  private async queryPage(page: PagedQuery, opName: string, pick: (data: any) => any): Promise<any> {
    const res = await this.sendGraphql(page.session, page.referer, this.pagedDocIds[opName], opName, {
      ...page.variables,
      first: 10,
      after: page.cursor,
    });
    if (res.status === 400) return 'stale';
    if (!res.ok) return null;

    const raw = (await res.text()).replace(/^for\s*\(;;\);/, '').trim();
    const json = JSON.parse(raw.split(/\r?\n/)[0]);
    const connection = pick(json?.data);
    if (!connection && STALE_DOC_ID_RE.test(JSON.stringify(json?.errors || ''))) return 'stale';
    return connection;
  }

  public async fetchImageDataUrl(url: string): Promise<string> {
    if (!isAllowedMediaHost(url)) {
      throw new Error('不允許載入非 Threads/IG CDN 網域的圖片');
    }
    const cached = this.imageCache.get(url);
    if (cached) {
      this.imageCache.delete(url);
      this.imageCache.set(url, cached);
      return cached;
    }

    const res = await fetch(url, {
      headers: {
        'User-Agent': USER_AGENT,
        Accept: 'image/avif,image/webp,image/apng,image/*,*/*;q=0.8',
      },
    });
    if (!res.ok) {
      throw new Error(`圖片載入失敗 (${res.status})`);
    }
    const contentType = res.headers.get('content-type') || 'image/jpeg';
    if (!contentType.startsWith('image/')) {
      throw new Error('回傳內容並非圖片');
    }
    const buf = Buffer.from(await res.arrayBuffer());
    const dataUrl = `data:${contentType};base64,${buf.toString('base64')}`;

    if (this.imageCache.size >= this.maxImageCache) {
      const oldestKey = this.imageCache.keys().next().value;
      if (oldestKey) this.imageCache.delete(oldestKey);
    }
    this.imageCache.set(url, dataUrl);
    return dataUrl;
  }
}
