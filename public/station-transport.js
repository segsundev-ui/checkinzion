export const OPEN = 1;
export const CLOSING = 2;
const CLOSED = 3;
const path = '/api/station';
const MAX_SCREEN = 2 * 1024 * 1024;

async function fetchStation(url, options, read) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 12_000);
  try {
    const response = await fetch(url, {
      ...options, cache: 'no-store', referrerPolicy: 'same-origin', signal: controller.signal,
    });
    if (!response.ok) {
      const refusal = await response.json().catch(() => null);
      throw Object.assign(new Error(refusal?.reason || ''), { code: refusal?.code ?? 1006 });
    }
    return await read?.(response);
  } finally {
    clearTimeout(timer);
  }
}

export class HttpStation extends EventTarget {
  readyState = 0;
  bufferedAmount = 0;
  #id;
  #commands = Promise.resolve();
  #streamController;

  constructor(authentication) {
    super();
    void this.#connect(authentication);
  }

  #headers() {
    return { Authorization: `Bearer ${this.#id}` };
  }

  #deliver(data) {
    if (this.readyState === OPEN) this.dispatchEvent(new MessageEvent('message', { data }));
  }

  async #connect(authentication) {
    try {
      const { id, events } = await fetchStation(path, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(authentication),
      }, response => response.json());
      this.#id = id;
      if (this.readyState === CLOSED) return this.#release();
      this.readyState = OPEN;
      for (const event of events) this.#deliver(event);
      await this.#listenStream().catch(() => {});
      await this.#listen();
    } catch (error) {
      this.#finish(error.code ?? 1006, error.message);
    }
  }

  async #listenStream() {
    if (this.readyState !== OPEN) return;
    const controller = new AbortController();
    this.#streamController = controller;
    const headers = this.#headers();
    let timer;
    let keepAlive;
    const waitForData = (timeout = 10_000) => {
      clearTimeout(timer);
      timer = setTimeout(() => controller.abort(), timeout);
    };
    try {
      waitForData(1800);
      const response = await fetch(`${path}/stream`, { headers, signal: controller.signal, cache: 'no-store' });
      if (!response.ok || response.headers.get('Content-Type') !== 'application/octet-stream') return;
      const reader = response.body?.getReader();
      if (!reader) return;
      keepAlive = setInterval(() => {
        void fetchStation(path, { method: 'HEAD', headers }).catch(() => controller.abort());
      }, 10_000);
      const decoder = new TextDecoder();
      let pending = new Uint8Array();
      while (this.readyState === OPEN) {
        const { done, value } = await reader.read();
        if (done) return;
        waitForData();
        let data = value;
        if (pending.length) {
          data = new Uint8Array(pending.length + value.length);
          data.set(pending);
          data.set(value, pending.length);
        }
        const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
        let offset = 0;
        while (data.length - offset >= 4) {
          const header = view.getUint32(offset);
          const size = header & 0x7fffffff;
          if (size > MAX_SCREEN) throw new Error('Imagem acima do limite');
          const end = offset + 4 + size;
          if (end > data.length) break;
          if (size) {
            const payload = data.subarray(offset + 4, end);
            if (header & 0x80000000) {
              for (const event of JSON.parse(decoder.decode(payload))) this.#deliver(event);
            } else this.#deliver(payload.slice().buffer);
          }
          offset = end;
        }
        pending = data.subarray(offset);
      }
    } finally {
      clearTimeout(timer);
      clearInterval(keepAlive);
      controller.abort();
      this.#streamController = undefined;
    }
  }

  async #listen() {
    while (this.readyState === OPEN) {
      const result = await fetchStation(path, { headers: this.#headers() }, response => {
        if (response.status === 204) return;
        const type = response.headers.get('Content-Type');
        if (type === 'image/jpeg' || type === 'image/png') return response.blob();
        return response.json();
      });
      if (result instanceof Blob) this.#deliver(result);
      else for (const event of result ?? []) this.#deliver(event);
    }
  }

  send(data) {
    if (data instanceof Blob) {
      if (this.bufferedAmount) return;
      this.bufferedAmount = data.size;
      void this.#post(data, 'image/jpeg').finally(() => { this.bufferedAmount = 0; });
    } else {
      this.#commands = this.#commands.then(() => this.#post(data, 'application/json'));
    }
  }

  async #post(body, type) {
    if (this.readyState !== OPEN) return;
    try {
      await fetchStation(`${path}/input`, {
        method: 'POST', body,
        headers: { ...this.#headers(), 'Content-Type': type },
      });
    } catch (error) {
      this.#finish(error.code ?? 1006, error.message);
    }
  }

  #release(logout = false) {
    if (!this.#id) return;
    void fetch(logout ? `${path}?logout=1` : path, {
      method: 'DELETE', headers: this.#headers(), referrerPolicy: 'same-origin', keepalive: true,
    }).catch(() => {});
  }

  #finish(code, reason) {
    if (this.readyState === CLOSED) return;
    this.readyState = CLOSED;
    this.#streamController?.abort();
    this.dispatchEvent(new CloseEvent('close', { code, reason: code === 1006 ? '' : reason }));
  }

  close(logout = false) {
    this.#release(logout);
    this.#finish(1000, '');
  }
}

export function prefersHttpStation() {
  return /iPhone|iPad|iPod/.test(navigator.userAgent)
    || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
}
