// Run: TEST_DOM_MODULE=/path/to/linkedom node --experimental-vm-modules scripts/test_code_blocks.mjs
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import vm from 'node:vm';
const { parseHTML } = createRequire(import.meta.url)(process.env.TEST_DOM_MODULE || 'linkedom');
const { window, document } = parseHTML('<html><body>' +
  '<div class="text-visible" id="answer"><pre><code class="language-bash">ls</code></pre><pre><code>plain</code></pre></div>' +
  '<div class="tool-result" id="tool"><pre><code>raw</code></pre></div></body></html>');
const context = vm.createContext({ window, document, console });
const mod = new vm.SourceTextModule(await readFile(new URL('../static/js/utils.js', import.meta.url), 'utf8'), { context });
await mod.link(() => { throw new Error('utils has no imports'); });
await mod.evaluate();
const { decorateCodeBlocks } = mod.namespace;

decorateCodeBlocks(document.body);
decorateCodeBlocks(document.body);
const blocks = document.querySelectorAll('#answer .code-block');
assert.equal(blocks.length, 2, 'answer code blocks are wrapped once');
assert.deepEqual(Array.from(blocks, b => b.querySelector('.code-lang').textContent), ['bash', 'text']);
assert.ok(blocks[0].querySelector('.code-copy-btn'), 'header has a copy button');
assert.equal(blocks[0].querySelector('pre code').textContent, 'ls', 'code stays inside the wrapper');
assert.equal(document.querySelectorAll('#tool .code-block').length, 0, 'tool output is left alone');
console.log('code block tests passed');
