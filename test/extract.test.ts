import assert from 'node:assert/strict';
import test from 'node:test';
import { detectTextLanguage, extractArticleFromSnapshot } from '../src/extract/index.js';
import {
  normalizeBodyHref,
  parseAuthorMetadata,
  parseExplicitAbsoluteDate,
  pickQuotedTitleSegment,
  resolveCanonicalUrl,
  stripSiteNameFromTitle,
} from '../src/extract/normalize.js';
import { PipelineError } from '../src/types.js';

const TINY_PNG_DATA_URI =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2dIAAAAASUVORK5CYII=';

test('URL canonicalization and tracking parameter stripping', () => {
  assert.equal(
    resolveCanonicalUrl(
      'https://example.com/post?utm_source=twitter&id=42&fbclid=xyz#section-1',
      'https://example.com/post?id=42&utm_medium=social#top'
    ),
    'https://example.com/post?id=42'
  );

  assert.equal(
    resolveCanonicalUrl('https://example.com/a?utm_campaign=1', 'https://other.org/hijack'),
    'https://example.com/a'
  );

  assert.equal(normalizeBodyHref('#fn-1', 'https://example.com/p'), '#fn-1');
  assert.equal(normalizeBodyHref('mailto:hi@example.com', 'https://example.com/p'), 'mailto:hi@example.com');
  assert.equal(normalizeBodyHref('/rel?utm_source=x&q=1', 'https://example.com/p'), 'https://example.com/rel?q=1');
  assert.equal(normalizeBodyHref('javascript:alert(1)', 'https://example.com/p'), null);
  assert.equal(normalizeBodyHref('data:text/html,<script>alert(1)</script>', 'https://example.com/p'), null);
});

test('publisher site-name wrappers are stripped from titles but real subtitles survive', () => {
  const cases: Array<[string, string, string, string]> = [
    ['Microservices - Wikipedia', 'en.wikipedia.org', 'https://en.wikipedia.org/wiki/Microservices', 'Microservices'],
    ['Overview | Kubernetes', 'Kubernetes', 'https://kubernetes.io/docs/concepts/overview/', 'Overview'],
    ['GitHub - nodejs/node: Node.js', 'GitHub', 'https://github.com/nodejs/node', 'nodejs/node: Node.js'],
    ['Docs - Foo | Kubernetes', 'Kubernetes', 'https://kubernetes.io/docs/', 'Docs - Foo'],
    [
      '一些关于开发的杂谈话题 - 中大型 AI 项目工程治理（上）',
      'OneVcat',
      'https://onevcat.com/2026/12/post/',
      '一些关于开发的杂谈话题 - 中大型 AI 项目工程治理（上）',
    ],
    [
      'Freehand: The Bitter Lesson Comes to Agent Harnesses',
      'Freehand',
      'https://microsoft.github.io/FreeHand/',
      'Freehand: The Bitter Lesson Comes to Agent Harnesses',
    ],
    ['Wikipedia', 'Wikipedia', 'https://en.wikipedia.org/wiki/Wikipedia', 'Wikipedia'],
  ];

  for (const [raw, siteName, url, expected] of cases) {
    assert.equal(stripSiteNameFromTitle(raw, siteName, url), expected, `${raw} @ ${url}`);
  }
});

test('parseExplicitAbsoluteDate rejects relative dates and parses explicit dates', () => {
  assert.equal(parseExplicitAbsoluteDate('3天前'), undefined);
  assert.equal(parseExplicitAbsoluteDate('2 hours ago'), undefined);
  assert.equal(parseExplicitAbsoluteDate('昨天'), undefined);
  assert.equal(parseExplicitAbsoluteDate('2025-11-08T10:30:00Z'), '2025-11-08');
  assert.equal(parseExplicitAbsoluteDate('2025年3月5日'), '2025-03-05');
  assert.equal(parseExplicitAbsoluteDate('1700000000'), '2023-11-14');
});

test('WeChat adapter extracts metadata, body, inlined images, and detects soft-404', () => {
  const wxHtml = `<!DOCTYPE html>
<html lang="en">
<head>
  <title>Ignored Head Title</title>
</head>
<body>
  <h1 id="activity-name">深入理解分布式共识算法</h1>
  <a id="js_name">架构师笔记</a>
  <em id="publish_time">2025-08-15</em>
  <div id="js_content">
    <p>${'分布式系统中的共识算法需要在网络分区与节点故障条件下依然保持数据强一致性，这是现代存储引擎的核心基础。'.repeat(4)}</p>
    <p><img src="${TINY_PNG_DATA_URI}" data-src="https://mmbiz.qpic.cn/foo" alt="共识流程图"></p>
    <p><a href="javascript:void(0)" onclick="evil()">恶意脚本链接</a>与<a href="https://example.com/ref?utm_source=wx&amp;k=1">参考资料</a></p>
  </div>
</body>
</html>`;

  const article = extractArticleFromSnapshot(wxHtml, {
    finalUrl: 'https://mp.weixin.qq.com/s/test123?chksm=abc&scene=21',
  });

  assert.equal(article.title, '深入理解分布式共识算法');
  assert.equal(article.siteName, '架构师笔记 (微信公众号)');
  assert.equal(article.publishedTime, '2025-08-15');
  assert.equal(article.canonicalUrl, 'https://mp.weixin.qq.com/s/test123');
  assert.equal(article.lang, 'zh-CN');
  assert.ok(article.bodyHtml.includes('data:image/png;base64,'));
  assert.ok(!article.bodyHtml.includes('javascript:'));
  assert.ok(!article.bodyHtml.includes('onclick'));
  assert.ok(article.bodyHtml.includes('https://example.com/ref?k=1'));
  assert.ok(!article.bodyHtml.includes('utm_source'));

  const deletedWx = `<!DOCTYPE html><html><head><title>微信</title></head><body><div class="weui-msg">该内容已被发布者删除</div></body></html>`;
  assert.throws(
    () => extractArticleFromSnapshot(deletedWx, { finalUrl: 'https://mp.weixin.qq.com/s/deleted' }),
    (err: unknown) => err instanceof PipelineError && err.code === 'empty-content'
  );
});

test('quoted post titles are unwrapped only when an attribution names the site', () => {
  const xSite = 'X (formerly Twitter)';
  const xUrl = 'https://x.com/eladgil/status/2133665154470683001';

  assert.equal(
    pickQuotedTitleSegment('X 上的 Elad Gil：“AI 10X acceleration in 2027” / X', xSite, xUrl),
    'AI 10X acceleration in 2027'
  );
  assert.equal(
    pickQuotedTitleSegment('Addy Osmani on X: "Good writing, with or without an agent" / X', xSite, xUrl),
    'Good writing, with or without an agent'
  );
  assert.equal(
    pickQuotedTitleSegment('Medium: “A very long post title indeed”', 'Medium', 'https://medium.com/p/1'),
    'A very long post title indeed'
  );

  // Ordinary titles that merely contain quotes must survive untouched.
  const untouched = [
    ['Notes: "The Art of War" reading list', 'Personal Blog', 'https://blog.example.com/a'],
    ['He said "no" and left - Blog', 'Blog', 'https://blog.example.com/b'],
    ['"Standalone quoted title" - Example', 'Example', 'https://example.com/c'],
  ];
  for (const [raw, siteName, url] of untouched) {
    assert.equal(pickQuotedTitleSegment(raw, siteName, url), raw, raw);
  }
});

test('author metadata resolves profile URLs and handles instead of leaking URLs', () => {
  assert.deepEqual(parseAuthorMetadata('https://x.com/eladgil'), { handle: 'eladgil' });
  assert.deepEqual(parseAuthorMetadata('@addyosmani'), { handle: 'addyosmani' });
  assert.deepEqual(parseAuthorMetadata('https://medium.com/@jane'), { handle: 'jane' });
  assert.deepEqual(parseAuthorMetadata('王巍 (onevcat)'), { name: '王巍 (onevcat)' });
  assert.equal(parseAuthorMetadata(''), null);

  const xTitle = 'X 上的 Elad Gil：“AI 10X acceleration in 2027” / X';
  const xHtml = `<!DOCTYPE html>
<html>
<head>
  <title>${xTitle}</title>
  <meta property="og:title" content="${xTitle}">
  <meta property="og:site_name" content="X (formerly Twitter)">
  <meta property="article:author" content="https://x.com/eladgil">
  <meta name="twitter:creator" content="@eladgil">
  <meta property="article:published_time" content="2026-12-17T20:46:29.000Z">
</head>
<body>
  <article>
    <p>${'Everything continues to accelerate in AI. We are in a period of deep turbulence in tech where nothing seems certain. '.repeat(4)}</p>
  </article>
</body>
</html>`;

  const article = extractArticleFromSnapshot(xHtml, {
    finalUrl: 'https://x.com/eladgil/status/2133665154470683001?s=12',
  });
  assert.equal(article.title, 'AI 10X acceleration in 2027');
  assert.equal(article.author, '@eladgil');
  assert.equal(article.publishedTime, '2026-12-17');
  assert.equal(article.canonicalUrl, 'https://x.com/eladgil/status/2133665154470683001');
});

test('Generic extraction normalizes code line-number tables, layout tables, SVG XSS, media placeholders, and noscript images', () => {
  const html = `<!DOCTYPE html>
<html>
<head>
  <title>Engineering Deep Dive</title>
  <meta name="author" content="Ada Lovelace">
  <meta property="og:site_name" content="Tech Blog">
  <meta property="article:published_time" content="2025-09-01T12:00:00Z">
</head>
<body>
  <article>
    <h1>Engineering Deep Dive</h1>
    <p>${'Software architecture benefits enormously from deterministic pipelines and strict isolation boundaries between untrusted inputs and local storage. '.repeat(4)}</p>
    <h1>Section Heading Should Become H2</h1>
    <table>
      <tr>
        <td class="gutter"><pre>1\n2\n3</pre></td>
        <td class="code"><pre><code>const a = 1;\nconst b = 2;\nconsole.log(a + b);</code></pre></td>
      </tr>
    </table>
    <table>
      <tr><td>Single column layout paragraph that should be unwrapped cleanly without a table wrapper.</td></tr>
    </table>
    <svg viewBox="0 0 100 100" onload="alert(1)">
      <script>alert(2)</script>
      <foreignObject><div>bad</div></foreignObject>
      <use href="https://evil.example/sprite.svg#x"></use>
      <path d="M0 0 L10 10" onclick="alert(3)"></path>
    </svg>
    <iframe src="https://video.example.com/embed/42?utm_source=test"></iframe>
    <img src="https://unloaded.example/pic.jpg" alt="Missing photo">
    <noscript><img src="${TINY_PNG_DATA_URI}" alt="Recovered from noscript"></noscript>
    <form action="https://evil.example/steal"><input type="text"><button>Send</button></form>
  </article>
</body>
</html>`;

  const article = extractArticleFromSnapshot(html, { finalUrl: 'https://blog.example.com/deep-dive' });
  assert.equal(article.lang, 'en');
  assert.equal(article.author, 'Ada Lovelace');
  assert.equal(article.publishedTime, '2025-09-01');

  assert.ok(!/<h1\b/i.test(article.bodyHtml));
  assert.ok(/<h2>Section Heading Should Become H2<\/h2>/.test(article.bodyHtml));

  assert.ok(article.bodyHtml.includes('<pre><code>const a = 1;'));
  assert.ok(!/<table\b/i.test(article.bodyHtml));

  assert.ok(article.bodyHtml.includes('<svg'));
  assert.ok(article.bodyHtml.includes('<path d="M0 0 L10 10"'));
  assert.ok(!/foreignObject|onload|onclick|<script|evil\.example\/sprite/i.test(article.bodyHtml));

  assert.ok(article.bodyHtml.includes('https://video.example.com/embed/42'));
  assert.ok(!/<iframe/i.test(article.bodyHtml));

  assert.ok(article.bodyHtml.includes('[图片: Missing photo]'));
  assert.ok(article.bodyHtml.includes('Recovered from noscript'));

  assert.ok(!/<form|<input|<button/i.test(article.bodyHtml));
});

test('detectTextLanguage classifies CJK and English accurately', () => {
  assert.equal(detectTextLanguage('这是一段纯中文测试文章内容，用来验证语言检测是否准确。').lang, 'zh-CN');
  assert.equal(detectTextLanguage('This is an English technical blog article with plenty of words.').lang, 'en');
});
