import * as assert from 'assert';
import * as fs from 'fs';
import * as path from 'path';
import { ThreadsClient, parseCookieInput, parsePostDetailHtml, parsePostLink, parseSearchHtml } from './threadsClient';

async function run(): Promise<void> {
  // 1. Unit checks for all 3 cookie formats
  const jsonParsed = parseCookieInput(
    JSON.stringify([
      { name: 'sessionid', value: 'abc123', domain: '.threads.com' },
      { name: 'csrftoken', value: 'csrf999', domain: '.threads.com' },
      { name: 'evil', value: 'skipme', domain: '.example.com' },
    ])
  );
  assert.strictEqual(jsonParsed.hasSessionId, true);
  assert.strictEqual(jsonParsed.csrfToken, 'csrf999');
  assert.strictEqual(jsonParsed.count, 2);
  assert.ok(!jsonParsed.cookieHeader.includes('evil'));

  const netscapeParsed = parseCookieInput(
    [
      '# Netscape HTTP Cookie File',
      '#HttpOnly_.threads.com\tTRUE\t/\tTRUE\t1900000000\tsessionid\txyz789',
      '.threads.com\tTRUE\t/\tTRUE\t1900000000\tcsrftoken\ttok456',
    ].join('\n')
  );
  assert.strictEqual(netscapeParsed.hasSessionId, true);
  assert.strictEqual(netscapeParsed.csrfToken, 'tok456');

  const rawParsed = parseCookieInput('Cookie: sessionid=s1; csrftoken=c1');
  assert.strictEqual(rawParsed.hasSessionId, true);
  assert.strictEqual(rawParsed.csrfToken, 'c1');

  // 2. Security boundary check: reject SSRF / non-CDN hosts in image proxy
  const client = new ThreadsClient();
  await assert.rejects(() => client.fetchImageDataUrl('http://127.0.0.1:8080/test.png'));
  await assert.rejects(() => client.fetchImageDataUrl('https://evil.example.com/a.jpg'));

  console.log('[PASS] Cookie 3-format parser & SSRF boundary checks');

  // Post detail keeps the replies cursor, not the cursor of a nested reply chain
  const post = (code: string) => ({ node: { pk: code, code, user: { username: 'u' } } });
  const detailHtml = (hasNext: boolean) =>
    `<script type="application/json" data-sjs>${JSON.stringify([
      { queryName: 'BarcelonaPostPageDownwardQuery', variables: { postID: '1' } },
      {
        result: {
          data: {
            media: {
              ...post('T').node,
              text_post_app_info: {
                self_thread: { posts: { edges: [post('T2')] } },
                direct_replies: {
                  edges: [{ node: { posts: { edges: [post('R')], page_info: { end_cursor: 'nested', has_next_page: true } } } }],
                  page_info: { end_cursor: 'next', has_next_page: hasNext },
                },
              },
            },
          },
        },
      },
    ])}</script>`;
  const paged = parsePostDetailHtml(detailHtml(true), 'T');
  assert.strictEqual(paged.replies.length, 1);
  assert.deepStrictEqual(paged.continuation.map(p => p.code), ['T2']);
  assert.strictEqual(paged.replyCursor, 'next');
  assert.deepStrictEqual(paged.replyVariables, { postID: '1' });
  assert.strictEqual(parsePostDetailHtml(detailHtml(false), 'T').hasMoreReplies, false);

  // Pasted post links
  const link = { username: 'a.b_1', code: 'DhT-t3vEyaH' };
  assert.deepStrictEqual(parsePostLink('https://www.threads.com/@a.b_1/post/DhT-t3vEyaH?xmt=abc'), link);
  assert.deepStrictEqual(parsePostLink('看這個 threads.net/@a.b_1/post/DhT-t3vEyaH/media'), link);
  assert.strictEqual(parsePostLink('https://www.threads.com/t/DhT-t3vEyaH')?.code, link.code);
  assert.strictEqual(parsePostLink('https://www.threads.com/@a.b_1'), null);
  assert.strictEqual(parsePostLink('https://example.com/@a.b_1/post/DhT-t3vEyaH'), null);

  // Search results keep their own cursor and query variables
  const searchHtml = (data: unknown) =>
    `<script type="application/json" data-sjs>${JSON.stringify([
      { queryName: 'BarcelonaSearchResultsQuery', variables: { query: 'q' } },
      { result: { data } },
    ])}</script>`;
  const found = parseSearchHtml(
    searchHtml({
      searchResults: {
        edges: [{ node: { thread: { thread_items: [{ post: post('S').node }] } } }],
        page_info: { end_cursor: 'c2', has_next_page: true },
      },
    })
  );
  assert.deepStrictEqual(found.chains.map(c => c.id), ['S']);
  assert.strictEqual(found.cursor, 'c2');
  assert.deepStrictEqual(found.variables, { query: 'q' });
  assert.throws(() => parseSearchHtml(searchHtml({ viewer: null })));

  // 3. Optional live check if www.threads.com_cookies.txt is present
  const localCookiePath = path.resolve(__dirname, '..', 'www.threads.com_cookies.txt');
  if (fs.existsSync(localCookiePath)) {
    const raw = fs.readFileSync(localCookiePath, 'utf8');
    const info = client.setCookieInput(raw);
    assert.strictEqual(info.hasSessionId, true, 'Local cookie file should contain sessionid');

    const feed = await client.fetchFeed('for_you');
    assert.strictEqual(feed.isLoggedIn, true, 'Should be logged in');
    assert.ok(feed.chains.length >= 5, `Expected >= 5 chains with auto-pagination, got ${feed.chains.length}`);

    const more = await client.fetchMoreFeed();
    assert.ok(more.chains.length >= 3, `Expected >= 3 paginated chains, got ${more.chains.length}`);

    const refreshed = await client.fetchFeed('for_you');
    assert.ok(refreshed.chains.length >= 4, 'Refresh should return chains');
    const firstCodes = new Set(feed.chains.map(c => c.posts[0].code));
    const freshCount = refreshed.chains.filter(c => !firstCodes.has(c.posts[0].code)).length;
    assert.ok(freshCount > 0, 'Refresh with feed_view_info should yield fresh unseen posts');

    const firstPost = feed.chains[0].posts[0];
    assert.ok(firstPost.username && firstPost.code, 'Post should have username & code');

    const detail = await client.fetchPostDetail(firstPost.username, firstPost.code);
    assert.ok(detail.target !== null, 'Post detail should resolve target post');

    const busiest = feed.chains.flatMap(c => c.posts).sort((a, b) => b.replyCount - a.replyCount)[0];
    const busy = await client.fetchPostDetail(busiest.username, busiest.code);
    if (busy.hasMoreReplies) {
      // Opening another post must not lose this post's cursor
      await client.fetchPostDetail(firstPost.username, firstPost.code);
      // A stale doc_id must recover through discovery
      (client as any).pagedDocIds.BarcelonaPostPageDirectRepliesRefetchQuery = '1';
      const moreReplies = await client.fetchMoreReplies(busiest.code);
      const firstIds = new Set(busy.replies.map(r => r.id));
      const added = moreReplies.replies.filter(r => !firstIds.has(r.id)).length;
      assert.ok(added > 0, 'Reply pagination should yield new replies');
      console.log(`[PASS] Reply pagination: ${busy.replies.length} + ${added} of ${busiest.replyCount}`);
    }

    if (firstPost.avatarUrl) {
      const dataUrl = await client.fetchImageDataUrl(firstPost.avatarUrl);
      assert.ok(dataUrl.startsWith('data:image/'), 'Avatar proxy should return data:image/*');
    }

    console.log(
      `[PASS] Live check: initial=${feed.chains.length}, nextPage=${more.chains.length}, refreshed=${refreshed.chains.length} (fresh=${freshCount}), detailReplies=${detail.replies.length}`
    );
  }
}

async function runLiveSearch(): Promise<void> {
  const cookiePath = path.resolve(__dirname, '..', 'www.threads.com_cookies.txt');
  if (!fs.existsSync(cookiePath)) return;
  const client = new ThreadsClient();
  client.setCookieInput(fs.readFileSync(cookiePath, 'utf8'));

  // Of two overlapping searches, the later one owns pagination, whichever answers first
  const [, recent] = await Promise.all([client.search('貓貓'), client.search('貓貓', true)]);
  assert.strictEqual((client as any).searchPage.variables.recent, 1, 'Recent search should own the cursor');
  const recentMore = await client.fetchMoreSearch();
  const recentIds = recent.chains.map(c => c.id);
  assert.ok(recentMore.chains.some(c => !recentIds.includes(c.id)), 'Recent search should paginate');
  const medianAge = (chains: typeof recent.chains) =>
    chains.map(c => Date.now() / 1000 - c.posts[0].takenAt).sort((a, b) => a - b)[chains.length >> 1];

  const first = await client.search('貓貓');
  assert.ok(medianAge(recent.chains) < medianAge(first.chains), 'Recent results should be newer than top results');
  assert.ok(first.chains.length > 0 && first.hasNextPage, 'Search should return a first page');
  const second = await client.fetchMoreSearch();
  // A stale doc_id must recover through discovery
  (client as any).pagedDocIds.BarcelonaSearchResultsRefetchableQuery = '1';
  const third = await client.fetchMoreSearch();
  const ids = [first, second, third].map(r => r.chains.map(c => c.id));
  assert.ok(ids[1].some(id => !ids[0].includes(id)), 'Second search page should yield new posts');
  assert.ok(ids[2].some(id => !ids[0].includes(id) && !ids[1].includes(id)), 'Third search page should yield new posts');
  console.log(`[PASS] Live search: ${ids.map(i => i.length).join(' + ')}`);
}

Promise.all([run(), runLiveSearch()]).catch(err => {
  console.error('[FAIL]', err);
  process.exit(1);
});
