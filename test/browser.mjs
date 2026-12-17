// Real Chromium checks using its built-in DevTools protocol; no browser-test dependency.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { copyFile, mkdir, readFile, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { startServer } from '../src/server.mjs';
import { createBridge } from '../src/bridge.mjs';
import { fixture } from './fixture.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const out = `${root}output`;
const profile = `${root}temp/pi-extension-chrome-${Date.now()}`;
await mkdir(out, { recursive: true });
await mkdir(profile, { recursive: true });
const f = fixture();
const saved = new Map();
const bridge = createBridge(f.pi, {
  readChangelog: async () => '# Pi changes\n\nInstalled version notes.',
  listSessions: async () => [...saved].map(([id, entries]) => ({
    id, path: `/example/${id}.jsonl`, name: id, messageCount: entries.length, modified: new Date(),
  })),
  changeSession: async command => {
    saved.set(f.state.id, structuredClone(f.state.entries));
    f.state.id = command.action === 'new-session' ? 'new-browser-session' : command.path.split('/').at(-1).replace('.jsonl', '');
    f.state.entries = structuredClone(saved.get(f.state.id) || []);
    bridge.update({ type: 'session_start' }, f.ctx);
    return { accepted: true };
  },
});
bridge.update({ type: 'session_start' }, f.ctx);
f.pi.sendUserMessage = (text, options) => {
  f.state.calls.push(['submit', text, options.deliverAs]);
  f.state.entries.push({ type: 'message', id: String(f.state.entries.length), timestamp: new Date().toISOString(), message: { role: 'user', content: text, timestamp: Date.now() } });
};
const server = await startServer(bridge);
const chrome = spawn(process.env.CHROME_PATH || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', [
  '--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check', '--disable-background-networking',
  '--remote-debugging-port=0', `--user-data-dir=${profile}`, 'about:blank',
], { stdio: 'ignore' });
let socket;
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
async function until(fn, message) {
  for (let i = 0; i < 100; i++) { try { const value = await fn(); if (value) return value; } catch { } await pause(100); }
  throw new Error(`Timed out: ${message}`);
}
const results = [];
const mediaDiagnostics = [];
try {
  const port = await until(async () => (await readFile(`${profile}/DevToolsActivePort`, 'utf8')).split('\n')[0], 'Chrome startup');
  const pages = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
  socket = new WebSocket(pages.find(p => p.type === 'page').webSocketDebuggerUrl);
  await new Promise((resolve, reject) => { socket.onopen = resolve; socket.onerror = reject; });
  let next = 0;
  const requests = new Map();
  const exceptions = [];
  socket.onmessage = event => {
    const message = JSON.parse(event.data);
    if (message.id) { const entry = requests.get(message.id); if (!entry) return; clearTimeout(entry.timer); requests.delete(message.id); message.error ? entry.reject(new Error(JSON.stringify(message.error))) : entry.resolve(message.result); }
    if (message.method === 'Network.responseReceived' && message.params.response.url.includes('/media/')) {
      const { status, mimeType, headers } = message.params.response;
      mediaDiagnostics.push({ event: 'response', status, mimeType, headers });
    }
    if (message.method === 'Network.loadingFailed') mediaDiagnostics.push({ event: 'loadingFailed', ...message.params });
    if (message.method === 'Log.entryAdded' && ['warning', 'error'].includes(message.params.entry.level)) mediaDiagnostics.push({ event: 'browserLog', ...message.params.entry });
    if (message.method === 'Runtime.exceptionThrown') exceptions.push(message.params.exceptionDetails.text);
  };
  const cdp = (method, params = {}, sessionId) => new Promise((resolve, reject) => {
    const id = ++next;
    const timer = setTimeout(() => { requests.delete(id); reject(new Error(`CDP timeout: ${method}`)); }, 10000);
    requests.set(id, { resolve, reject, timer }); socket.send(JSON.stringify({ id, method, params, sessionId }));
  });
  const evaluate = async expression => {
    const result = await cdp('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
    if (result.exceptionDetails) throw new Error(JSON.stringify(result.exceptionDetails));
    return result.result.value;
  };
  const viewport = (width, height) => cdp('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false });
  const arrow = key => cdp('Input.dispatchKeyEvent', { type: 'keyDown', key, code: key, windowsVirtualKeyCode: key === 'ArrowUp' ? 38 : 40 });
  const input = () => evaluate("document.getElementById('prompt').value");
  await cdp('Runtime.enable'); await cdp('Page.enable');
  await cdp('Network.enable'); await cdp('Log.enable');
  // Chrome's offline emulation does not close an already-open SSE response.
  // Abort that fetch as well to exercise the real disconnect/reconnect path.
  await cdp('Page.addScriptToEvaluateOnNewDocument', { source: `
    const originalFetch = window.fetch.bind(window);
    window.fetch = (input, options) => {
      if (input !== '/api/events') return originalFetch(input, options);
      const controller = new AbortController();
      window.disconnectEvents = () => controller.abort();
      return originalFetch(input, { ...options, signal: controller.signal });
    };
  ` });
  await viewport(1440, 1000);
  await cdp('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: 'light' }] });
  await cdp('Page.navigate', { url: server.url });
  await until(() => evaluate("document.getElementById('connection')?.textContent === 'Connected'"), 'UI connection');
  bridge.setGitBranch('feature/sidebar');
  await until(() => evaluate("document.getElementById('git-branch').textContent === 'feature/sidebar'"), 'Git branch in sidebar');
  assert.equal(await evaluate("document.getElementById('cwd').nextElementSibling.id"), 'git-info');
  assert.equal(await evaluate("document.getElementById('git-info').hidden"), false);
  bridge.setGitBranch('Detached HEAD (abc1234)');
  await until(() => evaluate("document.getElementById('git-branch').textContent === 'Detached HEAD (abc1234)'"), 'detached HEAD update');
  bridge.setGitBranch(null);
  await until(() => evaluate("document.getElementById('git-info').hidden"), 'no repository hides branch');
  bridge.setGitBranch('main');
  const paneWidths = () => evaluate("({sidebar: document.getElementById('sidebar').getBoundingClientRect().width, main: document.querySelector('.workspace > main').getBoundingClientRect().width})");
  const originalPanes = await paneWidths();
  const divider = await evaluate("(() => { const r = document.getElementById('sidebar-resize').getBoundingClientRect(); return {x:r.x + r.width / 2,y:r.y + r.height / 2}; })()");
  await cdp('Input.dispatchMouseEvent', { type: 'mouseMoved', ...divider });
  assert.equal(await evaluate("getComputedStyle(document.getElementById('sidebar-resize')).cursor"), 'ew-resize');
  assert.equal(await evaluate("getComputedStyle(document.querySelector('#sidebar-resize span')).opacity"), '1');
  await cdp('Input.dispatchMouseEvent', { type: 'mousePressed', ...divider, button: 'left', clickCount: 1 });
  await cdp('Input.dispatchMouseEvent', { type: 'mouseMoved', x: divider.x + 100, y: divider.y, button: 'left', buttons: 1 });
  await cdp('Input.dispatchMouseEvent', { type: 'mouseReleased', x: divider.x + 100, y: divider.y, button: 'left', clickCount: 1 });
  const resizedPanes = await paneWidths();
  assert.equal(resizedPanes.sidebar, originalPanes.sidebar + 100);
  assert.equal(resizedPanes.main, originalPanes.main - 100);
  await cdp('Page.reload');
  await until(() => evaluate("document.getElementById('connection')?.textContent === 'Connected'"), 'resized reload');
  assert.equal((await paneWidths()).sidebar, resizedPanes.sidebar, 'sidebar width survives reload');
  await evaluate("document.getElementById('sidebar-resize').focus()");
  await cdp('Input.dispatchKeyEvent', { type: 'keyDown', key: 'End', code: 'End', windowsVirtualKeyCode: 35 });
  assert.ok((await paneWidths()).sidebar <= 864 && (await paneWidths()).main >= 360);
  await cdp('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Home', code: 'Home', windowsVirtualKeyCode: 36 });
  assert.equal((await paneWidths()).sidebar, 180);
  await cdp('Input.dispatchKeyEvent', { type: 'keyDown', key: 'ArrowRight', code: 'ArrowRight', windowsVirtualKeyCode: 39 });
  assert.equal((await paneWidths()).sidebar, 196);
  await viewport(600, 700);
  assert.equal(await evaluate("document.getElementById('sidebar-resize').checkVisibility()"), false);
  assert.equal(await evaluate("document.getElementById('sidebar').checkVisibility()"), false);
  await viewport(1440, 1000); await pause(100);
  assert.equal((await paneWidths()).sidebar, 196);
  await evaluate("document.getElementById('sidebar-resize').focus()");
  await cdp('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });
  assert.equal((await paneWidths()).sidebar, originalPanes.sidebar);
  assert.equal(await evaluate("localStorage.getItem('pi-web-sidebar-width')"), null);
  results.push({ test: 'Sidebar drag redistributes space, persists width, clamps limits, supports keyboard/reset and hides on mobile', status: 'pass' });
  const explorerRoot = `${profile}/explorer/root`;
  await mkdir(`${explorerRoot}/empty`, { recursive: true });
  await writeFile(`${explorerRoot}/My # Notes.md:12`, '# Explorer preview');
  await writeFile(`${explorerRoot}/.hidden`, 'Hidden file');
  await writeFile(`${profile}/explorer/outside.txt`, 'Outside working directory');
  f.ctx.cwd = explorerRoot;
  bridge.update({ type: 'session_start' }, f.ctx);
  await until(() => evaluate("document.getElementById('cwd').textContent.endsWith('/explorer/root')"), 'explorer working directory');
  const click = id => evaluate(`document.getElementById(${JSON.stringify(id)}).click()`);
  const atDirectory = path => until(() => evaluate(`document.getElementById('explorer-path').textContent === ${JSON.stringify(path)} && document.getElementById('explorer-entries').getAttribute('aria-busy') === 'false'`), `explorer at ${path}`);
  assert.equal(await evaluate("document.getElementById('file-explorer').hidden"), true);
  await click('explorer-toggle');
  await atDirectory(explorerRoot);
  assert.equal(await evaluate("document.getElementById('explorer-toggle').getAttribute('aria-expanded')"), 'true');
  assert.ok(await evaluate("document.getElementById('explorer-entries').textContent.includes('.hidden')"));
  await evaluate("document.querySelector('#explorer-entries .directory').click()");
  await atDirectory(`${explorerRoot}/empty`);
  assert.equal(await evaluate("document.getElementById('explorer-status').textContent"), 'This directory is empty.');
  await click('explorer-toggle');
  assert.equal(await evaluate("document.getElementById('file-explorer').hidden"), true);
  await click('explorer-toggle');
  await atDirectory(`${explorerRoot}/empty`);
  await click('explorer-up');
  await atDirectory(explorerRoot);
  await click('explorer-up');
  await atDirectory(`${profile}/explorer`);
  assert.ok(await evaluate("document.getElementById('explorer-entries').textContent.includes('outside.txt')"));
  await click('explorer-home');
  await atDirectory(explorerRoot);
  await writeFile(`${explorerRoot}/added.txt`, 'New file');
  await click('explorer-refresh');
  await until(() => evaluate("document.getElementById('explorer-entries').textContent.includes('added.txt')"), 'refreshed explorer');
  await cdp('Emulation.setFocusEmulationEnabled', { enabled: true });
  await cdp('Browser.grantPermissions', { origin: server.origin, permissions: ['clipboardReadWrite', 'clipboardSanitizedWrite'] });
  const hover = async selector => {
    const point = await evaluate(`(() => { const node = document.querySelector(${JSON.stringify(selector)}); node.scrollIntoView({ block: 'nearest' }); const r = node.getBoundingClientRect(); return { x: r.x + Math.min(10, r.width / 2), y: r.y + r.height / 2 }; })()`);
    await cdp('Input.dispatchMouseEvent', { type: 'mouseMoved', ...point });
  };
  const verifyCodeCopy = async (selector, expected) => {
    await evaluate('document.activeElement.blur()');
    await cdp('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 1000, y: 10 });
    // Headless Linux can report hover:none, just like a touch device. The UI
    // deliberately leaves copy controls visible in that mode (style.css).
    const noHover = await evaluate("matchMedia('(hover: none)').matches");
    const idleOpacity = noHover ? '1' : '0';
    await until(() => evaluate(`getComputedStyle(document.querySelector(${JSON.stringify(selector)}).querySelector('.copy-code')).opacity === '${idleOpacity}'`), noHover ? 'code copy visible without hover' : 'code copy hidden until hover');
    if (!noHover) {
      const point = await evaluate(`(() => { const block = document.querySelector(${JSON.stringify(selector)}); block.scrollIntoView({ block: 'start' }); const r = block.getBoundingClientRect(); return { x: r.x + 15, y: r.y + Math.min(20, r.height / 2) }; })()`);
      await cdp('Input.dispatchMouseEvent', { type: 'mouseMoved', ...point });
    }
    await until(() => evaluate(`(() => { const style = getComputedStyle(document.querySelector(${JSON.stringify(selector)}).querySelector('.copy-code')); return style.opacity === '1' && style.pointerEvents === 'auto'; })()`), 'code copy visible and clickable');
    await cdp('Runtime.evaluate', { expression: `document.querySelector(${JSON.stringify(selector)}).querySelector('.copy-code').click()`, userGesture: true });
    await until(async () => await evaluate('navigator.clipboard.readText()') === expected, 'complete code copied exactly');
  };
  await hover('#explorer-entries .directory');
  await pause(200);
  assert.equal(await evaluate("document.getElementById('explorer-path-info').hidden"), true);
  await cdp('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 1000, y: 80 });
  await pause(700);
  assert.equal(await evaluate("document.getElementById('explorer-path-info').hidden"), true);
  for (const [selector, path] of [
    ['#explorer-entries .directory', `${explorerRoot}/empty`],
    ['#explorer-entries a[href*="My"]', `${explorerRoot}/My # Notes.md:12`],
    ['#explorer-path [aria-current]', explorerRoot],
  ]) {
    await hover(selector);
    await pause(200);
    assert.equal(await evaluate("document.getElementById('explorer-path-info').hidden"), true);
    await until(() => evaluate(`!document.getElementById('explorer-path-info').hidden && document.getElementById('explorer-path-info-text').textContent === ${JSON.stringify(path)}`), 'full path on hover');
    await hover('#explorer-path-info-text');
    await pause(300);
    assert.equal(await evaluate("document.getElementById('explorer-path-info').hidden"), false);
    assert.equal(await evaluate("getComputedStyle(document.getElementById('explorer-path-info-text')).cursor"), 'copy');
    assert.equal(await evaluate("document.querySelectorAll('#explorer-path-info button').length"), 0);
    await cdp('Runtime.evaluate', { expression: "document.getElementById('explorer-path-info').click()", userGesture: true });
    await until(async () => await evaluate('navigator.clipboard.readText()') === path, 'copy exact path');
    await atDirectory(explorerRoot);
    await cdp('Page.captureScreenshot', { format: 'png' }).then(result => writeFile(`${out}/explorer-path-popover.png`, Buffer.from(result.data, 'base64')));
    await cdp('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 1000, y: 80 });
    await until(() => evaluate("document.getElementById('explorer-path-info').hidden"), 'popover dismisses on mouse leave');
  }
  // Keyboard users can reach the copy action, and Escape must not abort Pi.
  await evaluate("document.querySelector('#explorer-path [aria-current]').focus()");
  await until(() => evaluate("!document.getElementById('explorer-path-info').hidden"), 'keyboard path information');
  await cdp('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9 });
  assert.equal(await evaluate("document.activeElement.id"), 'explorer-path-info');
  await cdp('Runtime.evaluate', { expression: "navigator.clipboard.writeText('before keyboard copy')", awaitPromise: true, userGesture: true });
  await cdp('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });
  await until(async () => await evaluate('navigator.clipboard.readText()') === explorerRoot, 'keyboard tooltip copy');
  const abortsBefore = f.state.calls.filter(call => call[0] === 'abort').length;
  await cdp('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
  assert.equal(await evaluate("document.getElementById('explorer-path-info').hidden"), true);
  assert.equal(await evaluate("document.activeElement.getAttribute('aria-current')"), 'location');
  assert.equal(f.state.calls.filter(call => call[0] === 'abort').length, abortsBefore);
  await evaluate("[...document.querySelectorAll('#explorer-path button')].find(b => b.textContent === 'explorer').click()");
  await atDirectory(`${profile}/explorer`);
  await evaluate("document.querySelector('#explorer-path button').click()");
  await atDirectory('/');
  assert.equal(await evaluate("document.getElementById('explorer-up').disabled"), true);
  await click('explorer-home');
  await atDirectory(explorerRoot);
  await until(() => evaluate("document.querySelectorAll('#toasts .toast').length === 0"), 'path copy notices expire');
  results.push({ test: 'Delayed path tooltips, cancelled brief hovers, click-to-copy with copy cursor, keyboard access, Escape dismissal and ancestor/root breadcrumbs', status: 'pass' });
  // Actual file click opens the existing preview in another tab, including literal :12 names.
  const previewUrl = await evaluate("[...document.querySelectorAll('#explorer-entries a')].find(a => a.textContent === 'My # Notes.md:12').href");
  await cdp('Runtime.evaluate', { expression: "[...document.querySelectorAll('#explorer-entries a')].find(a => a.textContent === 'My # Notes.md:12').click()", userGesture: true });
  const target = await until(async () => (await cdp('Target.getTargets')).targetInfos.find(target => target.url.split('#')[0] === previewUrl.split('#')[0]), 'explorer preview tab');
  const attached = await cdp('Target.attachToTarget', { targetId: target.targetId, flatten: true });
  await until(async () => (await cdp('Runtime.evaluate', { expression: "document.getElementById('content')?.textContent", returnByValue: true }, attached.sessionId)).result.value?.includes('# Explorer preview'), 'explorer preview content');
  await cdp('Target.closeTarget', { targetId: target.targetId });
  // Failed navigation leaves the current directory usable, and refresh can retry.
  await evaluate(`window.explorerFetch = window.fetch; window.fetch = (url, options) => String(url).startsWith('/api/directory?') ? Promise.resolve(new Response(JSON.stringify({ error: 'This directory cannot be read.' }), { status: 403 })) : window.explorerFetch(url, options)`);
  await click('explorer-up');
  await until(() => evaluate("document.getElementById('explorer-status').textContent === 'This directory cannot be read.'"), 'explorer navigation failure');
  await atDirectory(explorerRoot);
  await evaluate('window.fetch = window.explorerFetch; delete window.explorerFetch');
  await click('explorer-refresh');
  await atDirectory(explorerRoot);
  await viewport(1024, 500);
  assert.ok(await evaluate('document.documentElement.scrollWidth <= innerWidth && document.documentElement.scrollHeight <= innerHeight'));
  await cdp('Page.captureScreenshot', { format: 'png' }).then(result => writeFile(`${out}/file-explorer.png`, Buffer.from(result.data, 'base64')));
  await viewport(1440, 1000);
  await click('explorer-toggle');
  f.ctx.cwd = '/example/project';
  bridge.update({ type: 'session_start' }, f.ctx);
  await until(() => evaluate("document.getElementById('cwd').textContent === '/example/project'"), 'restore test working directory');
  results.push({ test: 'Explorer folder navigation, parent outside cwd, collapse persistence, return to cwd, refresh, errors and actual file preview click', status: 'pass' });
  const links = await evaluate(`(async () => {
    const { prose } = await import('/prose.js');
    const node = prose('[Notes](<docs/My Notes.md>) README.md:12 https://example.com \`src/app.js\`\\n<script>bad()</script>', { token: 'test', cwd: '/example/project', checkFiles: false });
    return { links: [...node.querySelectorAll('a')].map(a => ({ href: a.getAttribute('href'), target: a.target, rel: a.rel })), scripts: node.querySelectorAll('script').length };
  })()`);
  const checked = await evaluate(`(async () => {
    const { prose } = await import('/prose.js');
    const node = prose(${JSON.stringify('`' + root + 'README.md` `missing-file.md`')}, { token: ${JSON.stringify(server.token)}, cwd: '/example/project' });
    for (let i = 0; i < 100 && node.querySelector('[data-file-candidate]'); i++) await new Promise(r => setTimeout(r, 20));
    return { count: node.querySelectorAll('a[href]').length, text: node.textContent, href: node.querySelector('a[href]')?.getAttribute('href') };
  })()`);
  assert.equal(checked.count, 1);
  assert.match(checked.href, /README.md/);
  assert.match(checked.text, /missing-file.md/);
  assert.equal(links.links.length, 4);
  assert.equal(links.scripts, 0);
  assert.ok(links.links.every(a => a.target === '_blank' && a.rel.includes('noopener')));
  assert.match(links.links[0].href, /My\+Notes.md/);
  assert.match(links.links[1].href, /README.md%3A12/);
  results.push({ test: 'Markdown links, bare paths, inline code paths, external URLs and safe DOM rendering', status: 'pass' });
  assert.equal(await evaluate('document.title'), 'Test session');
  assert.equal(await evaluate("document.querySelector('link[rel=icon]').getAttribute('href')"), '/favicon.svg');
  f.pi.getSessionName = () => undefined;
  bridge.update({ type: 'session_start' }, f.ctx);
  await until(() => evaluate("document.title === 'pi-web-ui'"), 'empty session page title');
  f.pi.getSessionName = () => 'Renamed session';
  bridge.update({ type: 'session_start' }, f.ctx);
  await until(() => evaluate("document.title === 'Renamed session'"), 'renamed page title');
  f.pi.getSessionName = () => f.state.name;
  bridge.update({ type: 'session_start' }, f.ctx);
  const table = await evaluate(`(async () => {
    const { prose } = await import('/prose.js');
    const node = prose(${JSON.stringify('| Name | Value | Note |\n| :--- | ---: | :---: |\n| *italic* | **bold** | _also italic_ |\n| \`a|b\` | escaped\\|pipe | snake_case_name |'.replaceAll('\`', '`'))}, { checkFiles: false });
    return { rows: node.querySelectorAll('tbody tr').length, headers: node.querySelectorAll('th').length, em: node.querySelectorAll('em').length, bold: node.querySelectorAll('strong').length, code: node.querySelector('code')?.textContent, cells: [...node.querySelectorAll('td')].map(n => n.textContent), aligns: [...node.querySelectorAll('th')].map(n => n.className) };
  })()`);
  assert.equal(table.rows, 2); assert.equal(table.headers, 3); assert.equal(table.em, 2); assert.equal(table.bold, 1);
  assert.equal(table.code, 'a|b'); assert.ok(table.cells.includes('escaped|pipe')); assert.ok(table.cells.includes('snake_case_name'));
  assert.deepEqual(table.aligns, ['align-left', 'align-right', 'align-center']);
  results.push({ test: 'Markdown tables, aligned formatted cells, italics, pi favicon and live session titles', status: 'pass' });
  assert.equal(await evaluate('getComputedStyle(document.documentElement).colorScheme'), 'light');
  assert.equal(await evaluate('getComputedStyle(document.body).backgroundColor'), 'rgb(248, 250, 249)');
  await cdp('Page.captureScreenshot', { format: 'png' }).then(result => writeFile(`${out}/desktop-empty.png`, Buffer.from(result.data, 'base64')));
  for (const [width, height] of [[1440, 1000], [1024, 768], [768, 650], [1024, 500], [600, 700]]) {
    await viewport(width, height); await pause(120);
    const dimensions = await evaluate('({width: innerWidth, height: innerHeight, scrollWidth: document.documentElement.scrollWidth, scrollHeight: document.documentElement.scrollHeight})');
    assert.ok(dimensions.scrollWidth <= width, JSON.stringify(dimensions));
    assert.ok(dimensions.scrollHeight <= height, JSON.stringify({ ...dimensions, boxes: await evaluate("[...document.querySelectorAll('.app,.workspace,.sidebar,main,main>*')].map(n=>({tag:n.tagName,cls:n.className,top:n.getBoundingClientRect().top,bottom:n.getBoundingClientRect().bottom,height:n.clientHeight,scroll:n.scrollHeight}))") }));
    results.push({ test: 'viewport without page overflow', ...dimensions });
  }
  assert.equal(await evaluate("document.getElementById('cwd').textContent"), '/example/project');
  const readyFont = await evaluate("getComputedStyle(document.getElementById('status')).fontSize");
  await viewport(1024, 500);
  assert.ok(await evaluate("document.querySelector('.sidebar').scrollHeight > document.querySelector('.sidebar').clientHeight"));
  assert.ok(await evaluate("document.getElementById('status').getBoundingClientRect().bottom <= document.getElementById('prompt').getBoundingClientRect().top"));
  assert.ok(await evaluate("document.querySelector('.sidebar').contains(document.getElementById('usage'))"));
  assert.equal(await evaluate("document.getElementById('session-details-panel').open"), false);
  assert.ok(await evaluate("document.getElementById('session-model').checkVisibility()"));
  await evaluate("document.querySelector('#session-details-panel summary').click()");
  assert.equal(await evaluate("document.getElementById('session-details-panel').open"), true);
  await evaluate("document.getElementById('session-id').focus()");
  assert.equal(await evaluate("getComputedStyle(document.getElementById('session-id-tooltip')).display"), 'block');
  assert.equal(await evaluate("document.getElementById('session-id-tooltip').textContent"), f.state.id);
  await cdp('Emulation.setFocusEmulationEnabled', { enabled: true });
  await cdp('Browser.grantPermissions', { origin: new URL(server.url).origin, permissions: ['clipboardReadWrite', 'clipboardSanitizedWrite'] });
  await evaluate("document.getElementById('session-id').click()");
  await until(() => evaluate("document.querySelector('#toasts .toast-message')?.textContent === 'Session ID copied'"), 'copy session ID');
  assert.equal(await evaluate('navigator.clipboard.readText()'), f.state.id);
  await pause(600);
  assert.equal(await evaluate("document.querySelectorAll('.sidebar [role=tooltip]').length"), 1);
  const detailValues = await evaluate("[...document.querySelectorAll('#session-details .detail-copy')].map(b => ({label:b.getAttribute('aria-label'), value:b.textContent}))");
  for (let index = 0; index < detailValues.length; index++) {
    await evaluate(`document.querySelectorAll('#session-details .detail-copy')[${index}].click()`);
    await until(async () => (await evaluate('navigator.clipboard.readText()')) === detailValues[index].value, detailValues[index].label);
  }
  assert.equal(await evaluate("document.querySelectorAll('#toasts .toast').length"), detailValues.length + 1);
  const firstRemainingTop = await evaluate("document.querySelectorAll('#toasts .toast')[1].getBoundingClientRect().top");
  await until(() => evaluate("document.querySelector('#toasts .toast')?.classList.contains('leaving')"), 'oldest toast expires first');
  await pause(220);
  assert.ok(await evaluate("document.querySelector('#toasts .toast').getBoundingClientRect().top") < firstRemainingTop);
  await until(() => evaluate("document.querySelectorAll('#toasts .toast').length === 0"), 'copy notifications expire');
  results.push({ test: 'Copy toasts stack, expire oldest first after three seconds, and move remaining messages upward', status: 'pass' });
  assert.ok(await evaluate("document.getElementById('session-model').getBoundingClientRect().top < document.getElementById('session-details-panel').getBoundingClientRect().top"));
  assert.equal(await evaluate("[...document.querySelectorAll('#session-details dt')].some(n => n.textContent === 'Model')"), false);
  assert.equal(await evaluate("document.getElementById('session-id').textContent"), f.state.id);
  for (const [id, value] of [['cwd', f.ctx.cwd], ['session-name', f.pi.getSessionName()], ['session-model', f.state.model.id]]) {
    await evaluate(`document.getElementById('${id}').click()`);
    await until(async () => (await evaluate('navigator.clipboard.readText()')) === value, `copy ${id}`);
  }

  await evaluate("document.querySelector('#session-details-panel summary').click()");
  assert.equal(await evaluate("document.getElementById('session-details-panel').open"), false);
  assert.ok(await evaluate("document.getElementById('session-model').checkVisibility()"));
  await viewport(390, 500); await pause(150);
  const tiny = await evaluate('({width: innerWidth, height: innerHeight, scrollWidth: document.documentElement.scrollWidth, scrollHeight: document.documentElement.scrollHeight})');
  assert.ok(tiny.scrollHeight > tiny.height); assert.ok(tiny.scrollWidth <= tiny.width); results.push({ test: 'tiny viewport vertical fallback', ...tiny });
  await cdp('Page.captureScreenshot', { format: 'png', captureBeyondViewport: true }).then(result => writeFile(`${out}/mobile.png`, Buffer.from(result.data, 'base64')));
  await viewport(1440, 1000);
  await evaluate("document.getElementById('prompt').value = '<img src=x onerror=alert(1)> test'; document.getElementById('send').click()");
  await until(() => f.state.calls.some(c => c[0] === 'submit'), 'submit forwarding');
  await until(() => evaluate("document.getElementById('transcript').textContent.includes('<img src=x')"), 'safe prompt rendering');
  assert.equal(await evaluate("document.querySelectorAll('#transcript img').length"), 0);
  await evaluate("document.getElementById('prompt').focus()");
  await cdp('Input.dispatchKeyEvent', { type: 'keyDown', key: 'ArrowUp', code: 'ArrowUp', windowsVirtualKeyCode: 38 });
  assert.equal(await evaluate("document.getElementById('prompt').value"), '<img src=x onerror=alert(1)> test');
  await arrow('ArrowDown'); assert.equal(await input(), '');
  await evaluate("document.getElementById('prompt').value = 'Draft line one\\nDraft line two'; document.getElementById('prompt').setSelectionRange(5, 5)");
  await arrow('ArrowUp'); assert.equal(await input(), '<img src=x onerror=alert(1)> test');
  await arrow('ArrowDown'); assert.equal(await input(), 'Draft line one\nDraft line two');
  assert.equal(await evaluate("document.getElementById('prompt').selectionStart"), 5);
  await evaluate("document.getElementById('prompt').setSelectionRange(20, 20)");
  await arrow('ArrowUp'); assert.equal(await input(), 'Draft line one\nDraft line two');
  const firstLineCaret = await evaluate("document.getElementById('prompt').selectionStart");
  assert.ok(firstLineCaret < 'Draft line one\n'.length, 'Up moves the caret to the first line before recalling history');
  await arrow('ArrowUp'); assert.equal(await input(), '<img src=x onerror=alert(1)> test');
  await evaluate("document.getElementById('prompt').value = 'Recalled first line\\nRecalled last line'; document.getElementById('prompt').setSelectionRange(4, 4)");
  for (let i = 0; i < 3; i++) {
    await arrow('ArrowUp');
    assert.equal(await input(), 'Recalled first line\nRecalled last line');
    assert.equal(await evaluate("document.getElementById('prompt').selectionStart"), 4, 'Up at the oldest entry must not move the caret');
    assert.equal(await evaluate("document.getElementById('prompt').selectionEnd"), 4);
  }
  await arrow('ArrowDown'); assert.equal(await input(), 'Recalled first line\nRecalled last line');
  assert.ok(await evaluate("document.getElementById('prompt').selectionStart") >= 'Recalled first line\n'.length);
  await arrow('ArrowDown'); assert.equal(await input(), 'Draft line one\nDraft line two');
  assert.equal(await evaluate("document.getElementById('prompt').selectionStart"), firstLineCaret);
  await evaluate("document.getElementById('prompt').setSelectionRange(0, 5)");
  await arrow('ArrowUp'); assert.equal(await input(), 'Draft line one\nDraft line two');
  await evaluate("document.getElementById('prompt').value = ''");
  await evaluate("document.getElementById('thinking').click()");
  await until(() => evaluate("document.getElementById('thinking').textContent.includes('minimal')"), 'thinking');
  await evaluate("document.getElementById('model').click()");
  await until(() => evaluate("document.getElementById('model-dialog').open"), 'model picker');
  await evaluate("document.querySelector('#models button').click()");
  await until(() => evaluate("!document.getElementById('model-dialog').open"), 'model selection');
  await evaluate("document.getElementById('prompt').value = 'next'; document.getElementById('follow-up').click()");
  await until(() => f.state.calls.some(c => c[0] === 'submit' && c[2] === 'followUp'), 'follow-up');
  await until(() => input().then(text => text === ''), 'cleared composer');
  await evaluate("document.getElementById('prompt').focus(); document.getElementById('prompt').value = 'Unsent draft'");
  await arrow('ArrowUp'); assert.equal(await input(), 'next');
  await arrow('ArrowUp'); assert.equal(await input(), '<img src=x onerror=alert(1)> test');
  await arrow('ArrowUp'); assert.equal(await input(), '<img src=x onerror=alert(1)> test');
  await arrow('ArrowDown'); assert.equal(await input(), 'next');
  await evaluate("document.getElementById('prompt').value = 'Edited first line\\nEdited middle line\\nEdited last line'; document.getElementById('prompt').setSelectionRange(5, 5)");
  await arrow('ArrowUp');
  assert.equal(await evaluate("document.getElementById('prompt').selectionStart"), 5, 'Up preserves the column');
  await arrow('ArrowDown'); assert.equal(await input(), 'Edited first line\nEdited middle line\nEdited last line');
  assert.equal(await evaluate("document.getElementById('prompt').selectionStart"), 5, 'Down preserves the column on the first line');
  await arrow('ArrowDown'); assert.equal(await input(), 'Edited first line\nEdited middle line\nEdited last line');
  const middleCaret = await evaluate("document.getElementById('prompt').selectionStart");
  assert.ok(middleCaret >= 'Edited first line\n'.length && middleCaret < 'Edited first line\nEdited middle line\n'.length);
  await arrow('ArrowDown'); assert.equal(await input(), 'Edited first line\nEdited middle line\nEdited last line');
  assert.ok(await evaluate("document.getElementById('prompt').selectionStart") >= 'Edited first line\nEdited middle line\n'.length);
  await arrow('ArrowDown'); assert.equal(await input(), 'Unsent draft');
  await arrow('ArrowDown'); assert.equal(await input(), 'Unsent draft');
  await evaluate("document.getElementById('prompt').value += ' continued'");
  await arrow('ArrowUp'); assert.equal(await input(), 'next');
  await arrow('ArrowDown'); assert.equal(await input(), 'Unsent draft continued');
  await evaluate("document.getElementById('prompt').value = ''");
  await arrow('ArrowUp'); await arrow('ArrowUp'); await arrow('ArrowDown'); await arrow('ArrowDown');
  assert.equal(await input(), '');
  await evaluate("document.getElementById('prompt').value = '123456'; document.getElementById('prompt').setSelectionRange(5, 5)");
  await arrow('ArrowUp'); assert.equal(await input(), 'next');
  assert.equal(await evaluate("document.getElementById('prompt').selectionStart"), 4, 'Clamp to a shorter destination line');
  await arrow('ArrowUp');
  assert.equal(await evaluate("document.getElementById('prompt').selectionStart"), 4);
  await evaluate("document.getElementById('prompt').value = 'Long first line\\nxy'; document.getElementById('prompt').setSelectionRange(4, 4)");
  await arrow('ArrowDown'); assert.equal(await input(), 'Long first line\nxy');
  await arrow('ArrowDown'); assert.equal(await input(), 'next');
  await evaluate("document.getElementById('prompt').setSelectionRange(4, 4)");
  await arrow('ArrowUp'); assert.equal(await input(), 'Long first line\nxy');
  assert.equal(await evaluate("document.getElementById('prompt').selectionStart"), 'Long first line\nxy'.length, 'Up clamps within the last line of older history');
  await arrow('ArrowDown'); assert.equal(await input(), 'next');
  assert.equal(await evaluate("document.getElementById('prompt').selectionStart"), 2, 'Down carries the previous last-line column');
  await arrow('ArrowDown'); assert.equal(await input(), '123456');
  assert.equal(await evaluate("document.getElementById('prompt').selectionStart"), 5, 'Draft restores its saved caret');
  await evaluate("document.getElementById('prompt').value = ''");
  f.state.idle = false;
  bridge.update({ type: 'agent_start' }, f.ctx);
  await until(() => evaluate("document.getElementById('run-timing').textContent.startsWith('Elapsed ')"), 'live elapsed time');
  await until(() => evaluate("!document.getElementById('run-timing').textContent.startsWith('Elapsed 0s')"), 'elapsed timer ticks');
  await cdp('Network.emulateNetworkConditions', { offline: true, latency: 0, downloadThroughput: -1, uploadThroughput: -1 });
  await evaluate('window.disconnectEvents()');
  await until(() => evaluate("document.getElementById('status').textContent === 'Disconnected'"), 'disconnected during work');
  assert.equal(await evaluate("document.getElementById('prompt').disabled"), false);
  assert.equal(await evaluate("document.getElementById('send').disabled"), true);
  await evaluate("document.getElementById('prompt').focus()");
  await cdp('Input.insertText', { text: 'Draft edited while offline' });
  await cdp('Network.emulateNetworkConditions', { offline: false, latency: 0, downloadThroughput: -1, uploadThroughput: -1 });
  await until(() => evaluate("document.getElementById('status').textContent === 'Thinking…'"), 'reconnected during work');
  assert.equal(await input(), 'Draft edited while offline');
  await evaluate("document.getElementById('prompt').value = ''");
  const chatSnippet = 'function greet(name) {\n\treturn `<Hello, ${name}>`;\n}\n\n// café\n';
  const unfinishedSnippet = 'echo "still streaming"';
  const responseMarkdown = `## Inspecting the project\nThe browser shares this Pi session.\n\n\`\`\`js\n${chatSnippet}\`\`\`\n\n\`\`\`sh\n${unfinishedSnippet}`;
  const reasoningMarkdown = 'Inspect the **current branch**.\n\nKeep indentation:\n  - first step\n  - second step';
  const liveMessage = {
      timestamp: Date.now(),
      role: 'assistant', content: [
        { type: 'thinking', thinking: reasoningMarkdown },
        { type: 'text', text: responseMarkdown },
        { type: 'toolCall', id: 'c1', name: 'read', arguments: { path: 'src/main.ts' } },
      ]
  };
  bridge.update({ type: 'message_update', message: liveMessage }, f.ctx);
  bridge.update({ type: 'tool_execution_update', toolCallId: 'c1', toolName: 'read', partialResult: { content: [{ type: 'text', text: 'export function main() {}' }] } }, f.ctx);
  await until(() => evaluate("document.querySelector('.tool-card') !== null"), 'streaming tool card');
  assert.equal(await evaluate("document.getElementById('expand').textContent"), 'Expand tool details');
  assert.ok(await evaluate("Math.abs(document.getElementById('expand').getBoundingClientRect().top + document.getElementById('expand').offsetHeight / 2 - document.getElementById('status').getBoundingClientRect().top - document.getElementById('status').offsetHeight / 2) < 2"));
  await evaluate("document.querySelector('.copy-response').click()");
  await until(async () => (await evaluate('navigator.clipboard.readText()')) === responseMarkdown, 'copy original response Markdown');
  assert.equal(await evaluate("document.querySelector('.message.assistant .thinking-card').open"), false);
  await evaluate("document.querySelector('[aria-label=\"Copy reasoning\"]').focus()");
  assert.equal(await evaluate("getComputedStyle(document.querySelector('[aria-label=\"Copy reasoning\"]')).opacity"), '1');
  await cdp('Runtime.evaluate', { expression: "document.querySelector('[aria-label=\"Copy reasoning\"]').click()", userGesture: true });
  await until(async () => await evaluate('navigator.clipboard.readText()') === reasoningMarkdown, 'copy complete reasoning Markdown');
  assert.equal(await evaluate("document.querySelector('.message.assistant .thinking-card').open"), false, 'copy does not toggle reasoning');
  await cdp('Runtime.evaluate', { expression: "document.querySelector('.message.user .copy-message').click()", userGesture: true });
  await until(async () => await evaluate('navigator.clipboard.readText()') === '<img src=x onerror=alert(1)> test', 'copy user message');
  await verifyCodeCopy('.message.assistant .code-block:first-of-type', chatSnippet);
  await verifyCodeCopy('.message.assistant .code-block:last-child', unfinishedSnippet);
  await cdp('Page.captureScreenshot', { format: 'png' }).then(result => writeFile(`${out}/chat-code-copy.png`, Buffer.from(result.data, 'base64')));
  results.push({ test: 'Copy response preserves raw Markdown; tool toggle has no shortcut hint and aligns with status', status: 'pass' });

  await until(() => evaluate("document.getElementById('status').textContent === 'Thinking…'"), 'thinking indicator');
  assert.equal(await evaluate("getComputedStyle(document.getElementById('status')).animationName"), 'thinking-shimmer');
  assert.equal(await evaluate("getComputedStyle(document.getElementById('status')).fontSize"), readyFont);
  const position = await evaluate("getComputedStyle(document.getElementById('status')).backgroundPosition");
  await pause(150);
  assert.notEqual(await evaluate("getComputedStyle(document.getElementById('status')).backgroundPosition"), position);
  await cdp('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: 'light' }, { name: 'prefers-reduced-motion', value: 'reduce' }] });
  await until(() => evaluate("getComputedStyle(document.getElementById('status')).animationName === 'none'"), 'reduced motion');
  assert.equal(await evaluate("document.getElementById('status').textContent"), 'Thinking…');
  await cdp('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: 'light' }, { name: 'prefers-reduced-motion', value: 'no-preference' }] });
  await evaluate("document.getElementById('transcript').scrollTop = 0");
  await pause(100);
  await evaluate("document.getElementById('expand').click()");
  assert.equal(await evaluate("document.querySelector('.tool-card').open"), true);
  assert.ok(await evaluate("(() => { const t = document.getElementById('transcript'); return t.scrollHeight > t.clientHeight && t.scrollHeight - t.scrollTop - t.clientHeight < 2; })()"), 'expand scrolls to the end even when previously reading older content');
  await verifyCodeCopy('.tool-body .code-block:last-child', 'export function main() {}');
  await cdp('Page.captureScreenshot', { format: 'png' }).then(result => writeFile(`${out}/desktop-active.png`, Buffer.from(result.data, 'base64')));
  for (const theme of ['dark', 'light']) {
    await cdp('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: theme }] });
    await until(() => evaluate(`getComputedStyle(document.documentElement).colorScheme === '${theme}'`), `${theme} appearance without reload`);
    const colors = await evaluate(`({
      body: getComputedStyle(document.body).backgroundColor,
      message: getComputedStyle(document.querySelector('.message.user')).backgroundColor,
      code: getComputedStyle(document.querySelector('pre')).backgroundColor,
      composer: getComputedStyle(document.getElementById('composer')).backgroundColor
    })`);
    assert.deepEqual(colors, theme === 'light'
      ? { body: 'rgb(248, 250, 249)', message: 'rgb(237, 245, 239)', code: 'rgb(239, 243, 241)', composer: 'rgb(255, 255, 255)' }
      : { body: 'rgb(17, 23, 25)', message: 'rgb(25, 38, 35)', code: 'rgb(13, 19, 21)', composer: 'rgb(24, 32, 35)' });
    await cdp('Page.captureScreenshot', { format: 'png' }).then(result => writeFile(`${out}/desktop-${theme}.png`, Buffer.from(result.data, 'base64')));
    results.push({ test: `${theme} appearance applied live`, status: 'pass' });
  }
  await cdp('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
  await until(() => f.state.calls.some(c => c[0] === 'abort'), 'escape abort');
  const stoppedMessage = { ...liveMessage, stopReason: 'aborted', durationMs: Date.now() - liveMessage.timestamp, errorMessage: 'This operation was aborted' };
  bridge.update({ type: 'message_end', message: stoppedMessage }, f.ctx);
  f.state.entries.push({ type: 'message', id: 'stopped-reply', timestamp: new Date().toISOString(), message: stoppedMessage });
  f.state.idle = true;
  bridge.update({ type: 'agent_end' }, f.ctx);
  await until(() => evaluate("!document.getElementById('compact').disabled"), 'idle controls');
  assert.equal(await evaluate("document.getElementById('status').textContent"), 'Ready');
  assert.match(await evaluate("document.getElementById('run-timing').textContent"), /^Duration /);
  assert.equal(await evaluate("getComputedStyle(document.getElementById('status')).animationName"), 'none');
  await until(() => evaluate("document.querySelector('.message.assistant .task-timing')?.textContent.includes('Duration ')"), 'stopped reply duration');
  assert.equal(await evaluate("document.getElementById('transcript').textContent.includes('This operation was aborted')"), false);
  const historyTiming = await evaluate("[...document.querySelectorAll('.task-timing')].map(node => node.textContent)");
  assert.equal(await evaluate(`(() => {
    const pad = number => String(number).padStart(2, '0');
    return [...document.querySelectorAll('.task-timing time')].every(node => {
      const date = new Date(node.dateTime);
      return node.textContent === [pad(date.getDate()), pad(date.getMonth() + 1), date.getFullYear()].join('.') + ', ' +
        [date.getHours(), date.getMinutes(), date.getSeconds()].map(pad).join(':') && node.dateTime.endsWith('Z') && !node.title.includes('/');
    });
  })()`), true);
  assert.equal(await evaluate(`(() => {
    const prompts = [...document.querySelectorAll('.message.user')];
    return prompts.length > 0 && prompts.every(prompt => {
      const start = prompt.nextElementSibling;
      return !prompt.querySelector('.task-timing') && start.matches('.task-start') &&
        start.getBoundingClientRect().top >= prompt.getBoundingClientRect().bottom;
    });
  })()`), true, 'start time sits outside and immediately below each prompt box');
  await evaluate("document.getElementById('compact').click(); document.getElementById('compact-instructions').value = 'Keep decisions'; document.querySelector('#compact-form button[type=submit]').click()");
  await until(() => f.state.calls.some(c => c[0] === 'compact' && c[1] === 'Keep decisions'), 'compaction');
  f.state.compaction.onComplete({});
  await cdp('Page.reload');
  await until(() => evaluate("document.getElementById('connection')?.textContent === 'Connected' && document.querySelector('.tool-card')"), 'reload reconnect');
  assert.deepEqual(await evaluate("[...document.querySelectorAll('.task-timing')].map(node => node.textContent)"), historyTiming, 'history timing survives reload from Pi data');
  assert.match(await evaluate("document.getElementById('run-timing').textContent"), /^Duration /);
  assert.equal(f.state.calls.filter(c => c[0] === 'submit').length, 2, 'reload must not replay prompts');
  await evaluate("document.getElementById('prompt').focus()");
  await cdp('Input.dispatchKeyEvent', { type: 'keyDown', key: 'ArrowUp', code: 'ArrowUp', windowsVirtualKeyCode: 38 });
  assert.equal(await evaluate("document.getElementById('prompt').value"), 'next');
  await arrow('ArrowUp'); assert.equal(await input(), '<img src=x onerror=alert(1)> test');
  await arrow('ArrowDown'); assert.equal(await input(), 'next');
  await arrow('ArrowDown'); assert.equal(await input(), '');
  await evaluate("document.getElementById('prompt').value = 'Original session draft'; document.getElementById('sessions').click()");
  await until(() => evaluate("document.getElementById('session-dialog').open"), 'session picker');
  await evaluate("document.getElementById('new-session').click()");
  await until(() => evaluate("document.getElementById('session-id').textContent.includes('new-browser-session')"), 'new session');
  assert.equal(await input(), '');
  assert.equal(await evaluate("document.querySelectorAll('#transcript .message').length"), 0);
  await until(() => evaluate("!document.getElementById('session-dialog').open"), 'session picker closes after creating');
  await evaluate("document.getElementById('prompt').value = 'New session draft'; document.getElementById('sessions').click()");
  await until(() => evaluate("document.querySelector('#session-list button') !== null && document.getElementById('session-dialog').open"), 'saved session list');
  await evaluate("document.querySelector('#session-list button').click()");
  await until(() => evaluate("document.getElementById('session-id').textContent === 'test-session'"), 'switch back');
  assert.equal(await input(), 'Original session draft');
  assert.equal(await evaluate("document.querySelectorAll('#transcript .message.user').length"), 2);
  results.push({ test: 'New session, saved session picker, unchanged connection, restored history and per-session drafts', status: 'pass' });
  results.push({ test: 'Full directory path, sidebar usage, short-window scrolling, status position and size, ID tooltip and clipboard', status: 'pass' });
  const slash = async text => {
    await until(() => evaluate("!document.getElementById('send').disabled"), 'command ready');
    await evaluate(`document.getElementById('prompt').value = ${JSON.stringify(text)}; document.getElementById('send').click()`);
  };
  const commandDialog = heading => until(() => evaluate(`document.getElementById('command-dialog').open && document.getElementById('command-title').textContent === ${JSON.stringify(heading)}`), heading);
  const closeCommand = async () => { await evaluate("document.getElementById('command-dialog').close()"); await pause(50); };
  await slash('/help'); await commandDialog('Slash commands');
  assert.ok(await evaluate("document.querySelectorAll('#command-list button').length >= 27"));
  // Focus rings must fit inside the scroll viewport on both sides of every list.
  async function verifyPickerOutline(listId) {
    await cdp('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9 });
    assert.equal(await evaluate(`(() => {
      const list = document.getElementById(${JSON.stringify(listId)});
      const button = list.querySelector('button'); button.focus();
      const style = getComputedStyle(button), row = button.getBoundingClientRect(), box = list.getBoundingClientRect();
      const inset = parseFloat(style.outlineWidth) + parseFloat(style.outlineOffset);
      return row.left - inset >= box.left && row.right + inset <= box.left + list.clientWidth;
    })()`), true, `${listId} focus outline is not clipped`);
  }
  await verifyPickerOutline('command-list');
  await cdp('Page.captureScreenshot', { format: 'png' }).then(result => writeFile(`${out}/slash-help.png`, Buffer.from(result.data, 'base64')));
  await viewport(390, 700); await verifyPickerOutline('command-list');
  await cdp('Page.captureScreenshot', { format: 'png' }).then(result => writeFile(`${out}/slash-help-mobile.png`, Buffer.from(result.data, 'base64')));
  await viewport(1440, 1000);
  await evaluate("document.getElementById('command-search').value = 'tree'; document.getElementById('command-search').dispatchEvent(new Event('input')); document.querySelector('#command-list [data-value=tree]').click()");
  await commandDialog('Session tree');
  await until(() => evaluate("Boolean(document.querySelector('#command-list button'))"), 'tree navigation entries');
  assert.equal(await evaluate("document.getElementById('command-back').hidden"), false);
  await click('command-back'); await commandDialog('Slash commands');
  assert.equal(await evaluate("document.getElementById('command-search').value"), 'tree', 'Back restores command filter');
  assert.equal(await evaluate("document.querySelector('#command-list [data-value=tree]').disabled"), false, 'restored choices remain usable');
  // Back must work while a request is still pending, not just after it resolves.
  await evaluate(`
    window.originalCommandFetch = window.fetch;
    window.fetch = (url, options) => {
      const body = options?.body && JSON.parse(options.body);
      if (url === '/api/command' && body?.action === 'command-data' && body.kind === 'tree') {
        return new Promise(resolve => { window.releaseTree = () => resolve(window.originalCommandFetch(url, options)); });
      }
      return window.originalCommandFetch(url, options);
    };
    document.getElementById('command-search').value = '';
    document.getElementById('command-search').dispatchEvent(new Event('input'));
    document.getElementById('command-list').scrollTop = 120;
    window.commandScroll = document.getElementById('command-list').scrollTop;
    document.querySelector('#command-list [data-value=tree]').click();
  `);
  await commandDialog('Session tree');
  await until(() => evaluate("typeof window.releaseTree === 'function'"), 'deferred tree request');
  await click('command-back'); await commandDialog('Slash commands');
  assert.equal(await evaluate("document.querySelectorAll('#command-list button:disabled').length"), 0, 'Back immediately restores all menu choices during a pending request');
  assert.equal(await evaluate("document.getElementById('command-list').scrollTop === window.commandScroll"), true, 'Back preserves list scroll');
  await evaluate("document.querySelector('#command-list [data-value=thinking]').click()");
  await commandDialog('Thinking level');
  await click('command-back'); await commandDialog('Slash commands');
  await evaluate("window.fetch = window.originalCommandFetch; window.releaseTree(); delete window.releaseTree; delete window.originalCommandFetch;");
  await until(() => evaluate("!document.getElementById('send').disabled"), 'deferred request settles');
  assert.equal(await evaluate("document.querySelectorAll('#command-list button:disabled').length"), 0, 'old request completion does not disable the restored menu');
  // Opening Help again replaces the current root instead of adding another level.
  for (let attempt = 0; attempt < 3; attempt++) {
    await evaluate("document.querySelector('#command-list [data-value=help]').click()");
    await commandDialog('Slash commands');
    assert.equal(await evaluate("document.getElementById('command-back').hidden"), true, 'same-level Help navigation has no duplicate parent');
  }
  async function verifyListBoundaries(listId) {
    await evaluate(`document.querySelector('#${listId} button:not(:disabled)').focus()`);
    const first = await evaluate('document.activeElement.dataset.value');
    await arrow('ArrowUp'); await arrow('ArrowUp');
    assert.equal(await evaluate('document.activeElement.dataset.value'), first, `${listId} stops at first item`);
    await evaluate(`[...document.querySelectorAll('#${listId} button:not(:disabled)')].at(-1).focus()`);
    const last = await evaluate('document.activeElement.dataset.value');
    await arrow('ArrowDown'); await arrow('ArrowDown');
    assert.equal(await evaluate('document.activeElement.dataset.value'), last, `${listId} stops at last item`);
  }
  await verifyListBoundaries('command-list');
  await evaluate("document.getElementById('command-search').value = 'model'; document.getElementById('command-search').dispatchEvent(new Event('input')); document.querySelector('#command-list [data-value=model]').click()");
  await until(() => evaluate("document.getElementById('model-dialog').open"), 'model dialog from help');
  assert.equal(await evaluate("document.querySelectorAll('dialog[open]').length"), 1, 'model picker replaces Help instead of stacking dialogs');
  await verifyListBoundaries('models');
  await evaluate("document.querySelector('#model-dialog .dialog-back').click()");
  await until(() => evaluate("!document.getElementById('model-dialog').open"), 'Back from existing model picker');
  await commandDialog('Slash commands');
  assert.equal(await evaluate("document.getElementById('command-search').value"), 'model');
  assert.equal(await evaluate("document.querySelectorAll('#command-list button:disabled').length"), 0, 'Back from model picker restores active choices');
  for (const [name, id] of [['resume', 'session-dialog'], ['compact', 'compact-dialog'], ['hotkeys', 'help-dialog']]) {
    await evaluate(`document.getElementById('command-search').value = ${JSON.stringify(name)}; document.getElementById('command-search').dispatchEvent(new Event('input')); document.querySelector('#command-list [data-value=${name}]').click()`);
    await until(() => evaluate(`document.getElementById('${id}').open`), `${name} dialog from Help`);
    assert.equal(await evaluate("document.querySelectorAll('dialog[open]').length"), 1, `${name} uses a single visible dialog`);
    await evaluate(`document.querySelector('#${id} .dialog-back').click()`);
    await commandDialog('Slash commands');
    assert.equal(await evaluate("document.getElementById('command-back').hidden"), true, 'sibling dialogs do not accumulate in history');
  }
  await evaluate("document.getElementById('command-search').value = 'thinking'; document.getElementById('command-search').dispatchEvent(new Event('input')); document.querySelector('#command-list button').click()");
  await commandDialog('Thinking level');
  await evaluate("document.querySelector('#command-list [data-value=high]').click()");
  await until(() => f.state.thinking === 'high' && evaluate("!document.getElementById('command-dialog').open"), 'thinking selector applies');
  await slash('/thinking medium'); await until(() => f.state.thinking === 'medium', 'explicit thinking level');
  await slash('/name Browser command test');
  await until(() => evaluate("document.getElementById('session-name').textContent === 'Browser command test'"), 'rename command');
  await slash('/name'); await commandDialog('Rename session');
  await evaluate("document.getElementById('command-input').value = 'Test session'; document.querySelector('#command-content button[type=submit]').click()");
  await until(() => evaluate("!document.getElementById('command-dialog').open && document.getElementById('session-name').textContent === 'Test session'"), 'rename dialog');
  await slash('/model test/faux'); await until(() => evaluate("document.getElementById('model-dialog').open"), 'slash model picker');
  assert.equal(await evaluate("document.querySelectorAll('#models button').length"), 1);
  await verifyPickerOutline('models');
  await evaluate("document.getElementById('model-dialog').close()");
  await slash('/resume'); await until(() => evaluate("document.getElementById('session-dialog').open && document.querySelector('#session-list button')"), 'slash resume picker');
  await verifyPickerOutline('session-list');
  await evaluate("document.getElementById('session-dialog').close()");
  for (const [text, heading] of [['/tree', 'Session tree'], ['/fork', 'Fork from a user message'], ['/session', 'Session information'], ['/settings', 'Pi settings'], ['/scoped-models', 'Model cycle'], ['/changelog', 'Pi changelog'], ['/export', 'Export session']]) {
    await slash(text); await commandDialog(heading);
    await until(() => evaluate("!document.getElementById('command-content').textContent.includes('Loading…') && document.getElementById('command-content').children.length > 0"), heading + ' content');
    assert.equal(await evaluate("document.getElementById('command-error').hidden"), true);
    if (text === '/settings') {
      await evaluate("[...document.querySelectorAll('#command-content button')].find(button => button.textContent === 'Edit in Pi terminal').click()");
      await commandDialog('Continue in Pi terminal'); await click('command-back'); await commandDialog('Pi settings');
      assert.equal(await evaluate("document.querySelectorAll('#command-list button:not(:disabled)').length"), 0, 'Back preserves intentionally read-only settings');
      assert.equal(await evaluate("[...document.querySelectorAll('#command-content button')].find(button => button.textContent === 'Edit in Pi terminal').disabled"), false);
    }
    await closeCommand();
  }
  await slash('/tools'); await commandDialog('Available tools');
  await until(() => evaluate("Boolean(document.querySelector('#command-list [data-value=bash]'))"), 'tools loaded');
  await evaluate("document.querySelector('#command-list [data-value=bash]').click()");
  await evaluate("[...document.querySelectorAll('#command-content button')].find(button => button.textContent === 'Apply tool selection').click()");
  await until(() => f.state.activeTools.length === 1, 'tool selection applied');
  assert.deepEqual(f.state.activeTools, ['read']);
  await until(() => evaluate("!document.getElementById('command-dialog').open"), 'tools dialog closes');
  await slash('/login'); await commandDialog('Choose a provider');
  await until(() => evaluate("Boolean(document.querySelector('#command-list button'))"), 'provider list');
  await evaluate("document.querySelector('#command-list button').click()");
  await commandDialog('Continue in Pi terminal');
  await click('command-back'); await commandDialog('Choose a provider');
  await evaluate("document.querySelector('#command-list button').click()");
  await commandDialog('Continue in Pi terminal');
  await evaluate("[...document.querySelectorAll('#command-content button')].find(button => button.textContent === 'Prepare in terminal').click()");
  await until(() => f.state.editor === '/login test', 'terminal command prepared');
  assert.equal(f.state.calls.filter(c => c[0] === 'submit').length, 2, 'built-ins never reach the model');
  await closeCommand();
  await slash('/does-not-exist');
  await until(() => evaluate("document.getElementById('alerts').textContent.includes('Unknown command')"), 'unknown command error');
  assert.equal(await input(), '/does-not-exist', 'failed commands preserve the composer');
  await evaluate("document.getElementById('prompt').value = '/thi'; document.getElementById('prompt').focus(); document.getElementById('prompt').dispatchEvent(new Event('input'))");
  assert.equal(await evaluate("document.getElementById('command-suggestions').hidden"), false);
  await cdp('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9 });
  assert.equal(await input(), '/thinking ');
  await evaluate("document.getElementById('prompt').value = '/'; document.getElementById('prompt').dispatchEvent(new Event('input'))");
  await arrow('ArrowUp');
  assert.equal(await evaluate("document.getElementById('prompt').getAttribute('aria-activedescendant')"), 'slash-option-0');
  const suggestionCount = await evaluate("document.querySelectorAll('#command-suggestions button').length");
  for (let index = 0; index < suggestionCount + 2; index++) await arrow('ArrowDown');
  assert.equal(await evaluate("document.getElementById('prompt').getAttribute('aria-activedescendant')"), `slash-option-${suggestionCount - 1}`);
  for (let index = 0; index < suggestionCount + 2; index++) await arrow('ArrowUp');
  assert.equal(await evaluate("document.getElementById('prompt').getAttribute('aria-activedescendant')"), 'slash-option-0');
  const abortCount = f.state.calls.filter(call => call[0] === 'abort').length;
  await cdp('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
  assert.equal(await evaluate("document.getElementById('command-suggestions').hidden"), true);
  assert.equal(f.state.calls.filter(call => call[0] === 'abort').length, abortCount, 'Escape dismisses suggestions before aborting');
  await slash('/quit'); await commandDialog('Quit Pi'); await closeCommand();
  assert.equal(f.state.calls.some(call => call[0] === 'shutdown'), false, 'dismissal never shuts down Pi');
  results.push({ test: 'Slash command discovery, shared pickers, unclipped focus rings on desktop/mobile, explicit thinking, rename, tools, session views, terminal handoff, autocomplete, and unknown-command safety', status: 'pass' });
  // An unpersisted cancellation must never move to the end of the next task.
  bridge.update({ type: 'message_end', message: { role: 'assistant', content: [], stopReason: 'aborted', errorMessage: 'This operation was aborted' } }, f.ctx);
  f.state.idle = false;
  bridge.update({ type: 'agent_start' }, f.ctx);
  f.state.entries.push({ type: 'message', id: 'after-stop', timestamp: '2026-12-17T10:00:00.000Z', message: { role: 'user', content: 'Work after stopping' } });
  bridge.update({ type: 'message_update', message: { role: 'assistant', content: [{ type: 'text', text: 'New work is underway' }] } }, f.ctx);
  await until(() => evaluate("document.querySelector('.message.assistant:last-child')?.textContent.includes('New work is underway')"), 'new work after cancellation');
  assert.equal(await evaluate("document.getElementById('transcript').textContent.includes('This operation was aborted')"), false);
  assert.equal(await evaluate("document.querySelector('.message.assistant:last-child .danger') !== null"), false);
  f.state.idle = true;
  bridge.update({ type: 'agent_settled' }, f.ctx);
  results.push({ test: 'Pi history timing survives reload, offline prompt editing preserves drafts, expand scrolls to the end, and stopping does not leave a stale abort error', status: 'pass' });
  const section = '6-tools-delegation-policies-and-extensibility';
  const filler = Array(35).fill('Paragraph for anchor scrolling.\n').join('\n');
  const tokenlessPreview = `${server.origin}/preview.html?${new URLSearchParams({ path: 'root/other notes.md', cwd: `${profile}/explorer` })}#destination`;
  await writeFile(`${explorerRoot}/anchors.md`, `# Start\n\n[Jump](#${section})\n\n[Other file](other%20notes.md#destination)\n\n[Tokenless preview](${tokenlessPreview})\n\n${filler}\n## 6. Tools, Delegation, Policies, and Extensibility\n\n[Back to start](#start)\n\n### Repeated\n\n### Repeated\n\n${filler}`);
  await writeFile(`${explorerRoot}/other notes.md`, `# Other document\n\n${filler}\n## Destination\n\nAuthenticated destination.\n\n${filler}`);
  // Start without stored authentication, using the exact legacy fragment format.
  await evaluate("sessionStorage.removeItem('pi-web-token')");
  await cdp('Page.navigate', { url: `${server.origin}/preview.html?${new URLSearchParams({ path: `${explorerRoot}/anchors.md` })}#${section}#token=${server.token}` });
  await until(() => evaluate(`Boolean(document.getElementById(${JSON.stringify(section)})) && scrollY > 0`), 'legacy authenticated anchor preview');
  assert.equal(await evaluate('location.hash'), `#${section}`);
  assert.equal(await evaluate("sessionStorage.getItem('pi-web-token')"), server.token);
  assert.ok(await evaluate("Boolean(document.getElementById('repeated') && document.getElementById('repeated-1'))"));
  await until(() => evaluate("document.querySelectorAll('#content [data-file-candidate]').length === 0"), 'preview file links verified');
  const pageCount = (await cdp('Target.getTargets')).targetInfos.filter(target => target.type === 'page').length;
  await evaluate("[...document.querySelectorAll('#content a')].find(a => a.textContent === 'Back to start').click()");
  await until(() => evaluate("location.hash === '#start' && document.getElementById('start').getBoundingClientRect().top < 100"), 'same-document section link');
  assert.equal((await cdp('Target.getTargets')).targetInfos.filter(target => target.type === 'page').length, pageCount);
  await evaluate("[...document.querySelectorAll('#content a')].find(a => a.textContent === 'Jump').click()");
  await until(() => evaluate(`location.hash === '#${section}'`), 'section jump');
  await cdp('Page.reload');
  await until(() => evaluate(`Boolean(document.getElementById('${section}')) && scrollY > 0`), 'anchor survives reload');
  await evaluate("document.getElementById('toggle').click(); document.getElementById('toggle').click()");
  await until(() => evaluate(`document.getElementById('${section}').getBoundingClientRect().top < 100`), 'anchor survives source toggle');
  for (const label of ['Other file', 'Tokenless preview']) {
    await until(() => evaluate(`Boolean([...document.querySelectorAll('#content a[href]')].find(a => a.textContent === ${JSON.stringify(label)}))`), `clickable ${label}`);
    const destination = await evaluate(`[...document.querySelectorAll('#content a')].find(a => a.textContent === ${JSON.stringify(label)}).href`);
    assert.equal(new URL(destination).searchParams.has('token'), false);
    assert.equal(new URLSearchParams(new URL(destination).hash.slice(1)).get('anchor'), 'destination');
    await cdp('Runtime.evaluate', { expression: `[...document.querySelectorAll('#content a')].find(a => a.textContent === ${JSON.stringify(label)}).click()`, userGesture: true });
    const tab = await until(async () => (await cdp('Target.getTargets')).targetInfos.find(target => target.url.split('#')[0] === destination.split('#')[0]), `${label} tab`);
    const attached = await cdp('Target.attachToTarget', { targetId: tab.targetId, flatten: true });
    const inTab = async expression => (await cdp('Runtime.evaluate', { expression, returnByValue: true }, attached.sessionId)).result.value;
    await until(() => inTab("Boolean(document.getElementById('destination')) && scrollY > 0"), `${label} authenticated heading`);
    assert.equal(await inTab('location.hash'), '#destination');
    assert.equal(await inTab("sessionStorage.getItem('pi-web-token')"), server.token);
    await cdp('Target.closeTarget', { targetId: tab.targetId });
  }
  results.push({ test: 'Legacy anchor/token links, heading IDs, same-tab TOC links, reload/source toggle, authenticated cross-file and tokenless preview links in new tabs', status: 'pass' });
  const snippetFile = `${explorerRoot}/code-snippets.md`;
  await writeFile(snippetFile, `# Code snippets\n\n\`\`\`js\n${chatSnippet}\`\`\`\n\n\`\`\`sh\n${unfinishedSnippet}\n\`\`\``);
  await cdp('Page.navigate', { url: `${server.origin}/preview.html?${new URLSearchParams({ path: snippetFile })}#token=${server.token}` });
  await until(() => evaluate("document.querySelectorAll('#content .copy-code').length === 2"), 'Markdown snippet copy controls');
  await verifyCodeCopy('#content .code-block:first-of-type', chatSnippet);
  await verifyCodeCopy('#content .code-block:last-child', unfinishedSnippet + '\n');
  // Exercise the no-hover branch on every platform, including desktop macOS.
  await cdp('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 1 });
  try {
    assert.equal(await evaluate("matchMedia('(hover: none)').matches"), true);
    await verifyCodeCopy('#content .code-block:first-of-type', chatSnippet);
    await verifyCodeCopy('#content .code-block:last-child', unfinishedSnippet + '\n');
    results.push({ test: 'No-hover copy controls stay visible and copy complete snippets without pointer hover', status: 'pass' });
  } finally {
    await cdp('Emulation.setTouchEmulationEnabled', { enabled: false });
  }
  await evaluate("document.querySelector('#content .copy-code').focus()");
  await until(() => evaluate("getComputedStyle(document.activeElement).opacity === '1'"), 'keyboard-accessible copy icon');
  await cdp('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, text: '\r' });
  await cdp('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });
  await until(async () => await evaluate('navigator.clipboard.readText()') === chatSnippet, 'keyboard code copy');
  await evaluate("window.originalWriteText = navigator.clipboard.writeText; navigator.clipboard.writeText = async () => { throw new Error('Denied'); }; document.querySelector('#content .copy-code').click()");
  await until(() => evaluate("[...document.querySelectorAll('.toast-message')].some(n => n.textContent.startsWith('Copy unavailable.'))"), 'clipboard failure notice');
  await evaluate('navigator.clipboard.writeText = window.originalWriteText; delete window.originalWriteText');
  results.push({ test: 'Hover and keyboard code copying in chat, streamed fences, tool output and Markdown previews; multiple snippets, exact whitespace and clipboard failures', status: 'pass' });
  const mathFixture = await readFile(`${root}test/fixtures/tidal-forces.md`, 'utf8');
  const diagramFixture = await readFile(`${root}test/fixtures/diagrams.md`, 'utf8');
  await cdp('Page.navigate', { url: `${server.origin}/preview.html?${new URLSearchParams({ path: `${root}test/fixtures/diagrams.md` })}#token=${server.token}` });
  await until(() => evaluate("document.querySelectorAll('.diagram-block[data-rendered=true]').length === 2 && document.querySelectorAll('.diagram-block[data-rendered=error]').length === 1"), 'sequence/flowchart diagrams and invalid-source fallback');
  assert.equal(await evaluate("document.querySelectorAll('iframe.diagram-preview').length"), 3);
  assert.equal(await evaluate("document.querySelector('.diagram-preview').getAttribute('sandbox')"), 'allow-scripts');
  assert.equal(await evaluate("document.querySelector('.diagram-preview').contentDocument"), null, 'diagram cannot access authenticated document origin');
  assert.equal(await evaluate("document.querySelector('.diagram-source').open"), false);
  await evaluate("document.querySelector('.diagram-source').open = true");
  await verifyCodeCopy('.diagram-source .code-block', 'sequenceDiagram\n    participant Browser\n    participant Pi\n    Browser->>Pi: Send prompt\n    Pi-->>Browser: Stream response\n');
  assert.equal(await evaluate("document.querySelector('.diagram-block[data-rendered=error] .diagram-source').open"), true);
  assert.match(await evaluate("document.querySelector('#content > .prose > .code-block pre').textContent"), /This remains code/);
  await evaluate("document.querySelector('.diagram-source').open = false; scrollTo(0, 0)");
  await cdp('Page.captureScreenshot', { format: 'png' }).then(result => writeFile(`${out}/mermaid-preview.png`, Buffer.from(result.data, 'base64')));
  await evaluate("document.getElementById('toggle').click()");
  assert.equal(await evaluate("document.querySelector('.source-code').textContent"), diagramFixture);
  assert.equal(await evaluate("document.querySelectorAll('.diagram-preview').length"), 0);
  await evaluate("document.getElementById('toggle').click()");
  await until(() => evaluate("document.querySelectorAll('.diagram-block[data-rendered=true]').length === 2"), 'diagrams restored after source toggle');
  results.push({ test: 'Offline Mermaid sequence and flowchart previews, isolated rendering, source copying, invalid syntax fallback and source toggle', status: 'pass' });
  const expectedMath = [...mathFixture.matchAll(/\$\$[\s\S]+?\$\$|\$[^$\n]+?\$/g)].length;
  await cdp('Page.navigate', { url: `${server.origin}/preview.html?${new URLSearchParams({ path: `${root}test/fixtures/tidal-forces.md` })}#token=${server.token}` });
  await until(() => evaluate("document.querySelectorAll('#content math').length > 0"), 'tidal equations');
  assert.equal(await evaluate("document.querySelectorAll('#content math').length"), expectedMath);
  assert.equal(await evaluate("document.querySelectorAll('.equation-error').length"), 0);
  assert.ok(await evaluate("document.querySelectorAll('mfrac').length > 0 && document.querySelectorAll('mtable').length > 0"));
  await evaluate('document.fonts.ready');
  await evaluate("document.querySelector('.equation-display').scrollIntoView({ block: 'start' })");
  await cdp('Page.captureScreenshot', { format: 'png' }).then(result => writeFile(`${out}/tidal-equations.png`, Buffer.from(result.data, 'base64')));
  await evaluate("document.getElementById('toggle').click()");
  assert.equal(await evaluate("document.getElementById('content').textContent"), mathFixture);
  await evaluate("document.getElementById('toggle').click()");
  assert.equal(await evaluate("document.querySelectorAll('#content math').length"), expectedMath);
  const edgeMath = await evaluate(`(async () => {
    const { prose } = await import('/prose.js');
    const node = prose(${JSON.stringify('Inline $x^2$ and ` $code$ `\n\n```tex\n$x$\n```\n\n$$\n\\notACommand{x}\n$$')}, { checkFiles: false });
    return { math: node.querySelectorAll('math').length, errors: node.querySelectorAll('.equation-error').length, code: node.querySelector('pre').textContent };
  })()`);
  assert.equal(edgeMath.math, 1);
  assert.equal(edgeMath.errors, 1);
  assert.match(edgeMath.code, /\$x\$/);
  results.push({ test: 'Tidal document equations, fractions, aligned groups, source toggle, code exclusions and invalid math fallback', status: 'pass', equations: expectedMath });
  const openSource = async filename => {
    await cdp('Page.navigate', { url: `${server.origin}/preview.html?${new URLSearchParams({ path: `${root}test/fixtures/${filename}` })}#token=${server.token}` });
    await until(() => evaluate("Boolean(document.querySelector('.source-code'))"), `source preview ${filename}`);
    assert.equal(await evaluate("document.querySelector('.source-code').textContent"), await readFile(`${root}test/fixtures/${filename}`, 'utf8'));
  };
  await openSource('nesting.py');
  await verifyCodeCopy('#content .code-block', await readFile(`${root}test/fixtures/nesting.py`, 'utf8'));
  assert.equal(await evaluate("document.getElementById('highlight-mode').value"), 'nesting');
  assert.ok(await evaluate("new Set([...document.querySelectorAll('[data-depth]')].map(n => n.dataset.depth)).size >= 4"));
  for (const theme of ['light', 'dark']) {
    await cdp('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: theme }] });
    const colors = await evaluate("[...document.querySelectorAll('#color-legend span')].map(n => getComputedStyle(n).color)");
    assert.equal(new Set(colors).size, 5);
    assert.equal(colors[0], theme === 'light' ? 'rgb(23, 86, 169)' : 'rgb(128, 186, 255)');
    await cdp('Page.captureScreenshot', { format: 'png' }).then(result => writeFile(`${out}/python-nesting-${theme}.png`, Buffer.from(result.data, 'base64')));
  }
  await evaluate("document.getElementById('highlight-mode').value = 'standard'; document.getElementById('highlight-mode').dispatchEvent(new Event('change'))");
  assert.ok(await evaluate("Boolean(document.querySelector('.hljs-keyword')) && !document.querySelector('[data-depth]')"));
  await verifyCodeCopy('#content .code-block', await readFile(`${root}test/fixtures/nesting.py`, 'utf8'));
  assert.equal(await evaluate("document.querySelector('.source-code').textContent"), await readFile(`${root}test/fixtures/nesting.py`, 'utf8'));
  await cdp('Page.captureScreenshot', { format: 'png' }).then(result => writeFile(`${out}/python-standard-dark.png`, Buffer.from(result.data, 'base64')));
  await openSource('nesting.json');
  assert.equal(await evaluate("document.getElementById('highlight-mode').value"), 'standard');
  assert.ok(await evaluate("Boolean(document.querySelector('.hljs-attr'))"));
  await evaluate("document.getElementById('highlight-mode').value = 'nesting'; document.getElementById('highlight-mode').dispatchEvent(new Event('change'))");
  const jsonDepths = await evaluate("[...document.querySelectorAll('[data-depth]')].map(n => ({ text: n.textContent, depth: Number(n.dataset.depth) }))");
  assert.equal(jsonDepths.find(n => n.text.includes('\"project\"')).depth, 0);
  assert.equal(jsonDepths.find(n => n.text.includes('\"settings\"')).depth, 2);
  assert.equal(jsonDepths.find(n => n.text.includes('\"enabled\"')).depth, 4);
  assert.equal(jsonDepths.find(n => n.text.includes('true')).depth, 5);
  for (const theme of ['light', 'dark']) {
    await cdp('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: theme }] });
    await cdp('Page.captureScreenshot', { format: 'png' }).then(result => writeFile(`${out}/json-nesting-${theme}.png`, Buffer.from(result.data, 'base64')));
  }
  const safeCode = await evaluate(`(async () => {
    const { highlightedCode } = await import('/highlighting.js');
    const source = '<script>alert(1)</script>';
    return ['standard', 'nesting'].map(mode => { const node = highlightedCode(source, 'xml', mode); return { text: node.textContent, scripts: node.querySelectorAll('script').length }; });
  })()`);
  assert.deepEqual(safeCode, [{ text: '<script>alert(1)</script>', scripts: 0 }, { text: '<script>alert(1)</script>', scripts: 0 }]);
  results.push({ test: 'Python/JSON depth colors, standard Highlight.js, persistent toggle, exact source, light/dark palettes and safe markup', status: 'pass' });
  const htmlListener = await cdp('Page.addScriptToEvaluateOnNewDocument', { source: "window.addEventListener('message', event => { if (event.data?.previewTest) window.htmlPreviewResult = event.data; });" });
  const htmlSource = await readFile(`${root}test/fixtures/preview.html`, 'utf8');
  await cdp('Page.navigate', { url: `${server.origin}/preview.html?${new URLSearchParams({ path: `${root}test/fixtures/preview.html` })}#token=${server.token}` });
  await until(() => evaluate("Boolean(document.querySelector('iframe.html-preview'))"), 'HTML iframe');
  await until(() => evaluate('Boolean(window.htmlPreviewResult)'), 'rendered HTML script and document');
  const frameResult = await evaluate('window.htmlPreviewResult');
  assert.equal(frameResult.heading, 'Rendered HTML preview');
  assert.equal(frameResult.color, 'rgb(20, 90, 160)');
  await cdp('Page.removeScriptToEvaluateOnNewDocument', { identifier: htmlListener.identifier });
  assert.equal(await evaluate('document.body.dataset.previewEscaped'), undefined);
  assert.equal(await evaluate("document.getElementById('highlight-controls').hidden"), true);
  await evaluate("document.getElementById('toggle').click()");
  assert.equal(await evaluate("document.querySelector('.source-code').textContent"), htmlSource);
  assert.ok(await evaluate("document.querySelectorAll('[data-depth]').length > 2"));
  await evaluate("document.getElementById('highlight-mode').value = 'standard'; document.getElementById('highlight-mode').dispatchEvent(new Event('change'))");
  assert.ok(await evaluate("Boolean(document.querySelector('.hljs-tag'))"));
  await evaluate("document.getElementById('toggle').click()");
  assert.ok(await evaluate("Boolean(document.querySelector('iframe.html-preview'))"));
  results.push({ test: 'HTML native rendering, relative CSS, isolated scripts, source toggle and both highlighting modes', status: 'pass' });
  // Decode a fixed, validated VP8 clip. Recording a canvas for 300 ms here
  // made this test depend on headless capture/encoder scheduling on the runner.
  const png = await evaluate(`(() => {
    const canvas = document.createElement('canvas'); canvas.width = 160; canvas.height = 90;
    const ctx = canvas.getContext('2d'); ctx.fillStyle = '#80baff'; ctx.fillRect(0, 0, 160, 90);
    return canvas.toDataURL('image/png').split(',')[1];
  })()`);
  await writeFile(`${out}/native-image.png`, Buffer.from(png, 'base64'));
  await copyFile(`${root}test/fixtures/native-video.webm`, `${out}/native-video.webm`);
  for (const [name, selector] of [['native-image.png', 'img'], ['native-video.webm', 'video']]) {
    await cdp('Page.navigate', { url: `${server.origin}/preview.html?${new URLSearchParams({ path: `${out}/${name}` })}#token=${server.token}` });
    await until(() => evaluate(`location.pathname.startsWith('/media/') && Boolean(document.querySelector('${selector}'))`), `native ${selector} viewer`);
    try {
      // Request media loading explicitly rather than relying on native autoplay
      // policy, which varies across Chrome versions and headless environments.
      if (selector === 'video') await evaluate("document.querySelector('video').preload = 'auto'; document.querySelector('video').load()");
      await until(() => evaluate(selector === 'img' ? "document.querySelector('img').naturalWidth === 160" : "document.querySelector('video').readyState >= 1"), `native ${selector} decoding`);
    } catch (error) {
      const state = await evaluate(`(() => {
        const video = document.querySelector('video');
        return { html: document.body.innerHTML, readyState: video?.readyState, networkState: video?.networkState,
          currentSrc: video?.currentSrc, paused: video?.paused, duration: video?.duration,
          width: video?.videoWidth, height: video?.videoHeight, error: video?.error && { code: video.error.code, message: video.error.message } };
      })()`);
      await writeFile(`${out}/media-diagnostics.json`, JSON.stringify({ state, events: mediaDiagnostics }, null, 2));
      throw new Error(`${error.message}: ${JSON.stringify(state)}`);
    }
    assert.equal(await evaluate("Boolean(document.querySelector('#highlight-controls, #toggle, .file-preview'))"), false);
    if (selector === 'video') {
      assert.ok(await evaluate("document.querySelector('video').controls"));
      assert.deepEqual(await evaluate("({ width: document.querySelector('video').videoWidth, height: document.querySelector('video').videoHeight })"), { width: 160, height: 90 });
      assert.equal(await evaluate("document.querySelector('video').duration"), 2);
    }
  }
  results.push({ test: 'Native image and video documents decode correctly with no app preview controls', status: 'pass' });
  assert.deepEqual(exceptions, []);
  results.push({ test: 'browser controls, safe rendering, streaming, reload without replay', status: 'pass' });
  results.push({ test: 'Arrow Up recall, draft preservation, recall after reload, thinking animation, idle reset and reduced motion', status: 'pass' });
  results.push({ test: 'Bidirectional multi-prompt history, oldest/newest boundaries, multiline draft and caret restoration, recalled edits and empty draft', status: 'pass' });
  results.push({ test: 'Multiline caret movement precedes history navigation in both directions; selections keep native behavior', status: 'pass' });
  results.push({ test: 'Repeated Up on the first line of the oldest history entry preserves text and caret', status: 'pass' });
  results.push({ test: 'Down enters newer multiline history on its first line and traverses each line before restoring the draft', status: 'pass' });
  results.push({ test: 'History switches preserve character column in both directions, clamp short lines, and restore the draft caret', status: 'pass' });
  await writeFile(`${out}/browser-results.json`, JSON.stringify(results, null, 2));
  console.log(JSON.stringify(results, null, 2));
} catch (error) {
  await writeFile(`${out}/browser-results.json`, JSON.stringify({ passed: results, failure: error.stack, mediaDiagnostics }, null, 2));
  throw error;
} finally {
  socket?.close(); chrome.kill('SIGTERM'); await server.close();
}
