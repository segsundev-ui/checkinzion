import { randomBytes, timingSafeEqual } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { isIP } from 'node:net';
import { pathToFileURL } from 'node:url';
import { WebSocket, WebSocketServer } from 'ws';
import { isAndroidControl } from './android-controls.mjs';
import { createHttpStation } from './http-station.mjs';
import { screenMime } from './screen-frame.mjs';

const files = [
  ['/', 'index.html', 'text/html; charset=utf-8'],
  ['/app.js', 'app.js', 'text/javascript; charset=utf-8'],
  ['/station-transport.js', 'station-transport.js', 'text/javascript; charset=utf-8'],
  ['/style.css', 'style.css', 'text/css; charset=utf-8'],
  ['/manifest.webmanifest', 'manifest.webmanifest', 'application/manifest+json'],
  ['/icon.png', 'icon.png', 'image/png'],
];
const assets = new Map(files.map(([path, file, type]) => [
  path, { type, body: readFileSync(new URL(`./public/${file}`, import.meta.url)) },
]));
const MAX_JPEG = 512 * 1024;
const MAX_SCREEN = 2 * 1024 * 1024;
const SESSION_HEADER = 4;
const MAX_ANDROID_SESSIONS = 12;
const MAX_WAITING_OPERATORS = 30;
const MAX_QUEUED_MEDIA = 256 * 1024;
const AUTH_WINDOW = 60_000;
const ACCESS_SESSION_LIFETIME = 12 * 60 * 60 * 1000;
const MAX_ACCESS_SESSIONS = 512;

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
  if (socket?.readyState !== WebSocket.OPEN || socket.bufferedAmount > (binary ? MAX_QUEUED_MEDIA : MAX_SCREEN)) return;
  socket.send(binary ? value : JSON.stringify(value), { binary });
}

function reject(socket, code) {
  socket.end(`HTTP/1.1 ${code}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
}

function relayCredentials(operatorToken, bridgeToken, stations) {
  const pools = new Map();
  const fixedStations = new Map();
  const bridgeTokens = new Set();
  let defaultBridge;
  if (stations !== undefined && (!Array.isArray(stations) || !stations.length || stations.length > MAX_ANDROID_SESSIONS)) {
    throw new Error(`Configure de 1 a ${MAX_ANDROID_SESSIONS} estações em STATION_CONFIG.`);
  }
  for (const entry of stations ?? [{ operatorToken, bridgeToken }]) {
    const { id, operatorToken: code, bridgeToken: key } = entry ?? {};
    if (stations && (typeof id !== 'string' || !/^[-a-z0-9]{1,32}$/.test(id) || fixedStations.has(id))) {
      throw new Error('Defina um identificador único para cada Android em STATION_CONFIG.');
    }
    if (typeof code !== 'string' || !/^[-_a-zA-Z0-9]{6,128}$/.test(code)) {
      throw new Error('OPERATOR_TOKEN precisa ter de 6 a 128 letras, números, hífens ou sublinhados.');
    }
    if (typeof key !== 'string' || !/^[-_a-zA-Z0-9]{32,128}$/.test(key)) {
      throw new Error('BRIDGE_TOKEN precisa ter de 32 a 128 letras, números, hífens ou sublinhados.');
    }
    if (!pools.has(code)) pools.set(code, { secret: Buffer.from(code), waiting: [] });
    const credential = { pool: pools.get(code), secret: Buffer.from(key) };
    bridgeTokens.add(key);
    if (stations) fixedStations.set(id, credential);
    else defaultBridge = credential;
  }
  if ([...pools.keys()].some(code => bridgeTokens.has(code))) {
    throw new Error('OPERATOR_TOKEN e BRIDGE_TOKEN precisam ser diferentes.');
  }
  return { pools: [...pools.values()], fixedStations, defaultBridge };
}

export function createRelay({ operatorToken, bridgeToken, origin, stations }) {
  const { pools, fixedStations, defaultBridge } = relayCredentials(operatorToken, bridgeToken, stations);
  const connectedBridges = new Map();
  const accessSessions = new Map();
  const failedByAddress = new Map();
  let authWindowEnd = 0;
  let failedLogins = 0;
  let nextSession = 0;
  const appOrigin = new URL(origin).origin;
  const socketOrigin = appOrigin.replace(/^http/, 'ws');
  const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_SCREEN + SESSION_HEADER });

  function issueSession(pool, now) {
    for (const [id, entry] of accessSessions) {
      if (entry.expiresAt <= now) accessSessions.delete(id);
    }
    if (accessSessions.size >= MAX_ACCESS_SESSIONS) {
      const inactive = [...accessSessions.values()].find(entry => !entry.socket);
      if (!inactive) return undefined;
      accessSessions.delete(inactive.id);
    }
    const id = randomBytes(32).toString('base64url');
    const entry = { id, pool, expiresAt: now + ACCESS_SESSION_LIFETIME };
    accessSessions.set(id, entry);
    return entry;
  }

  function dispatch(pool) {
    pool.waiting = pool.waiting.filter(operator => operator.socket.readyState === WebSocket.OPEN);
    const bridges = [...connectedBridges.values()].filter(slot => slot.pool === pool);
    for (const slot of bridges) {
      if (slot.operator || slot.socket.readyState !== WebSocket.OPEN) continue;
      const operator = pool.waiting.shift();
      if (!operator) break;
      nextSession = (nextSession % 0xffffffff) + 1;
      operator.slot = slot;
      slot.operator = operator;
      slot.session = nextSession;
      slot.cameraOn = false;
      slot.lastFrame = -Infinity;
      send(operator.socket, slot.camera
        ? { type: 'bridge', connected: true }
        : { type: 'bridge', connected: true, camera: false });
      send(slot.socket, { type: 'operator', connected: true, session: slot.session });
    }
    for (const [index, operator] of pool.waiting.entries()) {
      send(operator.socket, { type: 'queued', position: index + 1, androids: bridges.length });
    }
  }

  function attachOperator(connection, address) {
    let operator;
    const authTimeout = setTimeout(() => connection.close(1008), 5000).unref();
    connection.on('close', () => {
      clearTimeout(authTimeout);
      if (!operator) return;
      if (operator.access.socket === connection) operator.access.socket = undefined;
      if (operator.slot) {
        operator.slot.operator = undefined;
        operator.slot.cameraOn = false;
        send(operator.slot.socket, { type: 'operator', connected: false });
      } else {
        operator.pool.waiting = operator.pool.waiting.filter(waiting => waiting !== operator);
      }
      dispatch(operator.pool);
    });
    connection.on('message', (data, binary) => {
      const message = binary ? null : json(data);
      if (!operator) {
        const now = Date.now();
        let access;
        let pool;
        if (message?.type === 'resume') {
          access = accessSessions.get(message.sessionToken);
          if (!access || access.expiresAt <= now) return connection.close(4002, 'Sessão expirada. Digite o código de acesso.');
          pool = access.pool;
        } else {
          if (now >= authWindowEnd) {
            authWindowEnd = now + AUTH_WINDOW;
            failedLogins = 0;
            failedByAddress.clear();
          }
          const failures = failedByAddress.get(address) ?? 0;
          if (failedLogins >= 120 || failures >= 10) {
            return connection.close(1008, 'Muitas tentativas. Aguarde um minuto.');
          }
          pool = message?.type === 'authenticate' && pools.find(group => matches(group.secret, message.token));
          if (!pool) {
            failedLogins++;
            failedByAddress.set(address, failures + 1);
            return connection.close(1008, 'Código inválido');
          }
        }
        if (pool.waiting.length >= MAX_WAITING_OPERATORS) return connection.close(1013, 'Fila cheia. Tente novamente em instantes.');
        access ??= issueSession(pool, now);
        if (!access) return connection.close(1013, 'Limite de sessões atingido. Tente novamente em instantes.');
        clearTimeout(authTimeout);
        access.socket?.close(4001, 'Sessão retomada em outra aba.');
        access.socket = connection;
        operator = { socket: connection, pool, access };
        pool.waiting.push(operator);
        send(connection, { type: 'authenticated', sessionToken: access.id });
        dispatch(pool);
        return;
      }
      if (message?.type === 'logout') {
        if (operator.access.socket === connection) accessSessions.delete(operator.access.id);
        return connection.close(1000);
      }
      if (operator.access.socket !== connection) return;
      const station = operator.slot;
      if (!station) return;
      if (binary) {
        if (!station.cameraOn || data.length > MAX_JPEG || data.length < 4) return;
        if (data[0] !== 0xff || data[1] !== 0xd8 || data.at(-2) !== 0xff || data.at(-1) !== 0xd9) return;
        const now = performance.now();
        if (now - station.lastFrame < 70) return;
        station.lastFrame = now;
        send(station.socket, data, true);
        return;
      }
      if (message?.type === 'camera' && typeof message.active === 'boolean') {
        if (!station.camera) return;
        station.cameraOn = message.active;
        return send(station.socket, { type: 'camera', active: station.cameraOn });
      }
      if (isAndroidControl(message)) send(station.socket, message);
    });
  }

  function requestAddress(request) {
    const edgeAddress = request.headers['cf-connecting-ip'];
    return process.env.RENDER === 'true' && typeof edgeAddress === 'string' && isIP(edgeAddress)
      ? edgeAddress : request.socket.remoteAddress;
  }

  const httpStation = createHttpStation(appOrigin, attachOperator, MAX_JPEG);
  const server = createServer((request, response) => {
    const path = request.url?.split('?')[0];
    const asset = assets.get(path);
    response.setHeader('Cache-Control', 'no-store');
    response.setHeader('X-Content-Type-Options', 'nosniff');
    response.setHeader('Referrer-Policy', 'same-origin');
    response.setHeader('Permissions-Policy', 'camera=(self), microphone=(), geolocation=()');
    response.setHeader('Content-Security-Policy', `default-src 'self'; connect-src 'self' ${socketOrigin}; img-src 'self' blob:; frame-ancestors 'none'; base-uri 'none'; form-action 'none'`);
    if (['/api/station', '/api/station/input', '/api/station/stream'].includes(path)) {
      void httpStation(request, response, path, requestAddress(request)).catch(() => {
        if (!response.destroyed && !response.headersSent) response.writeHead(500).end();
        else if (!response.destroyed) response.end();
      });
      return;
    }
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
    const fromWorker = route.pathname === '/bridge';
    const stationId = route.searchParams.get('station') ?? 'festival';
    const credential = fixedStations.get(stationId) ?? defaultBridge;
    if (fromWorker) {
      const auth = request.headers.authorization;
      if (!/^[-a-z0-9]{1,32}$/.test(stationId) || !credential || !auth?.startsWith('Bearer ')
        || !matches(credential.secret, auth.slice(7))) {
        return reject(socket, '401 Unauthorized');
      }
      if (connectedBridges.has(stationId)) return reject(socket, '409 Conflict');
      if (connectedBridges.size >= MAX_ANDROID_SESSIONS) return reject(socket, '503 Service Unavailable');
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
      connection.on('close', () => clearInterval(keepAlive));
      if (!fromWorker) {
        attachOperator(connection, requestAddress(request));
        return;
      }

      const slot = {
        socket: connection,
        pool: credential.pool,
        camera: route.searchParams.get('camera') !== '0',
      };
      connection.on('close', () => {
        connectedBridges.delete(stationId);
        if (slot.operator) {
          slot.operator.slot = undefined;
          slot.pool.waiting.unshift(slot.operator);
          send(slot.operator.socket, { type: 'bridge', connected: false });
          slot.operator = undefined;
        }
        dispatch(slot.pool);
      });

      connectedBridges.set(stationId, slot);
      dispatch(slot.pool);
      if (!slot.operator) send(connection, { type: 'operator', connected: false });
      connection.on('message', (data, binary) => {
        if (!slot.operator) return;
        if (binary) {
          if (data.length <= SESSION_HEADER || data.readUInt32BE(0) !== slot.session) return;
          const frame = data.subarray(SESSION_HEADER);
          if (screenMime(frame)) send(slot.operator.socket, frame, true);
          return;
        }
        const message = json(data);
        if (['waiting-app', 'waiting-device'].includes(message?.type) && message.session === slot.session) {
          slot.cameraOn = false;
          send(slot.operator.socket, { type: message.type });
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
