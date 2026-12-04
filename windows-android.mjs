import { execFile, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream, existsSync } from 'node:fs';
import { mkdir, open } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const run = promisify(execFile);
const packageName = 'com.tisoft.multi_autoatendimento';
const apkHash = 'e864673ba72ef9a4349e436b8da799c7e8ade1ad02fcd1028b22330e6fadab6f';
const preparedSdk = join(tmpdir(), 'festival-natal-android');
const standardSdk = join(process.env.LOCALAPPDATA ?? tmpdir(), 'Android', 'Sdk');
const sdk = process.env.ANDROID_HOME || process.env.ANDROID_SDK_ROOT
  || (existsSync(join(standardSdk, 'emulator', 'emulator.exe')) ? standardSdk : preparedSdk);
const avdName = process.env.ANDROID_AVD_NAME ?? 'FestivalAPK';
const apk = process.env.APK_PATH ?? join(process.env.USERPROFILE ?? tmpdir(), 'Downloads', 'multi-autoatendimento.apk');
const adbBin = join(sdk, 'platform-tools', 'adb.exe');
const emulatorBin = join(sdk, 'emulator', 'emulator.exe');
const port = Number(process.env.ANDROID_PORT ?? 5562);
const serial = `emulator-${port}`;
const stationId = process.env.STATION_ID ?? 'festival-windows';
const logs = join(process.env.LOCALAPPDATA ?? tmpdir(), 'CheckinFestival', 'Emulator');
const { BRIDGE_TOKEN: bridgeToken, ...deviceEnv } = process.env;
deviceEnv.ANDROID_HOME = sdk;
deviceEnv.ANDROID_SDK_ROOT = sdk;
deviceEnv.ANDROID_EMULATOR_HOME = logs;
if (!deviceEnv.ANDROID_AVD_HOME && sdk === preparedSdk) deviceEnv.ANDROID_AVD_HOME = join(sdk, 'avd');

let emulator;
let bridge;
let shuttingDown = false;

const execute = (file, args, timeout = 5000) => run(file, args, {
  env: deviceEnv, timeout, windowsHide: true,
});
const android = (...args) => execute(adbBin, ['-s', serial, ...args]);

async function stop() {
  if (shuttingDown) return;
  shuttingDown = true;
  bridge?.kill();
  if (emulator) {
    await android('emu', 'kill').catch(() => {});
    if (emulator.exitCode === null && !emulator.killed) emulator.kill();
  }
}

process.once('SIGINT', () => void stop());
process.once('SIGTERM', () => void stop());

async function runAndroid() {
  if (process.platform !== 'win32') throw new Error('Use este inicializador no Windows.');
  if (!existsSync(adbBin) || !existsSync(emulatorBin)) throw new Error('O SDK precisa incluir Android Emulator e Platform-Tools.');
  if (!/^[a-zA-Z0-9._-]{1,64}$/.test(avdName)) throw new Error('ANDROID_AVD_NAME inválido.');
  if (!/^[-a-z0-9]{1,32}$/.test(stationId)) throw new Error('STATION_ID inválido.');
  if (!Number.isInteger(port) || port < 5554 || port > 5680 || port % 2) throw new Error('Use uma porta par entre 5554 e 5680.');
  if (!/^[-_a-zA-Z0-9]{32,128}$/.test(bridgeToken ?? '')) throw new Error('Configure BRIDGE_TOKEN com a chave da ponte no Render.');
  const relayUrl = new URL(process.env.RELAY_URL ?? 'https://checkin-festival.onrender.com');
  if (relayUrl.protocol !== 'https:' && !(relayUrl.protocol === 'http:' && relayUrl.hostname === '127.0.0.1')) {
    throw new Error('Use a URL HTTPS do Web Service.');
  }

  const hash = createHash('sha256');
  for await (const block of createReadStream(apk)) hash.update(block);
  if (hash.digest('hex') !== apkHash) throw new Error('O arquivo selecionado difere do APK original.');
  await mkdir(logs, { recursive: true });
  const { stdout: avds } = await execute(emulatorBin, ['-list-avds']);
  if (!avds.split(/\r?\n/).includes(avdName)) throw new Error(`O Android Emulator precisa do AVD ${avdName}.`);
  const { stdout: devices } = await execute(adbBin, ['devices']);
  if (devices.split(/\r?\n/).some(line => line.split(/\s+/)[0] === serial)) {
    const { stdout } = await android('emu', 'avd', 'name');
    if (stdout.split('\n')[0].trim() !== avdName) throw new Error(`A porta ${port} pertence a outro Android.`);
  } else {
    const stdout = await open(join(logs, `${stationId}.log`), 'w');
    const stderr = await open(join(logs, `${stationId}-error.log`), 'w');
    try {
      emulator = spawn(emulatorBin, [
        '-avd', avdName, '-port', String(port), '-no-window', '-no-snapshot',
        '-gpu', 'software', '-cores', '2', '-memory', '1536', '-no-boot-anim', '-no-audio',
      ], { env: deviceEnv, windowsHide: true, stdio: ['ignore', stdout.fd, stderr.fd] });
      await new Promise((resolve, reject) => {
        emulator.once('spawn', resolve);
        emulator.once('error', reject);
      });
    } finally {
      await Promise.all([stdout.close(), stderr.close()]);
    }
  }

  console.log('Aguardando o Android iniciar.');
  const deadline = Date.now() + 150_000;
  while (!shuttingDown) {
    if (emulator && emulator.exitCode !== null) throw new Error(`Android Emulator encerrou. Logs em ${logs}.`);
    const ready = await android('shell', 'getprop', 'sys.boot_completed').catch(() => null);
    if (ready?.stdout.trim() === '1') break;
    if (Date.now() >= deadline) throw new Error('O Android não terminou de iniciar.');
    await delay(1800);
  }
  if (shuttingDown) return;
  await android('shell', 'settings', 'put', 'secure', 'immersive_mode_confirmations', 'confirmed');
  await android('shell', 'svc', 'wifi', 'enable').catch(() => {});
  await android('shell', 'svc', 'data', 'enable').catch(() => {});
  const { stdout: installed } = await android('shell', 'pm', 'path', packageName).catch(() => ({ stdout: '' }));
  const baseApk = installed.match(/^package:(\/data\/app\/[a-zA-Z0-9_./~+=-]+\.apk)\s*$/m)?.[1];
  const installedApk = baseApk && await android('shell', 'sha256sum', baseApk).catch(() => null);
  if (installedApk?.stdout.split(/\s+/)[0] !== apkHash) {
    const { stdout } = await execute(adbBin, ['-s', serial, 'install', '-r', apk], 90_000);
    if (!/^Success\s*$/m.test(stdout)) throw new Error('O Android não instalou o APK.');
  }
  const { stdout: start } = await execute(adbBin, ['-s', serial, 'shell', 'am', 'start', '-W', '-n',
    `${packageName}/.MainActivity`], 30_000);
  if (!/^Status: ok\s*$/m.test(start)) throw new Error('O Android não abriu o Multi Autoatendimento.');
  console.log('APK original aberto. Conectando ao site.');

  bridge = spawn(process.execPath, [join(dirname(fileURLToPath(import.meta.url)), 'bridge.mjs')], {
    env: { ...deviceEnv, BRIDGE_TOKEN: bridgeToken, ADB_BIN: adbBin, ANDROID_SERIAL: serial,
      STATION_ID: stationId, RELAY_URL: relayUrl.href, CAMERA_MODE: 'screen' },
    windowsHide: true,
    stdio: 'inherit',
  });
  await new Promise((resolve, reject) => {
    bridge.once('error', reject);
    bridge.once('exit', code => {
      if (code && !shuttingDown) reject(new Error('A ponte encerrou. Confira a mensagem de conexão.'));
      else resolve();
    });
  });
}

try {
  await runAndroid();
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
} finally {
  await stop();
}
