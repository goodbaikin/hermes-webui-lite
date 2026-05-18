// ============================================================================
// DEBUG — Module error catcher for Safari/iPad
// ============================================================================
// Place this BEFORE app.js in index.html
// Catches module loading errors and syntax errors

window.__moduleErrors = [];

// Catch syntax errors and runtime errors
window.addEventListener('error', function(e) {
  window.__moduleErrors.push({
    type: 'error',
    message: e.message,
    filename: e.filename,
    lineno: e.lineno,
    colno: e.colno,
    stack: e.error && e.error.stack ? e.error.stack : 'no stack',
    timestamp: new Date().toISOString()
  });
  showErrorOverlay();
  return false;
});

// Catch unhandled promise rejections (module import failures)
window.addEventListener('unhandledrejection', function(e) {
  window.__moduleErrors.push({
    type: 'unhandledrejection',
    message: e.reason && e.reason.message ? e.reason.message : String(e.reason),
    stack: e.reason && e.reason.stack ? e.reason.stack : 'no stack',
    timestamp: new Date().toISOString()
  });
  showErrorOverlay();
});

// Also hook into console.error to catch logged errors
const origConsoleError = console.error;
console.error = function(...args) {
  const stack = new Error().stack;
  window.__moduleErrors.push({
    type: 'console.error',
    message: args.map(a => typeof a === 'object' ? JSON.stringify(a) : String(a)).join(' '),
    stack: stack,
    timestamp: new Date().toISOString()
  });
  showErrorOverlay();
  origConsoleError.apply(console, args);
};

function showErrorOverlay() {
  let el = document.getElementById('debug-module-error-overlay');
  if (!el) {
    el = document.createElement('div');
    el.id = 'debug-module-error-overlay';
    el.style.cssText = 'position:fixed;top:0;left:0;right:0;background:#ff4444;color:white;padding:10px;z-index:99999;font-size:12px;max-height:300px;overflow:auto;white-space:pre-wrap;word-break:break-all;';
    document.body.appendChild(el);
  }
  el.textContent = window.__moduleErrors.map(e => 
    `[${e.type}] ${e.message}\n${e.filename || ''}:${e.lineno || ''}\n${e.stack || ''}`
  ).join('\n---\n');
}

// Expose for manual checking
window.__getModuleErrors = function() { return window.__moduleErrors; };
window.__clearModuleErrors = function() { window.__moduleErrors.length = 0; };
