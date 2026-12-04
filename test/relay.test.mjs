import assert from 'node:assert/strict';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import WebSocket from 'ws';
import { createRelay } from '../server.mjs';

const operatorToken = 'N4t4L7';
const bridgeToken = 'bridge-station-token-exclusivo-12345678';
const origin = 'http://127.0.0.1';
const signedImage = Buffer.from('ffd801020304ffd9', 'hex');
const screenImage = await readFile(new URL('../public/icon.png', import.meta.url));

function screenFrame(session, image = screenImage) {
  const header = Buffer.alloc(4);
  header.writeUInt32BE(session);
  return Buffer.concat([header, image]);
}

async function acceptedSession(phone) {
  const response = await phone.take();
  assert.equal(response.type, 'authenticated');
  assert.match(response.sessionToken, /^[a-zA-Z0-9_-]{43}$/);
  return response.sessionToken;
}

async function station(t, stations) {
  const relay = createRelay({ operatorToken, bridgeToken, origin, stations });
  relay.listen(0, '127.0.0.1');
  await once(relay, 'listening');
  const url = `http://127.0.0.1:${relay.address().port}`;
  const peers = [];
  t.after(async () => {
    for (const peer of peers) peer.terminate();
    relay.closeAllConnections();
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
    browser: (source = origin) => connect('/station', { Origin: source }),
    bridge: (token = bridgeToken, id = 'festival', camera = true) =>
      connect(`/bridge?station=${id}&camera=${camera ? 1 : 0}`, { Authorization: `Bearer ${token}` }),
  };
}

test('simula o iPhone enviando quadros e recebendo a tela do Android', async t => {
  const service = await station(t);
  const android = await service.bridge();
  assert.deepEqual(await android.take(), { type: 'operator', connected: false });
  const iphone = await service.browser();
  iphone.send({ type: 'authenticate', token: operatorToken });
  await acceptedSession(iphone);
  assert.deepEqual(await iphone.take(), { type: 'bridge', connected: true });
  const assignment = await android.take();
  assert.deepEqual(assignment, { type: 'operator', connected: true, session: 1 });

  iphone.send(signedImage);
  iphone.send({ type: 'camera', active: true });
  assert.deepEqual(await android.take(), { type: 'camera', active: true });
  iphone.send(Buffer.from('quadro inválido'));
  iphone.send(signedImage);
  assert.deepEqual(await android.take(), signedImage);
  android.send(screenFrame(assignment.session));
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

test('rejeita origem e chaves inválidas e limita tentativas de código', async t => {
  const service = await station(t);
  await assert.rejects(service.browser('https://outro.example'), /403/);
  await assert.rejects(service.bridge(operatorToken), /401/);
  for (let i = 0; i < 10; i++) {
    const unauthorized = await service.browser();
    unauthorized.send({ type: 'authenticate', token: bridgeToken });
    const [wrongCode, reason] = await once(unauthorized.peer, 'close');
    assert.equal(wrongCode, 1008);
    assert.equal(reason.toString(), 'Código inválido');
  }
  const blocked = await service.browser();
  blocked.send({ type: 'authenticate', token: operatorToken });
  const [code, reason] = await once(blocked.peer, 'close');
  assert.equal(code, 1008);
  assert.match(reason.toString(), /Muitas tentativas/);
});

test('recupera a ponte depois de uma queda e exige reabrir a câmera', async t => {
  const service = await station(t);
  const iphone = await service.browser();
  iphone.send({ type: 'authenticate', token: operatorToken });
  await acceptedSession(iphone);
  assert.deepEqual(await iphone.take(), { type: 'queued', position: 1, androids: 0 });
  const android = await service.bridge();
  assert.deepEqual(await iphone.take(), { type: 'bridge', connected: true });
  assert.deepEqual(await android.take(), { type: 'operator', connected: true, session: 1 });
  iphone.send({ type: 'camera', active: true });
  assert.deepEqual(await android.take(), { type: 'camera', active: true });
  android.peer.terminate();
  assert.deepEqual(await iphone.take(), { type: 'bridge', connected: false });
  assert.deepEqual(await iphone.take(), { type: 'queued', position: 1, androids: 0 });
  const recovered = await service.bridge();
  assert.deepEqual(await iphone.take(), { type: 'bridge', connected: true });
  assert.deepEqual(await recovered.take(), { type: 'operator', connected: true, session: 2 });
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

test('mantém o cadastro anterior de estações com códigos diferentes', async t => {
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
  const secondPhone = await service.browser();
  firstPhone.send({ type: 'authenticate', token: operatorToken });
  secondPhone.send({ type: 'authenticate', token: otherOperator });
  await firstPhone.take();
  await secondPhone.take();
  await firstPhone.take();
  await secondPhone.take();
  await firstBridge.take();
  const secondAssignment = await secondBridge.take();

  firstPhone.send({ type: 'camera', active: true });
  firstPhone.send(signedImage);
  assert.deepEqual(await firstBridge.take(), { type: 'camera', active: true });
  assert.deepEqual(await firstBridge.take(), signedImage);
  secondBridge.send(screenFrame(secondAssignment.session));
  assert.deepEqual(await secondPhone.take(), screenImage);
  assert.equal(firstPhone.inbox.length, 0);
  assert.equal(secondBridge.inbox.length, 0);
});

test('distribui doze celulares com o mesmo código e libera a fila sem reaproveitar imagens', async t => {
  const service = await station(t);
  const capacity = 12;
  const androids = [];
  const phones = [];
  const assignments = [];
  for (let i = 0; i < capacity; i++) {
    const android = await service.bridge(bridgeToken, `portao-${i}`);
    assert.deepEqual(await android.take(), { type: 'operator', connected: false });
    androids.push(android);
    const phone = await service.browser();
    phone.send({ type: 'authenticate', token: operatorToken });
    await acceptedSession(phone);
    assert.deepEqual(await phone.take(), { type: 'bridge', connected: true });
    phones.push(phone);
    const assignment = await android.take();
    assert.deepEqual(assignment, { type: 'operator', connected: true, session: i + 1 });
    assignments.push(assignment);
  }
  await assert.rejects(service.bridge(bridgeToken, `portao-${capacity}`), /503/);
  for (const [index, phone] of phones.entries()) {
    const android = androids[index];
    const frame = Buffer.from(signedImage);
    frame[2] = index;
    phone.send({ type: 'camera', active: true });
    phone.send(frame);
    assert.deepEqual(await android.take(), { type: 'camera', active: true });
    assert.deepEqual(await android.take(), frame);
    android.send(screenFrame(assignments[index].session));
    assert.deepEqual(await phone.take(), screenImage);
  }

  const waiting = await service.browser();
  waiting.send({ type: 'authenticate', token: operatorToken });
  await acceptedSession(waiting);
  assert.deepEqual(await waiting.take(), { type: 'queued', position: 1, androids: capacity });
  waiting.send({ type: 'camera', active: true });
  waiting.send(signedImage);
  phones[0].peer.close();
  assert.deepEqual(await androids[0].take(), { type: 'operator', connected: false });
  assert.deepEqual(await waiting.take(), { type: 'bridge', connected: true });
  const newAssignment = await androids[0].take();
  assert.deepEqual(newAssignment, { type: 'operator', connected: true, session: capacity + 1 });
  androids[0].send(screenFrame(assignments[0].session));
  androids[0].send({ type: 'waiting-app', session: assignments[0].session });
  androids[0].send(screenFrame(newAssignment.session));
  assert.deepEqual(await waiting.take(), screenImage);
  assert.equal(waiting.inbox.length, 0);
});

test('retoma a sessão sem o código e invalida a sessão ao sair', async t => {
  const service = await station(t);
  const first = await service.browser();
  first.send({ type: 'authenticate', token: operatorToken });
  const sessionToken = await acceptedSession(first);
  await first.take();
  const previousClose = once(first.peer, 'close');

  const resumed = await service.browser();
  resumed.send({ type: 'resume', sessionToken });
  assert.equal(await acceptedSession(resumed), sessionToken);
  assert.equal((await previousClose)[0], 4001);
  resumed.send({ type: 'logout' });
  assert.equal((await once(resumed.peer, 'close'))[0], 1000);

  const signedOut = await service.browser();
  signedOut.send({ type: 'resume', sessionToken });
  assert.equal((await once(signedOut.peer, 'close'))[0], 4002);
});

test('espelha um Android no modo tela e valida os comandos de controle', async t => {
  const service = await station(t);
  const android = await service.bridge(bridgeToken, 'windows', false);
  await android.take();
  const phone = await service.browser();
  phone.send({ type: 'authenticate', token: operatorToken });
  await acceptedSession(phone);
  assert.deepEqual(await phone.take(), { type: 'bridge', connected: true, camera: false });
  const assignment = await android.take();
  android.send({ type: 'waiting-device', session: assignment.session });
  assert.deepEqual(await phone.take(), { type: 'waiting-device' });
  android.send(screenFrame(assignment.session));
  assert.deepEqual(await phone.take(), screenImage);

  phone.send({ type: 'camera', active: true });
  phone.send(signedImage);
  phone.send({ type: 'text', text: 'a;invalid' });
  phone.send({ type: 'swipe', x: 0.4, y: 0.7, toX: 0.4, toY: 0.2, duration: 320 });
  assert.deepEqual(await android.take(), { type: 'swipe', x: 0.4, y: 0.7, toX: 0.4, toY: 0.2, duration: 320 });
  phone.send({ type: 'key', key: 'enter' });
  assert.deepEqual(await android.take(), { type: 'key', key: 'enter' });
  phone.send({ type: 'text', text: 'ABC 123' });
  assert.deepEqual(await android.take(), { type: 'text', text: 'ABC 123' });
});

test('conecta iPhones por HTTP, retoma a sessão e libera o Android para a fila', { timeout: 12_000 }, async t => {
  const service = await station(t);
  const android = await service.bridge();
  await android.take();
  const endpoint = service.url + '/api/station';
  const code = { type: 'authenticate', token: operatorToken };
  function login(body, source = origin) {
    return fetch(endpoint, {
      method: 'POST',
      headers: { Origin: source, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
  }
  function request(id, method = 'GET', suffix = '', content) {
    const headers = { Authorization: `Bearer ${id}`, Origin: origin };
    if (content) headers['Content-Type'] = Buffer.isBuffer(content) ? 'image/jpeg' : 'application/json';
    return fetch(endpoint + suffix, { method, headers, body: content && (Buffer.isBuffer(content) ? content : JSON.stringify(content)) });
  }
  assert.equal((await login(code, 'https://outro.example')).status, 403);
  assert.equal((await login({ ...code, token: bridgeToken })).status, 401);
  assert.equal((await request('invalido')).status, 410);

  const first = await login(code).then(response => response.json());
  const sessionToken = first.events[0].sessionToken;
  assert.equal(first.events[0].type, 'authenticated');
  assert.deepEqual(first.events[1], { type: 'bridge', connected: true });
  const assignment = await android.take();
  const screen = request(first.id);
  android.send(screenFrame(assignment.session));
  const frame = await screen;
  assert.equal(frame.headers.get('content-type'), 'image/png');
  assert.deepEqual(Buffer.from(await frame.arrayBuffer()), screenImage);
  assert.equal((await request(first.id, 'POST', '/input', { type: 'camera', active: true })).status, 204);
  assert.deepEqual(await android.take(), { type: 'camera', active: true });
  assert.equal((await request(first.id, 'POST', '/input', signedImage)).status, 204);
  assert.deepEqual(await android.take(), signedImage);

  const replacement = await login({ type: 'resume', sessionToken }).then(response => response.json());
  assert.equal(replacement.events[0].sessionToken, sessionToken);
  assert.equal((await request(first.id).then(response => response.json())).code, 4001);
  assert.deepEqual(await android.take(), { type: 'operator', connected: false });
  const assignmentAfterResume = await android.take();
  assert.equal(assignmentAfterResume.connected, true);
  assert.equal((await request(replacement.id, 'POST', '/input', { type: 'tap', x: 0.5, y: 0.3 })).status, 204);
  assert.deepEqual(await android.take(), { type: 'tap', x: 0.5, y: 0.3 });

  const second = await login(code).then(response => response.json());
  assert.deepEqual(second.events[1], { type: 'queued', position: 1, androids: 1 });
  assert.equal((await request(replacement.id, 'DELETE', '?logout=1')).status, 204);
  assert.deepEqual(await request(second.id).then(response => response.json()), [{ type: 'bridge', connected: true }]);
  assert.deepEqual(await android.take(), { type: 'operator', connected: false });
  const secondAssignment = await android.take();
  const secondScreen = request(second.id);
  android.send({ type: 'waiting-app', session: assignmentAfterResume.session });
  android.send(screenFrame(assignmentAfterResume.session));
  android.send(screenFrame(secondAssignment.session, signedImage));
  const jpeg = await secondScreen;
  assert.equal(jpeg.headers.get('content-type'), 'image/jpeg');
  assert.deepEqual(Buffer.from(await jpeg.arrayBuffer()), signedImage);
  assert.equal((await login({ type: 'resume', sessionToken }).then(response => response.json())).code, 4002);
  await request(second.id, 'DELETE');
});

test('distribui dois Safaris e um Chrome entre três Androids e libera a fila', { timeout: 8000 }, async t => {
  const service = await station(t);
  const endpoint = service.url + '/api/station';
  const androids = [];
  for (let index = 0; index < 3; index++) {
    const android = await service.bridge(bridgeToken, `entrada-${index}`);
    assert.deepEqual(await android.take(), { type: 'operator', connected: false });
    androids.push(android);
  }

  async function iphone() {
    const login = await fetch(endpoint, {
      method: 'POST',
      headers: { Origin: origin, 'Content-Type': 'application/json' },
      body: JSON.stringify({ type: 'authenticate', token: operatorToken }),
    });
    assert.equal(login.status, 200);
    const { id, events } = await login.json();
    const headers = { Authorization: `Bearer ${id}`, Origin: origin };
    const stream = await fetch(endpoint + '/stream', { headers, signal: AbortSignal.timeout(6500) });
    assert.equal(stream.headers.get('content-type'), 'application/octet-stream');
    const reader = stream.body.getReader();
    let pending = Buffer.alloc(0);
    return {
      events,
      async take() {
        for (;;) {
          if (pending.length >= 4) {
            const header = pending.readUInt32BE(0);
            const size = header & 0x7fffffff;
            if (pending.length >= 4 + size) {
              const payload = pending.subarray(4, 4 + size);
              pending = pending.subarray(4 + size);
              if (size) return header & 0x80000000 ? JSON.parse(payload.toString()) : payload;
              continue;
            }
          }
          const { done, value } = await reader.read();
          assert.equal(done, false, 'Recebeu o fim da transmissão antes do quadro');
          pending = Buffer.concat([pending, value]);
        }
      },
      async close() {
        assert.equal((await fetch(endpoint + '?logout=1', { method: 'DELETE', headers })).status, 204);
        await reader.cancel().catch(() => {});
      },
    };
  }

  const first = await iphone();
  const second = await iphone();
  const desktop = await service.browser();
  desktop.send({ type: 'authenticate', token: operatorToken });
  await acceptedSession(desktop);
  assert.deepEqual(await desktop.take(), { type: 'bridge', connected: true });
  for (const phone of [first, second]) {
    assert.deepEqual(phone.events[1], { type: 'bridge', connected: true });
  }

  const received = [];
  for (const [index, phone] of [first, second, desktop].entries()) {
    const assignment = await androids[index].take();
    const image = Buffer.from(signedImage);
    image[2] = index + 1;
    androids[index].send(screenFrame(assignment.session, image));
    received.push(phone.take().then(frame => assert.deepEqual(frame, image)));
  }
  await Promise.all(received);

  const waiting = await iphone();
  assert.deepEqual(waiting.events[1], { type: 'queued', position: 1, androids: 3 });
  await second.close();
  assert.deepEqual(await waiting.take(), [{ type: 'bridge', connected: true }]);
  assert.deepEqual(await androids[1].take(), { type: 'operator', connected: false });
  const assignment = await androids[1].take();
  androids[1].send(screenFrame(assignment.session));
  assert.deepEqual(await waiting.take(), screenImage);
  await first.close();
  await waiting.close();
});
