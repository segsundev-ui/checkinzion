import { timingSafeEqual } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { pathToFileURL } from 'node:url';
import { WebSocket, WebSocketServer } from 'ws';

const files = [
  ['/', 'index.html', 'text/html; charset=utf-8'],
  ['/app.js', 'app.js', 'text/javascript; charset=utf-8'],
  ['/style.css', 'style.css', 'text/css; charset=utf-8'],
  ['/manifest.webmanifest', 'manifest.webmanifest', 'application/manifest+json'],
  ['/icon.png', 'icon.png', 'image/png'],
];
const assets = new Map(files.map(([path, file, type]) => [
  path, { type, body: readFileSync(new URL(`./public/${file}`, import.meta.url)) },
]));
const MAX_JPEG = 512 * 1024;
const MAX_SCREEN = 2 * 1024 * 1024;
const PNG = Buffer.from('89504e470d0a1a0a', 'hex');

function matches(secret, candidate) {
  if (typeof candidate !== 'string') return false;
  const supplied = Buffer.from(candidate);
  return supplied.length === secret.length && timingSafeEqual(secret, supplied);
}

function json(data) {
  if (data.length > 1024) return null;
  try {
    return JSON.parse(data.toString('utf8'));
  } catch {
    return null;
  }
}

function send(socket, value, binary = false) {
  if (socket?.readyState !== WebSocket.OPEN || socket.bufferedAmount > MAX_SCREEN) return;
  socket.send(binary ? value : JSON.stringify(value), { binary });
}

function reject(socket, code) {
  socket.end(`HTTP/1.1 ${code}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
}

export function createRelay({ operatorToken, bridgeToken, origin, stations = [{ id: 'festival', operatorToken, bridgeToken }] }) {
  const stationsById = new Map();
  const tokens = new Set();
  for (const station of stations) {
    if (typeof station.id !== 'string' || !/^[-a-z0-9]{1,32}$/.test(station.id) || stationsById.has(station.id)) {
      throw new Error('Defina um identificador exclusivo para cada estação.');
    }
    for (const token of [station.operatorToken, station.bridgeToken]) {
      if (!/^[-_a-zA-Z0-9]{32,128}$/.test(token ?? '') || tokens.has(token)) {
        throw new Error('Use chaves exclusivas, com 32 a 128 caracteres seguros para URL.');
      }
      tokens.add(token);
    }
    stationsById.set(station.id, {
      operatorSecret: Buffer.from(station.operatorToken),
      bridgeSecret: Buffer.from(station.bridgeToken),
      cameraOn: false,
      lastFrame: -Infinity,
    });
  }
  if (!stationsById.size) throw new Error('Configure pelo menos uma estação.');
  const appOrigin = new URL(origin).origin;
  const socketOrigin = appOrigin.replace(/^http/, 'ws');
  const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_SCREEN });

  const server = createServer((request, response) => {
    const path = request.url?.split('?')[0];
    const asset = assets.get(path);
    response.setHeader('Cache-Control', 'no-store');
    response.setHeader('X-Content-Type-Options', 'nosniff');
    response.setHeader('Referrer-Policy', 'no-referrer');
    response.setHeader('Permissions-Policy', 'camera=(self), microphone=(), geolocation=()');
    response.setHeader('Content-Security-Policy', `default-src 'self'; connect-src 'self' ${socketOrigin}; img-src 'self' blob:; frame-ancestors 'none'; base-uri 'none'; form-action 'none'`);
    if (request.method !== 'GET' && request.method !== 'HEAD') {
      return response.writeHead(405).end();
    }
    if (path === '/healthz') return response.writeHead(200).end('ok');
    if (!asset) return response.writeHead(404).end();
    response.writeHead(200, { 'Content-Type': asset.type });
    return response.end(request.method === 'HEAD' ? undefined : asset.body);
  });

  server.on('upgrade', (request, socket, head) => {
    if (!request.url?.startsWith('/')) return reject(socket, '400 Bad Request');
    const route = new URL(`http://localhost${request.url}`);
    const station = stationsById.get(route.searchParams.get('station') ?? 'festival');
    if (!station) return reject(socket, '403 Forbidden');
    const fromWorker = route.pathname === '/bridge';
    if (fromWorker) {
      const auth = request.headers.authorization;
      if (!auth?.startsWith('Bearer ') || !matches(station.bridgeSecret, auth.slice(7))) {
        return reject(socket, '401 Unauthorized');
      }
      if (station.bridge) return reject(socket, '409 Conflict');
    } else if (route.pathname !== '/station' || request.headers.origin !== appOrigin) {
      return reject(socket, '403 Forbidden');
    }

    wss.handleUpgrade(request, socket, head, (connection) => {
      let alive = true;
      connection.on('error', () => connection.terminate());
      connection.on('pong', () => { alive = true; });
      const keepAlive = setInterval(() => {
        if (!alive) return connection.terminate();
        alive = false;
        connection.ping();
      }, 15_000);
      const authTimeout = fromWorker ? null : setTimeout(() => connection.close(1008), 5000);
      connection.on('close', () => {
        clearInterval(keepAlive);
        clearTimeout(authTimeout);
        if (connection === station.operator) {
          station.operator = undefined;
          station.cameraOn = false;
          send(station.bridge, { type: 'operator', connected: false });
        }
        if (connection === station.bridge) {
          station.bridge = undefined;
          station.cameraOn = false;
          send(station.operator, { type: 'bridge', connected: false });
        }
      });

      if (fromWorker) {
        station.bridge = connection;
        send(station.operator, { type: 'bridge', connected: true });
        send(connection, { type: 'operator', connected: Boolean(station.operator) });
      }
      connection.on('message', (data, binary) => {
        if (fromWorker) {
          if (binary && data.subarray(0, PNG.length).equals(PNG)) send(station.operator, data, true);
          if (!binary && json(data)?.type === 'waiting-app') {
            station.cameraOn = false;
            send(station.operator, { type: 'waiting-app' });
          }
          return;
        }
        const message = binary ? null : json(data);
        if (connection !== station.operator) {
          if (message?.type !== 'authenticate' || !matches(station.operatorSecret, message.token)) {
            return connection.close(1008, 'Código inválido');
          }
          if (station.operator) return connection.close(1008, 'Estação em uso');
          clearTimeout(authTimeout);
          station.operator = connection;
          station.cameraOn = false;
          station.lastFrame = -Infinity;
          send(connection, { type: 'authenticated', bridge: Boolean(station.bridge) });
          send(station.bridge, { type: 'operator', connected: true });
          return;
        }
        if (binary) {
          if (!station.cameraOn || data.length > MAX_JPEG || data.length < 4) return;
          if (data[0] !== 0xff || data[1] !== 0xd8 || data.at(-2) !== 0xff || data.at(-1) !== 0xd9) return;
          const now = performance.now();
          if (now - station.lastFrame < 70) return;
          station.lastFrame = now;
          send(station.bridge, data, true);
          return;
        }
        if (message?.type === 'camera' && typeof message.active === 'boolean') {
          station.cameraOn = message.active && Boolean(station.bridge);
          return send(station.bridge, { type: 'camera', active: station.cameraOn });
        }
        if (message?.type === 'tap' && [message.x, message.y]
          .every(value => Number.isFinite(value) && value >= 0 && value <= 1)) {
          send(station.bridge, { type: 'tap', x: message.x, y: message.y });
        }
      });
    });
  });
  return server;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const port = Number(process.env.PORT ?? 10000);
  const origin = process.env.PUBLIC_ORIGIN ?? process.env.RENDER_EXTERNAL_URL ?? `http://127.0.0.1:${port}`;
  const relay = createRelay({
    origin,
    operatorToken: process.env.OPERATOR_TOKEN,
    bridgeToken: process.env.BRIDGE_TOKEN,
    stations: process.env.STATION_CONFIG ? JSON.parse(process.env.STATION_CONFIG) : undefined,
  });
  relay.listen(port, '0.0.0.0', () => console.log(`Estação disponível na porta ${port}.`));
}
