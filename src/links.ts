import { deletingPathExtension, isImageFilename } from './core/contentType.ts';
import { escapeHTML } from './core/html.ts';

/** How a link is written into a document of a given language. */
export type LinkStyle = 'markdown' | 'html' | 'plain';

const MARKDOWN_LANGUAGES = new Set(['markdown', 'mdx', 'quarto', 'rmd']);
const HTML_LANGUAGES = new Set(['html', 'vue', 'svelte', 'astro', 'php', 'erb', 'handlebars', 'razor']);

export function linkStyleFor(languageId: string): LinkStyle {
  if (MARKDOWN_LANGUAGES.has(languageId)) return 'markdown';
  if (HTML_LANGUAGES.has(languageId)) return 'html';
  return 'plain';
}

/** Text for a Markdown link or image label: brackets and backslashes escaped, one line. */
export function markdownLabel(text: string): string {
  return text
    .replace(/[\r\n]+/g, ' ')
    .replace(/([\\[\]])/g, '\\$1')
    .trim();
}

/** A URL as a Markdown link target: wrapped in <> when it has spaces or parentheses. */
export function markdownTarget(url: string): string {
  return /[\s()<>]/.test(url) ? `<${url.replace(/[<>]/g, (c) => encodeURIComponent(c))}>` : url;
}

/**
 * The link for an uploaded file: images are embedded (`![name](url)` or
 * `<img>`), anything else is a link named after the file, and in other
 * languages it's just the URL.
 */
export function formatLink(style: LinkStyle, url: string, filename: string): string {
  const image = isImageFilename(filename);
  switch (style) {
    case 'markdown': {
      const label = markdownLabel(image ? deletingPathExtension(filename) : filename);
      return `${image ? '!' : ''}[${label}](${markdownTarget(url)})`;
    }
    case 'html':
      return image
        ? `<img src="${escapeHTML(url)}" alt="${escapeHTML(deletingPathExtension(filename))}">`
        : `<a href="${escapeHTML(url)}">${escapeHTML(filename)}</a>`;
    case 'plain':
      return url;
  }
}

/** Several links: one per line, or side by side for bare URLs in code. */
export function joinLinks(style: LinkStyle, links: string[]): string {
  return links.join(style === 'plain' ? ' ' : '\n');
}

/**
 * The name a pasted image gets when the clipboard has no file name (a
 * screenshot): "image.png" becomes "Pasted image 2026-11-26 143012.png".
 */
export function pastedName(name: string, date: Date = new Date()): string {
  const generic = /^(image|blob|clipboard)?(\.[a-z0-9]+)?$/i.test(name);
  if (!generic) return name;
  const extension = /\.[a-z0-9]+$/i.exec(name)?.[0] ?? '.png';
  const pad = (n: number) => String(n).padStart(2, '0');
  const stamp = `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`;
  return `Pasted image ${stamp}${extension.toLowerCase()}`;
}

/** The name a shared selection goes up as: "main.ts" becomes "main.ts.txt", so it opens as text in a browser. */
export function snippetName(documentName: string): string {
  const base = documentName.split(/[\\/]/).pop() || 'snippet';
  return /\.(txt|md)$/i.test(base) ? base : `${base}.txt`;
}
