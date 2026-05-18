// ============================================================================
// DEBUG — Console error catcher for Safari/iPad remote debugging
// ============================================================================
// Add this script to index.html before app.js to capture errors
(function() {
  const errors = [];
  
  window.addEventListener('error', function(e) {
    errors.push({
      type: 'error',
      message: e.message,
      filename: e.filename,
      lineno: e.lineno,
      colno: e.colno,
      stack: e.error && e.error.stack ? e.error.stack : 'no stack',
      timestamp: new Date().toISOString()
    });
    // Also try to show on screen for visibility
    showDebugOverlay();
  });

  window.addEventListener('unhandledrejection', function(e) {
    errors.push({
      type: 'unhandledrejection',
      message: e.reason && e.reason.message ? e.reason.message : String(e.reason),
      stack: e.reason && e.reason.stack ? e.reason.stack : 'no stack',
      timestamp: new Date().toISOString()
    });
    showDebugOverlay();
  });

  function showDebugOverlay() {
    let el = document.getElementById('debug-error-overlay');
    if (!el) {
      el = document.createElement('div');
      el.id = 'debug-error-overlay';
      el.style.cssText = 'position:fixed;top:0;left:0;right:0;background:#ff4444;color:white;padding:10px;z-index:99999;font-size:12px;max-height:200px;overflow:auto;white-space:pre-wrap;word-break:break-all;';
      document.body.appendChild(el);
    }
    el.textContent = errors.map(e => `[${e.type}] ${e.message} (${e.filename || ''}:${e.lineno || ''})\n${e.stack || ''}`).join('\n---\n');
  }

  // Expose for manual checking
  window.__getErrors = function() { return errors; };
  window.__clearErrors = function() { errors.length = 0; };
})();
