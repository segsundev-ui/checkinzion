import sharp from 'sharp';
import { receptionApp } from './android-app.mjs';
import { screenMime } from './screen-frame.mjs';

const focusedWindow = 'dumpsys window windows | grep -m 1 -F mCurrentFocus=';
const appWindow = `*" ${receptionApp.packageName}/"*`;
const frameEnd = Buffer.from('FESTIVALCAPOK');
const away = Buffer.from('FESTIVALWAITAPP');
const launcher = Buffer.from('FESTIVALLAUNCHER');
let supportsRaw = true;
let cachedRaw;
let cachedScreen;

function captureCommand(options = '') {
  // The image stays local unless the target app has focus before and after capture.
  return [
    `focus() { ${focusedWindow}; }`,
    `case "$(focus)" in ${appWindow}) ;; *" com.android.launcher3/"*) printf ${launcher}; exit;; *) printf ${away}; exit;; esac`,
    `screencap ${options} || exit`,
    `case "$(focus)" in ${appWindow}) printf ${frameEnd};; *) printf ${away};; esac`,
  ].join('\n');
}

const rawCapture = captureCommand();
const pngCapture = captureCommand('-p');

async function frameFrom(android, command) {
  const output = await android('exec-out', command);
  if (output.equals(launcher)) return { state: 'launcher' };
  if (output.subarray(-away.length).equals(away)) return { state: 'waiting-app' };
  if (!output.subarray(-frameEnd.length).equals(frameEnd)) return { state: 'waiting-device' };
  return { data: output.subarray(0, -frameEnd.length) };
}

function rawScreen(data) {
  if (data.length < 12) return;
  const width = data.readUInt32LE(0);
  const height = data.readUInt32LE(4);
  const format = data.readUInt32LE(8);
  const channels = format === 3 ? 3 : 4;
  if (![1, 2, 3].includes(format) || !width || !height || width * height > 4_194_304) return;
  const offset = data.length - width * height * channels;
  if (offset !== 12 && offset !== 16) return;
  return { width, height, channels, pixels: data.subarray(offset) };
}

export async function readAndroidScreen(android) {
  if (supportsRaw) {
    const result = await frameFrom(android, rawCapture).catch(error => {
      if (error.code !== 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') throw error;
      return {};
    });
    if (result.state) return result;
    const raw = result.data && rawScreen(result.data);
    if (raw) {
      if (cachedRaw?.equals(result.data)) return cachedScreen;
      const { width, height, channels, pixels } = raw;
      const data = await sharp(pixels, { raw: { width, height, channels } })
        .removeAlpha()
        .resize({ width: 720, height: 1280, fit: 'inside', withoutEnlargement: true })
        .jpeg({ quality: 76 })
        .toBuffer();
      cachedRaw = result.data;
      cachedScreen = { data, width, height };
      return cachedScreen;
    }
    supportsRaw = false;
  }
  const result = await frameFrom(android, pngCapture);
  if (result.state) return result;
  const { data } = result;
  if (screenMime(data) !== 'image/png') return { state: 'waiting-device' };
  return { data, width: data.readUInt32BE(16), height: data.readUInt32BE(20) };
}

export function inputIfAppIsFocused(args) {
  // androidInputArgs only returns shell-safe words from validated controls.
  return `case "$(${focusedWindow})" in ${appWindow}) input ${args.join(' ')};; esac`;
}
