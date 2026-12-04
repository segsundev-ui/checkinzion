export const OPEN = 1;
export const CLOSING = 2;
const CLOSED = 3;
const path = '/api/station';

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
      await this.#listen();
    } catch (error) {
      this.#finish(error.code ?? 1006, error.message);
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
