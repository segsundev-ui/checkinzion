import assert from 'node:assert/strict';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import WebSocket from 'ws';
import { createRelay } from '../server.mjs';

const operatorToken = 'operator-station-token-exclusivo-123456';
const bridgeToken = 'bridge-station-token-exclusivo-12345678';
const origin = 'http://127.0.0.1';
const signedImage = Buffer.from('ffd801020304ffd9', 'hex');
const screenImage = await readFile(new URL('../public/icon.png', import.meta.url));

async function station(t, stations) {
  const relay = createRelay({ operatorToken, bridgeToken, origin, stations });
  relay.listen(0, '127.0.0.1');
  await once(relay, 'listening');
  const url = `http://127.0.0.1:${relay.address().port}`;
  const peers = [];
  t.after(async () => {
    for (const peer of peers) peer.terminate();
    await new Promise((resolve, reject) => relay.close(error => error ? reject(error) : resolve()));
  });

  async function connect(path, headers) {
    const peer = new WebSocket(url.replace('http:', 'ws:') + path, { headers });
    peers.push(peer);
    const inbox = [];
    peer.on('message', (data, binary) => inbox.push(binary ? data : JSON.parse(data)));
    await once(peer, 'open');
    return {
      peer,
      inbox,
      send: data => peer.send(Buffer.isBuffer(data) ? data : JSON.stringify(data)),
      async take() {
        for (let i = 0; i < 100 && !inbox.length; i++) await delay(10);
        assert.ok(inbox.length, 'Esperava uma mensagem do serviço');
        return inbox.shift();
      },
    };
  }
  return {
    url,
    browser: (source = origin, id = 'festival') => connect(`/station?station=${id}`, { Origin: source }),
    bridge: (token = bridgeToken, id = 'festival') =>
      connect(`/bridge?station=${id}`, { Authorization: `Bearer ${token}` }),
  };
}

test('simula o iPhone enviando quadros e recebendo a tela do Android', async t => {
  const service = await station(t);
  const android = await service.bridge();
  assert.deepEqual(await android.take(), { type: 'operator', connected: false });
  const iphone = await service.browser();
  iphone.send({ type: 'authenticate', token: operatorToken });
  assert.deepEqual(await iphone.take(), { type: 'authenticated', bridge: true });
  assert.deepEqual(await android.take(), { type: 'operator', connected: true });

  iphone.send(signedImage);
  iphone.send({ type: 'camera', active: true });
  assert.deepEqual(await android.take(), { type: 'camera', active: true });
  iphone.send(Buffer.from('quadro inválido'));
  iphone.send(signedImage);
  assert.deepEqual(await android.take(), signedImage);
  android.send(screenImage);
  assert.deepEqual(await iphone.take(), screenImage);
  iphone.send({ type: 'tap', x: 1.2, y: 0.3 });
  iphone.send({ type: 'tap', x: 0.45, y: 0.3 });
  assert.deepEqual(await android.take(), { type: 'tap', x: 0.45, y: 0.3 });
  iphone.send({ type: 'camera', active: false });
  assert.deepEqual(await android.take(), { type: 'camera', active: false });
  iphone.send(signedImage);
  iphone.peer.close();
  assert.deepEqual(await android.take(), { type: 'operator', connected: false });
  assert.equal(android.inbox.length, 0);
});

test('rejeita chaves, origem e segundo operador inválidos', async t => {
  const service = await station(t);
  await assert.rejects(service.browser('https://outro.example'), /403/);
  await assert.rejects(service.bridge(operatorToken), /401/);
  const unauthorized = await service.browser();
  unauthorized.send({ type: 'authenticate', token: bridgeToken });
  const [wrongCode] = await once(unauthorized.peer, 'close');
  assert.equal(wrongCode, 1008);
  const second = await service.browser();
  second.send({ type: 'authenticate', token: operatorToken });
  assert.deepEqual(await second.take(), { type: 'authenticated', bridge: false });
  const concurrent = await service.browser();
  concurrent.send({ type: 'authenticate', token: operatorToken });
  const [code, reason] = await once(concurrent.peer, 'close');
  assert.equal(code, 1008);
  assert.equal(reason.toString(), 'Estação em uso');
});

test('recupera a ponte depois de uma queda e exige reabrir a câmera', async t => {
  const service = await station(t);
  const iphone = await service.browser();
  iphone.send({ type: 'authenticate', token: operatorToken });
  assert.deepEqual(await iphone.take(), { type: 'authenticated', bridge: false });
  const android = await service.bridge();
  assert.deepEqual(await iphone.take(), { type: 'bridge', connected: true });
  assert.deepEqual(await android.take(), { type: 'operator', connected: true });
  iphone.send({ type: 'camera', active: true });
  assert.deepEqual(await android.take(), { type: 'camera', active: true });
  android.peer.terminate();
  assert.deepEqual(await iphone.take(), { type: 'bridge', connected: false });
  const recovered = await service.bridge();
  assert.deepEqual(await iphone.take(), { type: 'bridge', connected: true });
  assert.deepEqual(await recovered.take(), { type: 'operator', connected: true });
  iphone.send(signedImage);
  iphone.send({ type: 'camera', active: true });
  assert.deepEqual(await recovered.take(), { type: 'camera', active: true });
});

test('serve a tela, o ícone, o manifesto e o health check', async t => {
  const { url } = await station(t);
  const page = await fetch(url);
  assert.match(await page.text(), /Check-in do Festival/);
  assert.match(page.headers.get('Permissions-Policy'), /camera=\(self\)/);
  const manifest = await fetch(url + '/manifest.webmanifest').then(response => response.json());
  assert.equal(manifest.display, 'standalone');
  assert.equal((await fetch(url + manifest.icons[0].src)).headers.get('Content-Type'), 'image/png');
  assert.equal(await fetch(url + '/healthz').then(response => response.text()), 'ok');
  assert.equal((await fetch(url + '/.env')).status, 404);
});

test('mantém câmeras e telas separadas entre duas estações', async t => {
  const otherOperator = 'operador-exclusivo-segunda-estacao-a123';
  const otherBridge = 'ponte-exclusiva-segunda-estacao-b12345';
  const service = await station(t, [
    { id: 'festival', operatorToken, bridgeToken },
    { id: 'portao-b', operatorToken: otherOperator, bridgeToken: otherBridge },
  ]);
  await assert.rejects(service.bridge(bridgeToken, 'portao-b'), /401/);
  const firstBridge = await service.bridge();
  const secondBridge = await service.bridge(otherBridge, 'portao-b');
  await firstBridge.take();
  await secondBridge.take();
  const firstPhone = await service.browser();
  const secondPhone = await service.browser(origin, 'portao-b');
  firstPhone.send({ type: 'authenticate', token: operatorToken });
  secondPhone.send({ type: 'authenticate', token: otherOperator });
  await firstPhone.take();
  await secondPhone.take();
  await firstBridge.take();
  await secondBridge.take();

  firstPhone.send({ type: 'camera', active: true });
  firstPhone.send(signedImage);
  assert.deepEqual(await firstBridge.take(), { type: 'camera', active: true });
  assert.deepEqual(await firstBridge.take(), signedImage);
  secondBridge.send(screenImage);
  assert.deepEqual(await secondPhone.take(), screenImage);
  assert.equal(firstPhone.inbox.length, 0);
  assert.equal(secondBridge.inbox.length, 0);
});
