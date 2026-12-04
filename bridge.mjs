import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import WebSocket from 'ws';
import { androidInputArgs, isAndroidControl } from './android-controls.mjs';

const run = promisify(execFile);
const appId = 'com.tisoft.multi_autoatendimento';
const serial = process.env.ANDROID_SERIAL ?? 'emulator-5554';
const videoDevice = process.env.VIDEO_DEVICE ?? '/dev/video10';
const cameraMode = process.env.CAMERA_MODE ?? (process.platform === 'win32' ? 'screen' : 'v4l2');
const ffmpeg = process.env.FFMPEG_BIN ?? 'ffmpeg';
const adb = process.env.ADB_BIN ?? 'adb';
const token = process.env.BRIDGE_TOKEN;
const stationId = process.env.STATION_ID ?? 'festival';
const relayUrl = new URL('/bridge', process.env.RELAY_URL ?? 'http://127.0.0.1:10000');
relayUrl.searchParams.set('station', stationId);
if (cameraMode === 'screen') relayUrl.searchParams.set('camera', '0');

if (relayUrl.protocol === 'https:') relayUrl.protocol = 'wss:';
if (relayUrl.protocol === 'http:' && ['127.0.0.1', 'localhost'].includes(relayUrl.hostname)) {
  relayUrl.protocol = 'ws:';
}
const localRelay = ['127.0.0.1', 'localhost'].includes(relayUrl.hostname);
if (relayUrl.protocol !== 'wss:' && !(relayUrl.protocol === 'ws:' && localRelay)) {
  throw new Error('Use HTTPS em RELAY_URL.');
}
if (!/^[-_a-zA-Z0-9]{32,128}$/.test(token ?? '')) throw new Error('Configure BRIDGE_TOKEN.');
if (!/^[-a-z0-9]{1,32}$/.test(stationId)) throw new Error('Configure STATION_ID.');
if (!/^emulator-\d+$/.test(serial)) throw new Error('ANDROID_SERIAL deve identificar um emulador local.');
if (!['screen', 'v4l2'].includes(cameraMode)) throw new Error('CAMERA_MODE deve ser screen ou v4l2.');
if (cameraMode === 'v4l2' && !/^\/dev\/video\d+$/.test(videoDevice)) {
  throw new Error('Configure VIDEO_DEVICE, por exemplo /dev/video10.');
}

const blankFrame = cameraMode === 'v4l2' ? (await run(ffmpeg, [
  '-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', 'color=black:s=1280x720',
  '-frames:v', '1', '-c:v', 'mjpeg', '-f', 'image2pipe', 'pipe:1',
], { encoding: 'buffer', timeout: 10_000 })).stdout : undefined;

const camera = blankFrame ? spawn(ffmpeg, [
  '-hide_banner', '-loglevel', 'error',
  '-f', 'image2pipe', '-framerate', '10', '-vcodec', 'mjpeg', '-i', 'pipe:0',
  '-vf', 'scale=1280:720:force_original_aspect_ratio=decrease,pad=1280:720:(ow-iw)/2:(oh-ih)/2,setsar=1',
  '-pix_fmt', 'yuyv422', '-f', 'v4l2', videoDevice,
], { stdio: ['pipe', 'ignore', 'inherit'] }) : undefined;

let socket;
let session;
let cameraActive = false;
let lastFrame = blankFrame;
let frameDeadline = 0;
let captureSize;
let inputInProgress = false;
let waiting;
let exiting = false;
let lastSocketError;
let lastLaunchAttempt = -Infinity;

function blankCamera() {
  lastFrame = blankFrame;
  frameDeadline = 0;
}

const feed = camera ? setInterval(() => {
  if (!camera.stdin.destroyed && camera.stdin.writableLength === 0) {
    camera.stdin.write(performance.now() < frameDeadline ? lastFrame : blankFrame);
  }
}, 100) : undefined;

function shutdown(code) {
  if (exiting) return;
  exiting = true;
  clearInterval(feed);
  clearTimeout(captureTimer);
  socket?.terminate();
  camera?.kill();
  process.exitCode = code;
}

camera?.stdin.on('error', () => shutdown(1));
camera?.on('error', error => {
  console.error(error.message);
  shutdown(1);
});
camera?.on('exit', () => shutdown(1));
process.on('SIGINT', () => shutdown(0));
process.on('SIGTERM', () => shutdown(0));

async function android(...args) {
  const { stdout } = await run(adb, ['-s', serial, ...args], {
    encoding: 'buffer',
    timeout: 3500,
    maxBuffer: 4 * 1024 * 1024,
    windowsHide: true,
  });
  return stdout;
}

async function focusedWindow() {
  const output = (await android('shell', 'dumpsys', 'window')).toString();
  return output.split('\n').find(line => line.includes('mCurrentFocus=')) ?? '';
}

function isAppWindow(window) {
  return window.includes(` ${appId}/`);
}

async function capture() {
  const started = performance.now();
  const connection = socket;
  const assignedSession = session;
  let deviceState = 'waiting-device';
  try {
    if (!assignedSession || connection?.readyState !== WebSocket.OPEN || connection.bufferedAmount > 750_000) return;
    const window = await focusedWindow();
    deviceState = 'waiting-app';
    if (!isAppWindow(window)) {
      const now = performance.now();
      if (window.includes(' com.android.launcher3/') && now - lastLaunchAttempt >= 6000
        && socket === connection && session === assignedSession) {
        lastLaunchAttempt = now;
        await android('shell', 'am', 'start', '-n', `${appId}/.MainActivity`);
      }
      throw new Error('App fora de foco');
    }
    const png = await android('exec-out', 'screencap', '-p');
    if (png.length < 24 || png.length > 2 * 1024 * 1024 || png.readUInt32BE(0) !== 0x89504e47) return;
    if (!isAppWindow(await focusedWindow())) throw new Error('App fora de foco');
    if (socket !== connection || session !== assignedSession) return;
    captureSize = { width: png.readUInt32BE(16), height: png.readUInt32BE(20) };
    waiting = undefined;
    const header = Buffer.alloc(4);
    header.writeUInt32BE(assignedSession);
    connection.send(Buffer.concat([header, png]));
  } catch {
    if (session !== assignedSession || socket !== connection) return;
    captureSize = undefined;
    blankCamera();
    if (waiting !== deviceState && connection?.readyState === WebSocket.OPEN) {
      waiting = deviceState;
      connection.send(JSON.stringify({ type: deviceState, session: assignedSession }));
    }
  } finally {
    if (!exiting) {
      const delay = assignedSession && !waiting ? Math.max(35, 220 - (performance.now() - started)) : 250;
      captureTimer = setTimeout(capture, waiting ? 750 : delay);
    }
  }
}
let captureTimer = setTimeout(capture, 0);

async function input(message) {
  const size = captureSize;
  const assignedSession = session;
  if (inputInProgress || !assignedSession || !size) return;
  inputInProgress = true;
  try {
    if (isAppWindow(await focusedWindow()) && session === assignedSession) {
      await android('shell', 'input', ...androidInputArgs(message, size));
    }
  } catch {
    if (session === assignedSession) captureSize = undefined;
  } finally {
    inputInProgress = false;
  }
}

function connect() {
  if (exiting) return;
  socket = new WebSocket(relayUrl, {
    headers: { Authorization: `Bearer ${token}` },
    handshakeTimeout: 5000,
    maxPayload: 512 * 1024,
  });
  let watchdog;
  const expectHeartbeat = () => {
    clearTimeout(watchdog);
    watchdog = setTimeout(() => socket.terminate(), 40_000);
  };
  socket.on('open', () => {
    lastSocketError = undefined;
    console.log('Ponte conectada ao serviço web.');
    expectHeartbeat();
  });
  socket.on('ping', expectHeartbeat);
  socket.on('message', (data, binary) => {
    if (binary) {
      if (session && camera && cameraActive && captureSize) {
        lastFrame = data;
        frameDeadline = performance.now() + 550;
      }
      return;
    }
    let message;
    try { message = JSON.parse(data.toString()); } catch { return; }
    if (message?.type === 'operator') {
      session = message.connected === true && Number.isSafeInteger(message.session)
        && message.session > 0 && message.session <= 0xffffffff ? message.session : undefined;
      waiting = undefined;
      cameraActive = false;
      captureSize = undefined;
      blankCamera();
    }
    if (message?.type === 'camera') {
      cameraActive = Boolean(camera) && message.active === true;
      if (!cameraActive) blankCamera();
    }
    if (isAndroidControl(message)) void input(message);
  });
  socket.on('error', error => {
    if (lastSocketError !== error.message) console.error(`Falha de conexão da ponte: ${error.message}`);
    lastSocketError = error.message;
    if (/Unexpected server response: (401|403)$/.test(error.message)) shutdown(1);
  });
  socket.on('close', () => {
    clearTimeout(watchdog);
    session = undefined;
    cameraActive = false;
    captureSize = undefined;
    blankCamera();
    if (!exiting) setTimeout(connect, 2500);
  });
}

console.log(camera ? `Câmera virtual em ${videoDevice}.` : `Espelhando o Android ${serial}.`);
connect();
