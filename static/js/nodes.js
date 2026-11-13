// Read-only inventory: use the same-origin proxy, not api()'s /api prefix.
export function initNodes() {
  const get = id => document.getElementById('nodes-' + id);
  const modal = get('modal'), trigger = get('trigger'), close = get('close');
  const refresh = get('refresh'), note = get('note'), list = get('list');
  let request = null;

  async function load() {
    request?.abort();
    const controller = new AbortController();
    request = controller;
    refresh.disabled = true;
    list.replaceChildren();
    note.setAttribute('role', 'status');
    note.textContent = 'Loading nodes…';
    try {
      const response = await fetch('/v1/nodes', {
        method: 'GET', cache: 'no-store', signal: controller.signal,
      });
      if (!response.ok) throw new Error('HTTP ' + response.status);
      const data = await response.json();
      if (data?.ok !== true || !Array.isArray(data.nodes) || data.nodes.some(node =>
        !node || typeof node.nodeId !== 'string' || !node.nodeId.trim() ||
        (node.platform != null && typeof node.platform !== 'string'))) {
        throw new Error('Invalid node list');
      }
      if (request !== controller) return;
      for (const node of data.nodes) {
        const row = document.createElement('li');
        row.className = 'settings-row';
        const name = document.createElement('strong'), os = document.createElement('span');
        name.textContent = node.nodeId;
        const platform = node.platform || 'Unknown';
        os.textContent = 'OS: ' + (new Map([['win32', 'Windows'], ['windows', 'Windows'], ['linux', 'Linux'], ['darwin', 'macOS']]).get(platform.toLowerCase()) || platform);
        row.append(name, os);
        list.append(row);
      }
      note.textContent = data.nodes.length ? '' : 'No nodes available.';
    } catch (error) {
      if (request === controller && error.name !== 'AbortError') {
        note.setAttribute('role', 'alert');
        note.textContent = 'Unable to load nodes. Try Refresh.';
      }
    } finally {
      if (request === controller) { request = null; refresh.disabled = false; }
    }
  }

  trigger.addEventListener('click', () => { modal.showModal(); close.focus(); load(); });
  refresh.addEventListener('click', load);
  close.addEventListener('click', () => modal.close());
  modal.addEventListener('click', event => { if (event.target === modal) modal.close(); });
  modal.addEventListener('cancel', event => { event.preventDefault(); modal.close(); });
  modal.addEventListener('close', () => {
    request?.abort();
    request = null;
    refresh.disabled = false;
    trigger.focus();
  });
}
