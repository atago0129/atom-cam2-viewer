import { readFileSync } from 'node:fs';
import { isIPv4 } from 'node:net';
import { spawnSync } from 'node:child_process';
import ffmpeg from 'ffmpeg-static';
import { createViewer, demoCameras, parseConfig } from './viewer.js';

function loadCameras() {
  if (process.argv.includes('--demo')) return demoCameras;
  try {
    return parseConfig(readFileSync('cameras.json', 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT') return demoCameras;
    throw error;
  }
}

try {
  const host = process.env.VIEWER_HOST ?? '127.0.0.1';
  const port = Number(process.env.PORT ?? 8080);
  if (!isIPv4(host) || host === '0.0.0.0') {
    throw new Error('VIEWER_HOST には待ち受ける端末の IPv4 アドレスを指定してください。');
  }
  const cameras = loadCameras();
  if (!ffmpeg || spawnSync(ffmpeg, ['-version'], { stdio: 'ignore' }).status !== 0) {
    throw new Error('FFmpeg を起動できません。pnpm install または FFMPEG_BIN を確認してください。');
  }
  const file = process.argv.includes('--demo') ? null : 'cameras.json';
  const viewer = createViewer(cameras, host, process.env.RECORDINGS_DIR, file);
  viewer.server.listen(port, host, () => {
    if (cameras === demoCameras) console.log(file ? 'デモ表示中です。「カメラ設定」から実機を登録できます。' : 'デモ専用モードです。');
    if (!host.startsWith('127.')) console.warn('LAN 内から認証なしで視聴とカメラ・録画設定の変更ができます。');
    console.log(`ATOM Cam 2 Viewer  http://${host}:${viewer.server.address().port}`);
  });
  viewer.server.on('error', (error) => {
    console.error(`起動失敗 (${error.code})。待ち受けアドレスとポートを確認してください。`);
    process.exitCode = 1;
  });
  process.once('SIGINT', () => viewer.close());
  process.once('SIGTERM', () => viewer.close());
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
