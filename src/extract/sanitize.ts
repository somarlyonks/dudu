import { normalizeBodyHref } from './normalize.js';

const ALLOWED_HTML_TAGS = new Set([
  'p',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
  'blockquote',
  'ul',
  'ol',
  'li',
  'dl',
  'dt',
  'dd',
  'pre',
  'code',
  'table',
  'thead',
  'tbody',
  'tfoot',
  'tr',
  'th',
  'td',
  'caption',
  'figure',
  'figcaption',
  'hr',
  'br',
  'a',
  'strong',
  'b',
  'em',
  'i',
  'u',
  's',
  'del',
  'ins',
  'mark',
  'sub',
  'sup',
  'kbd',
  'samp',
  'var',
  'abbr',
  'cite',
  'q',
  'small',
  'span',
  'div',
  'section',
  'article',
  'img',
  'svg',
]);

const DROP_ENTIRELY_TAGS = new Set([
  'script',
  'style',
  'noscript',
  'template',
  'form',
  'input',
  'button',
  'select',
  'option',
  'textarea',
  'fieldset',
  'legend',
  'link',
  'meta',
  'base',
  'head',
  'title',
  'canvas',
  'map',
  'area',
]);

const MEDIA_PLACEHOLDER_TAGS = new Set(['video', 'audio', 'iframe', 'embed', 'object']);

const ALLOWED_SVG_TAGS = new Set([
  'svg',
  'g',
  'path',
  'rect',
  'circle',
  'ellipse',
  'line',
  'polyline',
  'polygon',
  'text',
  'tspan',
  'defs',
  'symbol',
  'use',
  'clippath',
  'mask',
  'lineargradient',
  'radialgradient',
  'stop',
  'title',
  'desc',
]);

const ALLOWED_SVG_ATTRS = new Set([
  'viewbox',
  'width',
  'height',
  'xmlns',
  'fill',
  'stroke',
  'stroke-width',
  'stroke-linecap',
  'stroke-linejoin',
  'stroke-dasharray',
  'stroke-opacity',
  'fill-opacity',
  'fill-rule',
  'opacity',
  'd',
  'x',
  'y',
  'x1',
  'y1',
  'x2',
  'y2',
  'cx',
  'cy',
  'r',
  'rx',
  'ry',
  'points',
  'transform',
  'text-anchor',
  'font-size',
  'font-family',
  'font-weight',
  'font-style',
  'dx',
  'dy',
  'id',
  'href',
  'xlink:href',
  'offset',
  'stop-color',
  'stop-opacity',
  'preserveaspectratio',
  'role',
  'aria-label',
]);

function isSafeFragmentId(val: string): boolean {
  return /^[a-zA-Z0-9_.:-]{1,128}$/.test(val);
}

function collectReferencedAnchorIds(root: Element): Set<string> {
  const ids = new Set<string>();
  for (const a of root.querySelectorAll('a[href^="#"]')) {
    const href = a.getAttribute('href') || '';
    const id = href.slice(1).trim();
    if (id) ids.add(id);
  }
  return ids;
}

function extractMediaSourceUrl(el: Element, baseUrl: string): string | null {
  const candidates = [
    el.getAttribute('src'),
    el.getAttribute('data'),
    el.getAttribute('data-src'),
    el.querySelector('source[src]')?.getAttribute('src'),
  ];
  for (const c of candidates) {
    const normalized = normalizeBodyHref(c ?? null, baseUrl);
    if (normalized && (normalized.startsWith('http://') || normalized.startsWith('https://'))) {
      return normalized;
    }
  }
  return null;
}

function sanitizeSvgElement(el: Element): void {
  const children = Array.from(el.children);
  for (const child of children) {
    const tag = child.tagName.toLowerCase();
    if (tag === 'script' || tag === 'foreignobject' || tag === 'style' || !ALLOWED_SVG_TAGS.has(tag)) {
      child.remove();
      continue;
    }
    sanitizeSvgElement(child);
  }

  for (const attr of Array.from(el.attributes)) {
    const name = attr.name.toLowerCase();
    const val = attr.value.trim();
    if (name.startsWith('on') || !ALLOWED_SVG_ATTRS.has(name)) {
      el.removeAttribute(attr.name);
      continue;
    }
    if (name === 'href' || name === 'xlink:href') {
      if (!val.startsWith('#')) {
        el.removeAttribute(attr.name);
      }
      continue;
    }
    if (/url\s*\(\s*['"]?\s*(?!#)/i.test(val) || /javascript:/i.test(val)) {
      el.removeAttribute(attr.name);
    }
  }
}

function createTextPlaceholder(doc: Document, label: string, url: string | null): Element {
  const p = doc.createElement('p');
  p.textContent = `[${label}`;
  if (url) {
    p.appendChild(doc.createTextNode(': '));
    const a = doc.createElement('a');
    a.setAttribute('href', url);
    a.textContent = url;
    p.appendChild(a);
  }
  p.appendChild(doc.createTextNode(']'));
  return p;
}

export function sanitizeArticleDom(root: Element, baseUrl: string): void {
  const doc = root.ownerDocument;
  const referencedIds = collectReferencedAnchorIds(root);

  const walk = (node: Node): void => {
    const children = Array.from(node.childNodes);
    for (const child of children) {
      if (child.nodeType === 8) {
        child.parentNode?.removeChild(child);
        continue;
      }
      if (child.nodeType !== 1) continue;

      const el = child as Element;
      const tag = el.tagName.toLowerCase();

      if (DROP_ENTIRELY_TAGS.has(tag)) {
        el.remove();
        continue;
      }

      if (MEDIA_PLACEHOLDER_TAGS.has(tag)) {
        const mediaUrl = extractMediaSourceUrl(el, baseUrl);
        const labelMap: Record<string, string> = {
          video: '视频',
          audio: '音频',
          iframe: '嵌入内容',
          embed: '嵌入内容',
          object: '嵌入内容',
        };
        if (mediaUrl) {
          el.replaceWith(createTextPlaceholder(doc, labelMap[tag] || '媒体', mediaUrl));
        } else {
          el.remove();
        }
        continue;
      }

      if (tag === 'svg') {
        sanitizeSvgElement(el);
        if (!el.innerHTML.trim()) {
          el.remove();
        }
        continue;
      }

      if (tag === 'h1') {
        const h2 = doc.createElement('h2');
        while (el.firstChild) h2.appendChild(el.firstChild);
        const id = el.getAttribute('id');
        if (id && referencedIds.has(id) && isSafeFragmentId(id)) {
          h2.setAttribute('id', id);
        }
        el.replaceWith(h2);
        walk(h2);
        continue;
      }

      if (!ALLOWED_HTML_TAGS.has(tag)) {
        walk(el);
        const frag = doc.createDocumentFragment();
        while (el.firstChild) frag.appendChild(el.firstChild);
        el.replaceWith(frag);
        continue;
      }

      if (tag === 'img') {
        const src = (el.getAttribute('src') || '').trim();
        const alt = (el.getAttribute('alt') || '').replace(/\s+/g, ' ').trim();
        if (!/^data:image\//i.test(src)) {
          if (alt && alt.length >= 2) {
            const p = doc.createElement('p');
            p.textContent = `[图片: ${alt}]`;
            el.replaceWith(p);
          } else {
            el.remove();
          }
          continue;
        }
        for (const attr of Array.from(el.attributes)) {
          const n = attr.name.toLowerCase();
          if (n !== 'src' && n !== 'alt') {
            el.removeAttribute(attr.name);
          }
        }
        if (!el.hasAttribute('alt')) {
          el.setAttribute('alt', '');
        }
        continue;
      }

      if (tag === 'a') {
        const normalizedHref = normalizeBodyHref(el.getAttribute('href'), baseUrl);
        walk(el);
        if (!normalizedHref) {
          const frag = doc.createDocumentFragment();
          while (el.firstChild) frag.appendChild(el.firstChild);
          el.replaceWith(frag);
          continue;
        }
        const id = el.getAttribute('id');
        for (const attr of Array.from(el.attributes)) {
          el.removeAttribute(attr.name);
        }
        el.setAttribute('href', normalizedHref);
        if (id && referencedIds.has(id) && isSafeFragmentId(id)) {
          el.setAttribute('id', id);
        }
        continue;
      }

      const keptId = el.getAttribute('id');
      const keptColspan = tag === 'td' || tag === 'th' ? el.getAttribute('colspan') : null;
      const keptRowspan = tag === 'td' || tag === 'th' ? el.getAttribute('rowspan') : null;
      const keptTitle = tag === 'abbr' ? el.getAttribute('title') : null;
      const keptStart = tag === 'ol' ? el.getAttribute('start') : null;

      for (const attr of Array.from(el.attributes)) {
        el.removeAttribute(attr.name);
      }

      if (keptId && referencedIds.has(keptId) && isSafeFragmentId(keptId)) {
        el.setAttribute('id', keptId);
      }
      if (keptColspan && /^\d+$/.test(keptColspan) && Number(keptColspan) > 1 && Number(keptColspan) <= 50) {
        el.setAttribute('colspan', keptColspan);
      }
      if (keptRowspan && /^\d+$/.test(keptRowspan) && Number(keptRowspan) > 1 && Number(keptRowspan) <= 50) {
        el.setAttribute('rowspan', keptRowspan);
      }
      if (keptTitle) {
        el.setAttribute('title', keptTitle);
      }
      if (keptStart && /^\d+$/.test(keptStart)) {
        el.setAttribute('start', keptStart);
      }

      walk(el);
    }
  };

  walk(root);
}
