// Run: node --experimental-vm-modules scripts/test_stream_replay.cjs
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const sockets = [], timers = new Map(), writes = [];
const state = { streamingSessions: new Set(['A']) };
class Socket {
  static OPEN = 1; static CONNECTING = 0;
  constructor(url) { this.url = url; this.readyState = 0; sockets.push(this); }
  close() { this.readyState = 3; }
  send(data) { writes.push(JSON.parse(data)); }
}
const context = vm.createContext({ console, WebSocket: Socket, state,
  location: { protocol: 'http:', host: 'test', hash: '#A' }, history: { replaceState() {} },
  document: { dispatchEvent() {} }, CustomEvent: class {},
  XMLHttpRequest: class { open() {} setRequestHeader() {} send(data) { writes.push(JSON.parse(data)); } },
  setTimeout: fn => { const id = Symbol(); timers.set(id, fn); return id; }, clearTimeout: id => timers.delete(id),
});
const store = new vm.SyntheticModule(['state'], function() { this.setExport('state', state); }, { context });
(async () => {
  const mod = new vm.SourceTextModule(fs.readFileSync(__dirname + '/../static/js/stream.js', 'utf8'), { context });
  await mod.link(() => store); await mod.evaluate();
  const { streamManager } = mod.namespace;
  let text = '';
  const client = streamManager.startStream('A', null, null, { onChunk: d => { text += d; } }, 0);
  assert.match(sockets[0].url, /\?since=0$/); // Zero is a valid replay cursor, not a fresh chat.
  assert.equal(writes.length, 0); // A viewer must not mutate server streaming state.
  const frame = (socket, offset, delta) => socket.onmessage({ data: JSON.stringify({ event: 'assistant.delta', data: { delta }, offset }) });
  frame(sockets[0], 0, 'a'); frame(sockets[0], 0, 'a');
  assert.equal(text, 'a');
  sockets[0].onclose({});
  const retry = [...timers.values()][0]; timers.clear(); retry();
  assert.match(sockets[1].url, /\?since=1$/);
  frame(sockets[1], 0, 'a'); frame(sockets[1], 1, 'b');
  frame(sockets[0], 2, 'old');
  assert.equal(text, 'ab', 'reconnect must not repeat the last fragment or accept stale sockets');
  assert.equal(client.lastOffset, 2);
  streamManager.disconnect('A');
  frame(sockets[1], 2, 'stale');
  assert.equal(text, 'ab'); assert.equal(writes.length, 0);

  // A message that never reached the server: retries start a fresh run, then the text goes back, once.
  let unsent = 0;
  const send = () => streamManager.startStream('A', 'hello', [], { onUnsent: () => { unsent++; } });
  const retryAll = () => { const jobs = [...timers.values()]; timers.clear(); jobs.forEach(fn => fn()); };
  send();
  sockets.at(-1).onclose({}); retryAll();
  assert.doesNotMatch(sockets.at(-1).url, /since/, 'no replay of the previous run');
  sockets.at(-1).onopen(); // back in time: sent, nothing to return
  assert.deepEqual(writes, [{ type: 'chat', message: 'hello' }]);
  streamManager.disconnect('A');
  assert.equal(unsent, 0);
  send();
  for (let i = 0; i < 6; i++) { sockets.at(-1).onclose({}); retryAll(); }
  assert.equal(unsent, 1, 'given up');
  send(); streamManager.abortStream('A');
  assert.equal(unsent, 2, 'stopped before it was sent');
  console.log('PASS zero cursor, read-only resume, next-event cursor, reconnect deduplication, stale sockets, disconnect, unsent message');
})().catch(error => { console.error(error); process.exitCode = 1; });
