import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import WebSocket from 'ws';

const run = promisify(execFile);
const appId = 'com.tisoft.multi_autoatendimento';
const serial = process.env.ANDROID_SERIAL ?? 'emulator-5554';
const videoDevice = process.env.VIDEO_DEVICE ?? '/dev/video10';
const ffmpeg = process.env.FFMPEG_BIN ?? 'ffmpeg';
const adb = process.env.ADB_BIN ?? 'adb';
const token = process.env.BRIDGE_TOKEN;
const stationId = process.env.STATION_ID ?? 'festival';
const relayUrl = new URL('/bridge', process.env.RELAY_URL ?? 'http://127.0.0.1:10000');
relayUrl.searchParams.set('station', stationId);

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
if (!/^\/dev\/video\d+$/.test(videoDevice)) throw new Error('Configure VIDEO_DEVICE, por exemplo /dev/video10.');

const { stdout: blankFrame } = await run(ffmpeg, [
  '-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', 'color=black:s=1280x720',
  '-frames:v', '1', '-c:v', 'mjpeg', '-f', 'image2pipe', 'pipe:1',
], { encoding: 'buffer', timeout: 10_000 });

const camera = spawn(ffmpeg, [
  '-hide_banner', '-loglevel', 'error',
  '-f', 'image2pipe', '-framerate', '10', '-vcodec', 'mjpeg', '-i', 'pipe:0',
  '-vf', 'scale=1280:720:force_original_aspect_ratio=decrease,pad=1280:720:(ow-iw)/2:(oh-ih)/2,setsar=1',
  '-pix_fmt', 'yuyv422', '-f', 'v4l2', videoDevice,
], { stdio: ['pipe', 'ignore', 'inherit'] });

let socket;
let session;
let cameraActive = false;
let lastFrame = blankFrame;
let frameDeadline = 0;
let captureSize;
let tapInProgress = false;
let waiting = false;
let exiting = false;

function blankCamera() {
  lastFrame = blankFrame;
  frameDeadline = 0;
}

const feed = setInterval(() => {
  if (!camera.stdin.destroyed && camera.stdin.writableLength === 0) {
    camera.stdin.write(performance.now() < frameDeadline ? lastFrame : blankFrame);
  }
}, 100);

function shutdown(code) {
  if (exiting) return;
  exiting = true;
  clearInterval(feed);
  clearTimeout(captureTimer);
  socket?.terminate();
  camera.kill();
  process.exitCode = code;
}

camera.stdin.on('error', () => shutdown(1));
camera.on('error', error => {
  console.error(error.message);
  shutdown(1);
});
camera.on('exit', () => shutdown(1));
process.on('SIGINT', () => shutdown(0));
process.on('SIGTERM', () => shutdown(0));

async function android(...args) {
  const { stdout } = await run(adb, ['-s', serial, ...args], {
    encoding: 'buffer',
    timeout: 3500,
    maxBuffer: 4 * 1024 * 1024,
  });
  return stdout;
}

async function appInForeground() {
  const output = (await android('shell', 'dumpsys', 'window')).toString();
  const focusedWindow = output.split('\n').find(line => line.includes('mCurrentFocus='));
  return focusedWindow?.includes(` ${appId}/`) ?? false;
}

async function capture() {
  const connection = socket;
  const assignedSession = session;
  try {
    if (!assignedSession || connection?.readyState !== WebSocket.OPEN || connection.bufferedAmount > 750_000) return;
    if (!(await appInForeground())) throw new Error('App fora de foco');
    const png = await android('exec-out', 'screencap', '-p');
    if (png.length < 24 || png.length > 2 * 1024 * 1024 || png.readUInt32BE(0) !== 0x89504e47) return;
    if (!(await appInForeground())) throw new Error('App fora de foco');
    if (socket !== connection || session !== assignedSession) return;
    captureSize = { width: png.readUInt32BE(16), height: png.readUInt32BE(20) };
    waiting = false;
    const header = Buffer.alloc(4);
    header.writeUInt32BE(assignedSession);
    connection.send(Buffer.concat([header, png]));
  } catch {
    if (session !== assignedSession || socket !== connection) return;
    captureSize = undefined;
    blankCamera();
    if (!waiting && connection?.readyState === WebSocket.OPEN) {
      waiting = true;
      connection.send(JSON.stringify({ type: 'waiting-app', session: assignedSession }));
    }
  } finally {
    if (!exiting) captureTimer = setTimeout(capture, 400);
  }
}
let captureTimer = setTimeout(capture, 0);

async function tap(x, y) {
  const size = captureSize;
  const assignedSession = session;
  if (tapInProgress || !assignedSession || !size || ![x, y].every(n => Number.isFinite(n) && n >= 0 && n <= 1)) return;
  tapInProgress = true;
  try {
    if (await appInForeground() && session === assignedSession) {
      const col = Math.min(size.width - 1, Math.floor(x * size.width));
      const row = Math.min(size.height - 1, Math.floor(y * size.height));
      await android('shell', 'input', 'tap', String(col), String(row));
    }
  } catch {
    if (session === assignedSession) captureSize = undefined;
  } finally {
    tapInProgress = false;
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
    console.log('Ponte conectada ao serviço web.');
    expectHeartbeat();
  });
  socket.on('ping', expectHeartbeat);
  socket.on('message', (data, binary) => {
    if (binary) {
      if (session && cameraActive && captureSize) {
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
      waiting = false;
      cameraActive = false;
      captureSize = undefined;
      blankCamera();
    }
    if (message?.type === 'camera') {
      cameraActive = message.active === true;
      if (!cameraActive) blankCamera();
    }
    if (message?.type === 'tap') void tap(message.x, message.y);
  });
  socket.on('error', () => {});
  socket.on('close', () => {
    clearTimeout(watchdog);
    session = undefined;
    cameraActive = false;
    captureSize = undefined;
    blankCamera();
    if (!exiting) setTimeout(connect, 2500);
  });
}

console.log(`Publicando câmera virtual em ${videoDevice}.`);
connect();
