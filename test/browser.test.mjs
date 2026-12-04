import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import sharp from 'sharp';
import WebSocket from 'ws';
import { createRelay } from '../server.mjs';

const chromeBinary = process.env.CHECKIN_CHROME_BIN;

async function waitUntil(action, label) {
  for (let attempt = 0; attempt < 80; attempt++) {
    const result = await action();
    if (result) return result;
    await delay(100);
  }
  throw new Error(label);
}

const browserTest = {
  skip: chromeBinary ? false : 'Defina CHECKIN_CHROME_BIN para testar com uma câmera simulada no Chrome',
  timeout: 30_000,
};

async function simulateBrowser(t, iphone, blockStream = false) {
  const profile = await mkdtemp(join(tmpdir(), 'checkin-browser-test-'));
  const url = 'http://127.0.0.1:18482';
  const operatorToken = 'N4t4L7';
  const bridgeToken = 'simulacao-bridge-token-distinto-01234567';
  const relay = createRelay({ origin: url, operatorToken, bridgeToken });
  const requests = [];
  const [serve] = relay.listeners('request');
  relay.off('request', serve);
  relay.on('request', (request, response) => {
    requests.push(`${request.method} ${request.url}`);
    if (blockStream && request.url === '/api/station/stream') {
      response.writeHead(503).end();
      return;
    }
    serve(request, response);
  });
  let bridge;
  let chrome;
  let devtools;
  t.after(async () => {
    devtools?.terminate();
    bridge?.terminate();
    relay.close();
    chrome?.kill();
    await delay(400);
    await rm(profile, { force: true, recursive: true, maxRetries: 4 }).catch(() => {});
  });
  relay.listen(18482, '127.0.0.1');
  await once(relay, 'listening');

  const icon = await readFile(new URL('../public/icon.png', import.meta.url));
  const screenshot = iphone
    ? await sharp(icon).extend({ top: 256, bottom: 256, left: 0, right: 0, background: '#f2f5f1' }).jpeg().toBuffer()
    : icon;
  const frames = [];
  const messages = [];
  bridge = new WebSocket(url.replace('http:', 'ws:') + '/bridge', {
    headers: { Authorization: `Bearer ${bridgeToken}` },
  });
  bridge.on('message', (data, binary) => {
    if (binary) {
      frames.push(data);
      return;
    }
    const message = JSON.parse(data);
    messages.push(message);
    if (message.type === 'operator' && message.connected) {
      const header = Buffer.alloc(4);
      header.writeUInt32BE(message.session);
      bridge.send(Buffer.concat([header, screenshot]));
    }
  });
  await once(bridge, 'open');

  chrome = spawn(chromeBinary, [
    '--headless=new', '--disable-gpu', '--no-first-run', '--remote-debugging-port=0',
    `--user-data-dir=${profile}`, '--use-fake-ui-for-media-stream',
    '--use-fake-device-for-media-stream', 'about:blank',
  ], { stdio: 'ignore', windowsHide: true });
  chrome.on('error', () => {});
  const discovery = await waitUntil(
    () => readFile(join(profile, 'DevToolsActivePort'), 'utf8').catch(() => ''),
    'O Chrome não iniciou',
  );
  const debugPort = discovery.split(/\r?\n/)[0];
  const pages = await fetch(`http://127.0.0.1:${debugPort}/json/list`).then(response => response.json());
  devtools = new WebSocket(pages.find(page => page.type === 'page').webSocketDebuggerUrl);
  await once(devtools, 'open');
  let sequence = 0;
  const pending = new Map();
  devtools.on('message', buffer => {
    const event = JSON.parse(buffer);
    pending.get(event.id)?.(event);
    pending.delete(event.id);
  });
  function cdp(method, params) {
    const id = ++sequence;
    return new Promise((resolve, reject) => {
      pending.set(id, event => event.error ? reject(new Error(event.error.message)) : resolve(event.result));
      devtools.send(JSON.stringify({ id, method, params }));
    });
  }
  async function evaluate(expression) {
    const response = await cdp('Runtime.evaluate', { expression, returnByValue: true, userGesture: true });
    if (response.exceptionDetails) throw new Error(response.exceptionDetails.text);
    return response.result.value;
  }
  await cdp('Emulation.setDeviceMetricsOverride', {
    width: 390, height: 844, deviceScaleFactor: 1, mobile: true,
  });
  if (iphone) {
    await cdp('Emulation.setUserAgentOverride', {
      userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 Version/18.0 Mobile/15E148 Safari/604.1',
    });
    await cdp('Page.addScriptToEvaluateOnNewDocument', {
      source: 'globalThis.WebSocket = class { constructor() { throw new Error("WebSocket indisponível"); } };',
    });
  }
  await cdp('Page.navigate', { url });
  await waitUntil(
    () => evaluate('document.readyState === "complete" && Boolean(document.querySelector("#connect"))'),
    'A página não abriu',
  );
  assert.equal(await evaluate('document.title'), 'Check-in do Festival');
  assert.ok(await evaluate(`(() => {
    const card = document.querySelector('.login-card').getBoundingClientRect();
    return Math.abs((card.left + card.right) / 2 - innerWidth / 2) < 2
      && Math.abs((card.top + card.bottom) / 2 - innerHeight / 2) < 2;
  })()`));
  assert.equal(await evaluate('document.querySelector("#start").hidden'), true);
  await evaluate('document.querySelector("#toggle-code").click()');
  assert.equal(await evaluate('document.querySelector("#code").type'), 'text');
  assert.equal(await evaluate('document.querySelector("#toggle-code").getAttribute("aria-label")'), 'Ocultar código');
  await evaluate('document.querySelector("#toggle-code").click()');
  assert.equal(await evaluate('document.querySelector("#code").type'), 'password');
  await evaluate(`document.querySelector("#code").value = ${JSON.stringify(operatorToken)};
    document.querySelector("#connect").click();`);
  await waitUntil(
    () => evaluate('!document.querySelector("#start").disabled && document.querySelector("#screen").naturalWidth === 512'),
    'A tela simulada do Android não apareceu',
  );
  assert.equal(await evaluate('document.querySelector("#badge-text").textContent'), 'Ao vivo');
  if (iphone) {
    assert.ok(requests.includes('GET /api/station/stream'));
    assert.equal(requests.includes('GET /api/station'), blockStream);
    assert.equal(await evaluate('document.querySelector("#station").dataset.fullscreen'), 'true');
    assert.equal(await evaluate('getComputedStyle(document.querySelector("#station-toolbar")).display'), 'none');
    const bounds = await evaluate(`(() => {
      const rect = document.querySelector('#screen').getBoundingClientRect();
      return { x: rect.left + rect.width * .25, y: rect.top + rect.height * .5,
        imageWidth: rect.width, imageHeight: rect.height, viewport: innerHeight };
    })()`);
    assert.ok(bounds.imageHeight >= bounds.viewport * .9);
    assert.equal(Math.round(bounds.imageHeight / bounds.imageWidth), 2);
    await cdp('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: bounds.x, y: bounds.y }] });
    await cdp('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    const tap = await waitUntil(() => messages.find(message => message.type === 'tap'), 'O toque em tela cheia não chegou');
    assert.ok(Math.abs(tap.x - .25) < .02 && Math.abs(tap.y - .5) < .02);
    await evaluate('document.querySelector("#screen-menu").click()');
    assert.equal(await evaluate('document.querySelector("#screen-menu").getAttribute("aria-expanded")'), 'true');
    await evaluate('document.querySelector("#fullscreen").click()');
    assert.equal(await evaluate('document.querySelector("#station").dataset.fullscreen'), 'false');
  }
  await evaluate('document.querySelector("#start").click()');
  await waitUntil(() => frames.length >= 3, 'A câmera simulada não enviou quadros');
  assert.ok(frames.every(frame => frame[0] === 255 && frame[1] === 216 && frame.at(-1) === 217));
  assert.equal(await evaluate('document.querySelector("#preview").srcObject.active'), true);
  await evaluate('document.querySelector("#stop").click()');
  await waitUntil(
    () => messages.filter(message => message.type === 'camera').at(-1)?.active === false,
    'A parada da câmera não chegou à ponte',
  );
  assert.equal(await evaluate('document.querySelector("#preview").srcObject'), null);
  await cdp('Page.reload');
  await waitUntil(
    () => evaluate('document.querySelector("#login")?.hidden && document.querySelector("#screen").naturalWidth === 512'),
    'A página não recuperou a sessão depois de recarregar',
  );
  assert.equal(await evaluate('document.querySelector("#code").value'), '');
  assert.equal(await evaluate('sessionStorage.getItem("checkin-festival-session").length'), 43);
  if (iphone) await evaluate('document.querySelector("#screen-menu").click()');
  await evaluate('document.querySelector("#disconnect").click()');
  await waitUntil(() => evaluate('!document.querySelector("#login").hidden'), 'O botão Sair não encerrou a sessão');
  assert.equal(await evaluate('sessionStorage.getItem("checkin-festival-session")'), null);
}

test('exibe a tela e envia a câmera simulada via WebSocket no Chrome', browserTest, t => simulateBrowser(t, false));
test('exibe a tela e envia a câmera simulada pelo fluxo contínuo de iPhone', browserTest, t => simulateBrowser(t, true));
test('mantém a tela do iPhone quando a rede bloqueia o fluxo contínuo', browserTest, t => simulateBrowser(t, true, true));
