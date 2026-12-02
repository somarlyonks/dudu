import { PipelineError } from '../types.js';
import { parseExplicitAbsoluteDate } from './normalize.js';

export interface SiteRuleResult {
  title: string;
  author?: string;
  siteName?: string;
  publishedTime?: string;
  contentElement: Element;
}

export function trySiteRuleExtract(doc: Document, finalUrl: string): SiteRuleResult | null {
  let host = '';
  try {
    host = new URL(finalUrl).hostname.toLowerCase();
  } catch {
    return null;
  }

  if (host === 'mp.weixin.qq.com' || host.endsWith('.mp.weixin.qq.com')) {
    return extractWeChatArticle(doc);
  }

  return null;
}

function extractWeChatArticle(doc: Document): SiteRuleResult | null {
  const bodyText = (doc.body?.textContent || '').replace(/\s+/g, ' ').trim();

  const contentEl = doc.querySelector('#js_content');
  if (!contentEl) {
    if (/该内容已被发布者删除|此内容因违规无法查看|该公众号已迁移|内容已被删除|此内容发送失败无法查看/i.test(bodyText)) {
      throw new PipelineError('empty-content', 'WeChat article deleted or unavailable (soft 404)');
    }
    return null;
  }

  const title =
    (doc.querySelector('#activity-name')?.textContent || '').replace(/\s+/g, ' ').trim() ||
    (doc.querySelector('meta[property="og:title"]')?.getAttribute('content') || '').trim() ||
    (doc.title || '').trim();

  const author =
    (doc.querySelector('#js_author_name')?.textContent || '').replace(/\s+/g, ' ').trim() ||
    (doc.querySelector('meta[name="author"]')?.getAttribute('content') || '').trim() ||
    undefined;

  const accountName = (doc.querySelector('#js_name')?.textContent || '').replace(/\s+/g, ' ').trim();
  const siteName = accountName ? `${accountName} (微信公众号)` : '微信公众号';

  const rawPubTime =
    (doc.querySelector('#publish_time')?.textContent || '').trim() ||
    (doc.querySelector('meta[property="article:published_time"]')?.getAttribute('content') || '').trim();
  const publishedTime = parseExplicitAbsoluteDate(rawPubTime);

  const cloned = contentEl.cloneNode(true) as Element;

  for (const img of cloned.querySelectorAll('img')) {
    const src = (img.getAttribute('src') || '').trim();
    const dataSrc = (img.getAttribute('data-src') || '').trim();
    if (!src.startsWith('data:image/') && dataSrc.startsWith('data:image/')) {
      img.setAttribute('src', dataSrc);
    }
  }

  return {
    title,
    author: author || accountName || undefined,
    siteName,
    publishedTime,
    contentElement: cloned,
  };
}
