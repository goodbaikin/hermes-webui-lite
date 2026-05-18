// ============================================================================
// API LAYER
// ============================================================================
import { showConnectionError, hideConnectionError } from 'utils';
import { state } from 'store';

const API = '/api';

export async function api(method, path, body) {
  const opts = { method, headers: {} };
  if (body && typeof body === 'object') {
    opts.headers['Content-Type'] = 'application/json';
    opts.body = JSON.stringify(body);
  } else if (body) {
    opts.body = body;
  }
  try {
    const t0 = performance.now();
    const r = await fetch(API + path, opts);
    const t1 = performance.now();
    if (!r.ok) {
      showConnectionError('API Serverエラー (HTTP ' + r.status + ')');
      const text = await r.text();
      throw new Error(text || r.statusText);
    }
    hideConnectionError();
    const text = await r.text();
    const t2 = performance.now();
    const json = text ? JSON.parse(text) : null;
    const t3 = performance.now();
    if (t3 - t0 > 1000) {
      console.log('[API] Slow: ' + path + ', total=' + Math.round(t3-t0) + 'ms, fetch=' + Math.round(t1-t0) + 'ms, text=' + Math.round(t2-t1) + 'ms, json=' + Math.round(t3-t2) + 'ms, size=' + text.length);
    }
    return json;
  } catch (err) {
    if (err.name === 'TypeError') {
      showConnectionError();
    }
    throw err;
  }
}

export async function uploadFile(file) {
  const form = new FormData();
  form.append('file', file);
  try {
    const r = await fetch('/upload', { method: 'POST', body: form });
    if (!r.ok) {
      showConnectionError('アップロードに失敗しました (HTTP ' + r.status + ')');
      throw new Error('Upload failed: HTTP ' + r.status);
    }
    hideConnectionError();
    return r.json();
  } catch (err) {
    if (err.name === 'TypeError') {
      showConnectionError();
    }
    throw err;
  }
}
