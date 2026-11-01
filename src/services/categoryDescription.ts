import sanitizeHtml from 'sanitize-html';

export class InvalidCategoryDescription extends Error {
  readonly status = 400;
}

// Category descriptions are public content. Retain the editor's formatting while
// rejecting executable markup, embedded resources, arbitrary CSS and unsafe URLs.
export function normalizeCategoryDescription(value: unknown): string {
  if (value === null || value === undefined) return '';
  if (typeof value !== 'string') throw new InvalidCategoryDescription('Category description must be text.');
  if (value.length > 50000) throw new InvalidCategoryDescription('Category description must contain at most 50,000 characters.');
  const html = sanitizeHtml(value, {
    allowedTags: ['p', 'div', 'br', 'strong', 'b', 'em', 'i', 'u', 's', 'strike', 'h1', 'h2', 'h3', 'ul', 'ol', 'li', 'blockquote', 'a', 'span'],
    allowedAttributes: { '*': ['style'], a: ['href', 'title', 'target', 'rel', 'style'] },
    allowedStyles: { '*': {
      'text-align': [/^(left|center|right|justify)$/],
      'font-weight': [/^(bold|normal|[1-9]00)$/],
      'font-style': [/^(italic|normal)$/],
      'text-decoration': [/^(underline|line-through|underline line-through)$/]
    } },
    allowedSchemes: ['http', 'https', 'mailto', 'tel'],
    allowProtocolRelative: false,
    transformTags: { a: (_tag, attributes) => ({ tagName: 'a', attribs: { ...attributes, target: '_blank', rel: 'noopener noreferrer' } }) }
  }).trim();
  return sanitizeHtml(html, { allowedTags: [], allowedAttributes: {} }).replace(/&nbsp;/g, ' ').trim() ? html : '';
}
