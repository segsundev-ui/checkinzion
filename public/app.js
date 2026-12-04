import { CLOSING, HttpStation, OPEN, prefersHttpStation } from './station-transport.js';

const byId = id => document.getElementById(id);
const login = byId('login');
const loginView = byId('login-view');
const stationView = byId('station');
const code = byId('code');
const toggleCode = byId('toggle-code');
const connect = byId('connect');
const start = byId('start');
const stop = byId('stop');
const status = byId('status');
const controlStatus = byId('control-status');
const controls = byId('controls');
const keyboard = byId('keyboard');
const keyboardButton = byId('open-keyboard');
const preview = byId('preview');
const android = byId('android');
const screen = byId('screen');
const retry = byId('retry');
const fullscreen = byId('fullscreen');
const screenMenu = byId('screen-menu');
const canvas = document.createElement('canvas');
const drawing = canvas.getContext('2d', { alpha: false });
canvas.width = 1280;
canvas.height = 720;
drawing.fillStyle = '#000';

let socket;
let bridgeOnline = false;
let bridgeCamera = false;
let pendingCamera = false;
let stream;
let timer;
let screenUrl;
let screenTimer;
let loadingUrl;
let nextFrame;
let gesture;
let resumeToken;
let reconnectTimer;
let reconnectAttempts = 0;
let useHttp = prefersHttpStation();
let preferFullscreen = useHttp || matchMedia('(pointer: coarse) and (max-width: 600px)').matches;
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
  const label = visible ? 'Ocultar código' : 'Mostrar código';
  toggleCode.setAttribute('aria-label', label);
  toggleCode.title = label;
}

toggleCode.addEventListener('click', () => showCode(code.type === 'password'));

function send(message) {
  if (socket?.readyState === OPEN) socket.send(JSON.stringify(message));
}

function updateCameraButtons() {
  start.hidden = !bridgeOnline || !bridgeCamera || android.hidden || Boolean(stream);
  start.disabled = pendingCamera;
  stop.hidden = !stream;
}

function setStage(title, detail, live = false) {
  retry.hidden = true;
  byId('stage-badge').dataset.state = live ? 'live' : 'waiting';
  byId('badge-text').textContent = title;
  byId('stage-state').hidden = live;
  byId('stage-title').textContent = title;
  byId('stage-detail').textContent = detail;
}

function setLoginStatus(message, busy = false) {
  status.dataset.busy = String(busy);
  status.textContent = message;
}

function toggleKeyboard(open) {
  keyboard.hidden = !open;
  keyboardButton.setAttribute('aria-expanded', String(open));
  if (open) byId('remote-text').focus();
  else byId('remote-text').value = '';
}

function showScreenTools(open) {
  stationView.dataset.tools = String(open);
  screenMenu.setAttribute('aria-expanded', String(open));
  screenMenu.setAttribute('aria-label', open ? 'Ocultar controles' : 'Mostrar controles');
  if (!open) toggleKeyboard(false);
}

function setFullscreen(enabled) {
  stationView.dataset.fullscreen = String(enabled);
  screenMenu.hidden = !enabled;
  fullscreen.setAttribute('aria-pressed', String(enabled));
  byId('fullscreen-label').textContent = enabled ? 'Reduzir tela' : 'Tela cheia';
  showScreenTools(false);
}

fullscreen.addEventListener('click', () => {
  preferFullscreen = stationView.dataset.fullscreen !== 'true';
  setFullscreen(preferFullscreen);
  (preferFullscreen ? screenMenu : fullscreen).focus();
});
screenMenu.addEventListener('click', () => showScreenTools(stationView.dataset.tools !== 'true'));

const visualViewport = window.visualViewport;
visualViewport?.addEventListener('resize', () => {
  const offset = Math.max(0, window.innerHeight - visualViewport.height - visualViewport.offsetTop);
  stationView.style.setProperty('--keyboard-offset', `${offset}px`);
});

function stopCamera() {
  const wasStreaming = Boolean(stream);
  clearTimeout(timer);
  for (const track of stream?.getTracks() ?? []) track.stop();
  stream = undefined;
  preview.srcObject = null;
  preview.hidden = true;
  controlStatus.textContent = '';
  if (wasStreaming) send({ type: 'camera', active: false });
  updateCameraButtons();
}

function clearScreen() {
  clearTimeout(screenTimer);
  gesture = undefined;
  android.hidden = true;
  controls.hidden = true;
  fullscreen.hidden = true;
  setFullscreen(false);
  screen.removeAttribute('src');
  if (screenUrl) URL.revokeObjectURL(screenUrl);
  screenUrl = undefined;
  if (loadingUrl) URL.revokeObjectURL(loadingUrl);
  loadingUrl = undefined;
  nextFrame = undefined;
  updateCameraButtons();
}

function setBridge(connected, camera = false) {
  bridgeOnline = connected;
  bridgeCamera = camera;
  stopCamera();
  clearScreen();
  if (connected) setStage('Android conectado', 'Carregando a tela do Recepção de Clientes.');
  else setStage('Aguardando Android', 'A tela do aplicativo aparece assim que o emulador se conectar.');
}

function displayFrame(frame) {
  if (loadingUrl) {
    nextFrame = frame;
    return;
  }
  const url = URL.createObjectURL(frame);
  loadingUrl = url;
  function complete() {
    loadingUrl = undefined;
    const pending = nextFrame;
    nextFrame = undefined;
    if (pending) displayFrame(pending);
  }
  const image = new Image();
  image.onload = () => {
    if (loadingUrl !== url) return;
    const previousUrl = screenUrl;
    screenUrl = url;
    screen.src = url;
    if (previousUrl) URL.revokeObjectURL(previousUrl);
    if (android.hidden) {
      android.hidden = false;
      controls.hidden = false;
      fullscreen.hidden = false;
      setFullscreen(preferFullscreen);
      setStage('Ao vivo', '', true);
      updateCameraButtons();
    }
    clearTimeout(screenTimer);
    screenTimer = setTimeout(() => {
      stopCamera();
      clearScreen();
      setStage('Aguardando imagem', 'A tela volta quando o Android voltar a enviar imagens.');
    }, 6000);
    complete();
  };
  image.onerror = () => {
    if (loadingUrl !== url) return;
    URL.revokeObjectURL(url);
    complete();
  };
  image.src = url;
}

function showLogin(message = '') {
  login.hidden = false;
  loginView.hidden = false;
  stationView.hidden = true;
  connect.disabled = false;
  setLoginStatus(message);
}

function openConnection(authentication) {
  clearTimeout(reconnectTimer);
  connect.disabled = true;
  setLoginStatus('Conectando…', true);
  const url = new URL('/station', location.href);
  url.protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
  const http = useHttp;
  let connection;
  try {
    connection = http ? new HttpStation(authentication) : new WebSocket(url);
    if (!http) connection.binaryType = 'arraybuffer';
  } catch (error) {
    if (http) throw error;
    useHttp = true;
    return openConnection(authentication);
  }
  socket = connection;
  let healthyTimer;
  const handshake = http ? undefined : setTimeout(() => {
    handleClose({ code: 1006 });
    connection.close();
  }, 5000);
  if (!http) connection.addEventListener('open', () => {
    if (socket === connection) send(authentication);
  }, { once: true });
  connection.addEventListener('message', ({ data }) => {
    if (socket !== connection) return;
    if (data instanceof Blob || data instanceof ArrayBuffer) {
      if (bridgeOnline) {
        reconnectAttempts = 0;
        if (data instanceof Blob) displayFrame(data);
        else {
          const signature = new Uint8Array(data, 0, 2);
          const type = signature[0] === 0xff && signature[1] === 0xd8 ? 'image/jpeg' : 'image/png';
          displayFrame(new Blob([data], { type }));
        }
      }
      return;
    }
    const message = http ? data : JSON.parse(data);
    if (message.type === 'authenticated') {
      clearTimeout(handshake);
      authentication = undefined;
      healthyTimer = setTimeout(() => { reconnectAttempts = 0; }, 10_000);
      rememberSession(message.sessionToken);
      code.value = '';
      showCode(false);
      login.hidden = true;
      loginView.hidden = true;
      stationView.hidden = false;
      setBridge(false);
    }
    if (message.type === 'bridge') setBridge(message.connected, message.camera !== false);
    if (message.type === 'queued') {
      if (message.androids === 0) {
        setStage('Aguardando Android', 'Seu código foi aceito. A tela aparece assim que um emulador se conectar.');
      } else {
        setStage('Androids em uso', `Posição ${message.position} na fila. A tela abre automaticamente quando liberar.`);
      }
    }
    if (message.type === 'waiting-app') {
      stopCamera();
      clearScreen();
      setStage('Aguardando aplicativo', 'Abra o Recepção de Clientes no Android para liberar a tela.');
    }
    if (message.type === 'waiting-device') {
      stopCamera();
      clearScreen();
      setStage('Iniciando Android', 'A ponte está conectada. Aguarde o emulador ficar pronto.');
    }
  });
  function handleClose(event) {
    if (socket !== connection) return;
    clearTimeout(handshake);
    clearTimeout(healthyTimer);
    socket = undefined;
    setBridge(false);
    if (leavingPage) return;
    if (!http && event.code === 1006) {
      useHttp = true;
      if (authentication && !document.hidden) return openConnection(authentication);
    }
    if (event.code === 4001 || event.code === 4002) rememberSession(undefined);
    if (resumeToken && [1001, 1006, 1011, 1012].includes(event.code)) {
      if (reconnectAttempts >= 4) {
        if (stationView.hidden) return showLogin('Conexão interrompida. Tente conectar novamente.');
        setStage('Conexão interrompida', 'Toque em Reconectar para retomar a sessão.');
        retry.hidden = false;
        return;
      }
      setLoginStatus('Reconectando…', true);
      setStage('Reconectando', 'A sessão será retomada quando a conexão voltar.');
      reconnectTimer = setTimeout(restoreSession, 1000 * 2 ** reconnectAttempts++);
      return;
    }
    showLogin(event.reason || (event.code === 1000 ? '' : 'Conexão encerrada. Tente conectar novamente.'));
  }
  connection.addEventListener('close', handleClose);
}

function restoreSession() {
  if (resumeToken && !leavingPage && !document.hidden && !socket && retry.hidden) {
    openConnection({ type: 'resume', sessionToken: resumeToken });
  }
}

retry.addEventListener('click', () => {
  reconnectAttempts = 0;
  setStage('Reconectando', 'Recuperando sua sessão.');
  restoreSession();
});

login.addEventListener('submit', event => {
  event.preventDefault();
  const token = code.value.trim();
  if (token.length < 6) {
    setLoginStatus('Digite um código com pelo menos seis caracteres.');
    return;
  }
  reconnectAttempts = 0;
  openConnection({ type: 'authenticate', token });
});

function sendFrame(source) {
  if (stream !== source) return;
  const width = preview.videoWidth;
  const height = preview.videoHeight;
  if (!width || !height || socket?.readyState !== OPEN || socket.bufferedAmount > 350_000) {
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
    if (frame?.size <= 512 * 1024 && socket?.readyState === OPEN) socket.send(frame);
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
    if (socket !== connection || !bridgeOnline || !bridgeCamera || android.hidden || document.hidden) {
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
    sendFrame(camera);
  } catch (error) {
    stopCamera();
    controlStatus.textContent = error.name === 'NotAllowedError'
      ? 'Permita o acesso à câmera nos ajustes do Safari e tente novamente.'
      : 'Câmera indisponível. Abra a estação em HTTPS e tente novamente.';
  } finally {
    pendingCamera = false;
    updateCameraButtons();
  }
});

stop.addEventListener('click', stopCamera);
function screenPoint(event) {
  const bounds = screen.getBoundingClientRect();
  const unit = value => Math.max(0, Math.min(1, value));
  return {
    x: unit((event.clientX - bounds.left) / bounds.width),
    y: unit((event.clientY - bounds.top) / bounds.height),
  };
}

screen.addEventListener('pointerdown', event => {
  if (!event.isPrimary || event.button !== 0) return;
  gesture = { id: event.pointerId, time: performance.now(), ...screenPoint(event) };
  screen.setPointerCapture(event.pointerId);
});
screen.addEventListener('pointerup', event => {
  if (gesture?.id !== event.pointerId) return;
  const { x, y, time } = gesture;
  const end = screenPoint(event);
  gesture = undefined;
  if (Math.hypot(end.x - x, end.y - y) < .03) send({ type: 'tap', ...end });
  else send({
    type: 'swipe', x, y, toX: end.x, toY: end.y,
    duration: Math.max(80, Math.min(650, Math.round(performance.now() - time))),
  });
});
screen.addEventListener('pointercancel', () => { gesture = undefined; });

byId('go-back').addEventListener('click', () => send({ type: 'key', key: 'back' }));
byId('send-enter').addEventListener('click', () => send({ type: 'key', key: 'enter' }));
keyboardButton.addEventListener('click', () => toggleKeyboard(keyboard.hidden));
keyboard.addEventListener('submit', event => {
  event.preventDefault();
  const input = byId('remote-text');
  if (!/^[A-Za-z0-9 @._+,:\/-]{1,100}$/.test(input.value)) {
    controlStatus.textContent = 'Use letras sem acento, números e pontuação simples.';
    return;
  }
  send({ type: 'text', text: input.value });
  input.value = '';
  controlStatus.textContent = '';
});
byId('disconnect').addEventListener('click', () => {
  rememberSession(undefined);
  clearTimeout(reconnectTimer);
  stopCamera();
  if (socket instanceof HttpStation) socket.close(true);
  else if (socket?.readyState === OPEN) send({ type: 'logout' });
  else {
    socket?.close();
    showLogin();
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
    if (socket?.readyState >= CLOSING) socket = undefined;
    restoreSession();
  }
});
restoreSession();
