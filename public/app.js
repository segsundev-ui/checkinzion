const byId = id => document.getElementById(id);
const login = byId('login');
const code = byId('code');
const toggleCode = byId('toggle-code');
const connect = byId('connect');
const start = byId('start');
const stop = byId('stop');
const status = byId('status');
const cameraStatus = byId('camera-status');
const preview = byId('preview');
const android = byId('android');
const screen = byId('screen');
const canvas = document.createElement('canvas');
const drawing = canvas.getContext('2d', { alpha: false });
canvas.width = 1280;
canvas.height = 720;
drawing.fillStyle = '#000';

let socket;
let bridgeOnline = false;
let pendingCamera = false;
let stream;
let timer;
let screenUrl;
let resumeToken;
let reconnectTimer;
let leavingPage = false;
const sessionKey = 'checkin-festival-session';
try { resumeToken = sessionStorage.getItem(sessionKey); } catch {}

function rememberSession(token) {
  resumeToken = token;
  try {
    if (token) sessionStorage.setItem(sessionKey, token);
    else sessionStorage.removeItem(sessionKey);
  } catch {}
}

function showCode(visible) {
  code.type = visible ? 'text' : 'password';
  toggleCode.setAttribute('aria-pressed', String(visible));
  byId('toggle-label').textContent = visible ? 'Ocultar' : 'Mostrar';
}

toggleCode.addEventListener('click', () => showCode(code.type === 'password'));

function send(message) {
  if (socket?.readyState === WebSocket.OPEN) socket.send(JSON.stringify(message));
}

function updateCameraButtons() {
  start.hidden = Boolean(stream);
  start.disabled = !bridgeOnline || android.hidden || pendingCamera;
  stop.hidden = !stream;
}

function stopCamera() {
  clearTimeout(timer);
  for (const track of stream?.getTracks() ?? []) track.stop();
  stream = undefined;
  preview.srcObject = null;
  preview.hidden = true;
  cameraStatus.textContent = '';
  send({ type: 'camera', active: false });
  updateCameraButtons();
}

function clearScreen() {
  android.hidden = true;
  screen.removeAttribute('src');
  if (screenUrl) URL.revokeObjectURL(screenUrl);
  screenUrl = undefined;
  updateCameraButtons();
}

function setBridge(connected) {
  bridgeOnline = connected;
  stopCamera();
  clearScreen();
  status.textContent = connected ? 'Android conectado. Aguardando a tela do aplicativo.'
    : 'Aguardando o computador que executa o aplicativo.';
}

function openConnection(message) {
  clearTimeout(reconnectTimer);
  connect.disabled = true;
  status.textContent = 'Conectando…';
  const url = new URL('/station', location.href);
  url.protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
  const connection = new WebSocket(url);
  socket = connection;
  connection.addEventListener('open', () => {
    if (socket === connection) send(message);
    message = undefined;
  }, { once: true });
  connection.addEventListener('message', ({ data }) => {
    if (socket !== connection) return;
    if (data instanceof Blob) {
      const previousUrl = screenUrl;
      screenUrl = URL.createObjectURL(new Blob([data], { type: 'image/png' }));
      screen.src = screenUrl;
      if (previousUrl) URL.revokeObjectURL(previousUrl);
      android.hidden = false;
      status.textContent = 'Aplicativo conectado.';
      updateCameraButtons();
      return;
    }
    const message = JSON.parse(data);
    if (message.type === 'authenticated') {
      rememberSession(message.sessionToken);
      code.value = '';
      showCode(false);
      login.hidden = true;
      byId('station').hidden = false;
      setBridge(false);
    }
    if (message.type === 'bridge') setBridge(message.connected);
    if (message.type === 'queued') {
      status.textContent = message.androids === 0 ? 'Aguardando um emulador Android.'
        : `Androids em uso. Posição na fila: ${message.position}.`;
    }
    if (message.type === 'waiting-app') {
      status.textContent = 'Abra o Multi Autoatendimento no Android.';
      stopCamera();
      clearScreen();
    }
  });
  connection.addEventListener('close', event => {
    if (socket !== connection) return;
    socket = undefined;
    setBridge(false);
    if (event.code === 4001 || event.code === 4002) rememberSession(undefined);
    if (resumeToken && !leavingPage) {
      status.textContent = 'Reconectando…';
      reconnectTimer = setTimeout(restoreSession, 3000);
      return;
    }
    login.hidden = false;
    byId('station').hidden = true;
    connect.disabled = false;
    status.textContent = event.reason || 'Conexão encerrada. Conecte novamente para continuar.';
  });
}

function restoreSession() {
  if (resumeToken && !leavingPage && !document.hidden && !socket) {
    openConnection({ type: 'resume', sessionToken: resumeToken });
  }
}

login.addEventListener('submit', event => {
  event.preventDefault();
  const token = code.value.trim();
  if (token.length < 6) {
    status.textContent = 'Digite um código com pelo menos seis caracteres.';
    return;
  }
  openConnection({ type: 'authenticate', token });
});

function sendFrame(source) {
  if (stream !== source) return;
  const width = preview.videoWidth;
  const height = preview.videoHeight;
  if (!width || !height || socket?.readyState !== WebSocket.OPEN || socket.bufferedAmount > 350_000) {
    timer = setTimeout(() => sendFrame(source), 130);
    return;
  }
  const scale = Math.min(canvas.width / width, canvas.height / height);
  const fittedWidth = width * scale;
  const fittedHeight = height * scale;
  drawing.fillRect(0, 0, canvas.width, canvas.height);
  drawing.drawImage(preview, (canvas.width - fittedWidth) / 2, (canvas.height - fittedHeight) / 2,
    fittedWidth, fittedHeight);
  canvas.toBlob(frame => {
    if (stream !== source) return;
    if (frame?.size <= 512 * 1024 && socket?.readyState === WebSocket.OPEN) socket.send(frame);
    timer = setTimeout(() => sendFrame(source), 120);
  }, 'image/jpeg', .75);
}

start.addEventListener('click', async () => {
  pendingCamera = true;
  updateCameraButtons();
  const connection = socket;
  try {
    if (!navigator.mediaDevices?.getUserMedia) throw new Error('Abra a estação pelo endereço HTTPS para usar a câmera.');
    const camera = await navigator.mediaDevices.getUserMedia({
      audio: false,
      video: { facingMode: { ideal: 'environment' }, width: { ideal: 1280 }, height: { ideal: 720 } },
    });
    if (socket !== connection || !bridgeOnline || android.hidden || document.hidden) {
      for (const track of camera.getTracks()) track.stop();
      return;
    }
    stream = camera;
    preview.srcObject = camera;
    preview.hidden = false;
    await preview.play();
    if (stream !== camera) return;
    for (const track of camera.getVideoTracks()) track.addEventListener('ended', stopCamera, { once: true });
    send({ type: 'camera', active: true });
    cameraStatus.textContent = 'Aponte para o código da pulseira e confira o resultado na tela do aplicativo.';
    sendFrame(camera);
  } catch (error) {
    stopCamera();
    cameraStatus.textContent = error.name === 'NotAllowedError'
      ? 'Permita o acesso à câmera nos ajustes do Safari e tente novamente.'
      : 'Câmera indisponível. Abra a estação em HTTPS e tente novamente.';
  } finally {
    pendingCamera = false;
    updateCameraButtons();
  }
});

stop.addEventListener('click', stopCamera);
screen.addEventListener('click', event => {
  const bounds = screen.getBoundingClientRect();
  send({ type: 'tap', x: (event.clientX - bounds.left) / bounds.width,
    y: (event.clientY - bounds.top) / bounds.height });
});
byId('disconnect').addEventListener('click', () => {
  rememberSession(undefined);
  clearTimeout(reconnectTimer);
  stopCamera();
  if (socket?.readyState === WebSocket.OPEN) send({ type: 'logout' });
  else {
    socket?.close();
    login.hidden = false;
    byId('station').hidden = true;
    connect.disabled = false;
    status.textContent = 'Sessão encerrada.';
  }
});
document.addEventListener('visibilitychange', () => {
  if (document.hidden) stopCamera();
  else restoreSession();
});
window.addEventListener('pagehide', () => {
  leavingPage = true;
  clearTimeout(reconnectTimer);
  stopCamera();
  socket?.close();
});
window.addEventListener('pageshow', event => {
  if (event.persisted) {
    leavingPage = false;
    if (socket?.readyState >= WebSocket.CLOSING) socket = undefined;
    restoreSession();
  }
});
restoreSession();
