// ============================================================================
// UTILS
// ============================================================================
export const $ = (id) => document.getElementById(id);
const ESCAPE_HTML_MAP = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&#039;'
};

export function escapeHtml(t) {
  if (t == null) return '';
  return String(t).replace(/[&<>"']/g, function(m) {
    return ESCAPE_HTML_MAP[m];
  });
}

export function debounce(fn, ms) {
  let timer;
  return function(...args) {
    clearTimeout(timer);
    timer = setTimeout(() => fn.apply(this, args), ms);
  };
}

export function showConnectionError(msg) {
  const el = document.getElementById('connection-error');
  if (!el) return;
  const span = el.querySelector('span');
  if (span) span.textContent = msg || 'API Serverに接続できません';
  el.style.display = 'flex';
}

export function hideConnectionError() {
  const el = document.getElementById('connection-error');
  if (el) el.style.display = 'none';
}

// Unified markdown formatter
export function formatMarkdown(text) {
  if (typeof marked === 'undefined' || !marked.parse) {
    return escapeHtml(text).split(String.fromCharCode(10)).join('<br>');
  }
  // Treat raw HTML in chat as text so an unclosed tag cannot swallow later turns.
  const renderer = new marked.Renderer();
  renderer.html = ({ text }) => escapeHtml(text);
  let html = marked.parse(text, { breaks: false, gfm: true, async: false, renderer });
  // Only fix empty paragraphs
  html = html.replace(/<p><\/p>/g, '<br>');
  return html;
}

export function applyHighlight(root) {
  if (typeof hljs === 'undefined') return;
  const blocks = root.querySelectorAll('pre code:not([data-highlighted])');
  blocks.forEach(block => {
    hljs.highlightElement(block);
    block.setAttribute('data-highlighted', 'yes');
  });
}
