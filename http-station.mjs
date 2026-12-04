import { randomBytes } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { screenMime } from './screen-frame.mjs';

const POLL_WINDOW = 6000;
const LEASE = 25_000;
const MAX_REPLACED = 256;
const HEARTBEAT = Buffer.alloc(4);

function streamPacket(response, payload, events = false) {
  const packet = Buffer.allocUnsafe(4 + payload.length);
  packet.writeUInt32BE(payload.length + (events ? 0x80000000 : 0));
  payload.copy(packet, 4);
  response.write(packet);
}

function respond(response, status, body) {
  if (response.destroyed) return;
  if (body === undefined) response.writeHead(status).end();
  else response.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(body));
}

async function readBody(request, limit) {
  const chunks = [];
  let size = 0;
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > limit) {
      request.resume();
      return undefined;
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, size);
}

class HttpOperator extends EventEmitter {
  readyState = 1;
  bufferedAmount = 0;
  id = randomBytes(32).toString('base64url');
  events = [];
  closeInfo;
  #frame;
  #poll;
  #stream;
  #lease;

  renew() {
    clearTimeout(this.#lease);
    this.#lease = setTimeout(() => this.close(1006, 'A conexão expirou.'), LEASE).unref();
  }

  send(data, { binary }) {
    if (binary) {
      this.#frame = data;
    } else {
      this.#frame = undefined;
      const event = JSON.parse(data);
      if (this.events.at(-1)?.type === event.type) this.events.pop();
      if (this.events.length === 12) this.events.shift();
      this.events.push(event);
    }
    this.#flush();
  }

  poll(response) {
    this.#endStream();
    this.#poll?.finish();
    const finish = (deliver = () => respond(response, 204)) => {
      clearTimeout(timeout);
      this.#poll = undefined;
      if (!response.destroyed) deliver();
    };
    const timeout = setTimeout(finish, POLL_WINDOW).unref();
    this.#poll = { response, finish };
    response.once('close', () => {
      if (this.#poll?.response === response) finish();
    });
    this.#flush();
  }

  stream(response) {
    this.#poll?.finish();
    this.#endStream();
    this.#stream = response;
    response.writeHead(200, {
      'Content-Type': 'application/octet-stream',
      'Cache-Control': 'no-store, no-transform',
      'X-Accel-Buffering': 'no',
    });
    response.write(HEARTBEAT);
    const heartbeat = setInterval(() => {
      if (!response.destroyed && !response.writableEnded && !response.writableNeedDrain) response.write(HEARTBEAT);
    }, 4000).unref();
    response.on('drain', () => { if (this.#stream === response) this.#flush(); });
    response.once('close', () => {
      clearInterval(heartbeat);
      if (this.#stream === response) this.#stream = undefined;
    });
    this.#flush();
  }

  #endStream() {
    const response = this.#stream;
    this.#stream = undefined;
    response?.end();
  }

  #flush() {
    const stream = this.#stream;
    if (stream) {
      if (stream.destroyed || stream.writableNeedDrain) return;
      if (this.events.length) streamPacket(stream, Buffer.from(JSON.stringify(this.events.splice(0))), true);
      if (this.#frame && !stream.writableNeedDrain) {
        streamPacket(stream, this.#frame);
        this.#frame = undefined;
      }
      return;
    }
    if (!this.#poll) return;
    const { response, finish } = this.#poll;
    if (this.closeInfo) finish(() => respond(response, 410, this.closeInfo));
    else if (this.events.length) finish(() => respond(response, 200, this.events.splice(0)));
    else if (this.#frame) {
      const frame = this.#frame;
      this.#frame = undefined;
      finish(() => response.writeHead(200, { 'Content-Type': screenMime(frame) }).end(frame));
    }
  }

  close(code = 1000, reason = '') {
    if (this.closeInfo) return;
    this.readyState = 3;
    this.closeInfo = { code, reason };
    clearTimeout(this.#lease);
    this.#frame = undefined;
    this.events.length = 0;
    this.#endStream();
    this.#flush();
    this.emit('close');
  }
}

export function createHttpStation(origin, attachOperator, maxCameraFrame) {
  const operators = new Map();
  const replaced = new Map();

  return async (request, response, path, address) => {
    const method = request.method;
    // Cross-site writes are forbidden even if a browser sends no Origin header.
    if ((!['GET', 'HEAD'].includes(method) && request.headers.origin !== origin)
      || (request.headers.origin && request.headers.origin !== origin)) {
      return respond(response, 403);
    }

    if (path === '/api/station' && method === 'POST') {
      const body = await readBody(request, 1024);
      if (!body) return respond(response, 413);
      if (response.destroyed) return;
      const operator = new HttpOperator();
      attachOperator(operator, address);
      operator.emit('message', body, false);
      if (operator.closeInfo) return respond(response, 401, operator.closeInfo);
      operators.set(operator.id, operator);
      operator.once('close', () => {
        operators.delete(operator.id);
        if (operator.closeInfo.code !== 4001) return;
        if (replaced.size >= MAX_REPLACED) replaced.delete(replaced.keys().next().value);
        replaced.set(operator.id, operator.closeInfo);
      });
      operator.renew();
      return respond(response, 200, { id: operator.id, events: operator.events.splice(0) });
    }

    const authorization = request.headers.authorization ?? '';
    const id = /^Bearer ([\w-]{43})$/.exec(authorization)?.[1];
    const operator = operators.get(id);
    if (!operator) return respond(response, 410, replaced.get(id) ?? { code: 1006, reason: 'A conexão expirou.' });
    operator.renew();
    if (path === '/api/station' && method === 'GET') return operator.poll(response);
    if (path === '/api/station' && method === 'HEAD') return respond(response, 204);
    if (path === '/api/station/stream' && method === 'GET') return operator.stream(response);
    if (path === '/api/station' && method === 'DELETE') {
      if (request.url === '/api/station?logout=1') {
        operator.emit('message', Buffer.from('{"type":"logout"}'), false);
      } else operator.close();
      return respond(response, 204);
    }
    if (path === '/api/station/input' && method === 'POST') {
      const mime = request.headers['content-type'];
      const binary = mime === 'image/jpeg';
      if (!binary && mime !== 'application/json') return respond(response, 415);
      const data = await readBody(request, binary ? maxCameraFrame : 1024);
      if (!data) return respond(response, 413);
      if (operator.readyState !== 1) return respond(response, 410, operator.closeInfo);
      operator.emit('message', data, binary);
      return respond(response, 204);
    }
    return respond(response, 405);
  };
}
