import { spawn } from 'node:child_process';
import ffmpeg from 'ffmpeg-static';
import { WebSocket } from 'ws';

export const fps = 8;

const palettes = [
  ['103653', '138a99', '70debe'],
  ['212447', '4752a1', '91c7ed'],
  ['482843', 'b95452', 'f8bf78'],
];

function demoInput(index) {
  const [a, b, c] = palettes[index];
  return ['-re', '-f', 'lavfi', '-i',
    `gradients=s=960x540:r=8:c0=0x${a}:c1=0x${b}:c2=0x${c}:n=3:` +
    `x0=60:y0=110:x1=900:y1=430:speed=0.004:seed=${index},` +
    'drawgrid=w=60:h=60:t=1:c=white@0.14'];
}

function startEncoder(camera) {
  const input = camera.url
    ? ['-rtsp_transport', 'tcp', '-timeout', '8000000', '-threads', '2', '-i', camera.url]
    : demoInput(camera.demo);
  // Never forward FFmpeg diagnostics, which can contain RTSP credentials.
  return spawn(ffmpeg, [
    '-nostdin', '-loglevel', 'error', ...input,
    '-map', '0:v:0', '-an', '-filter_threads', '1',
    '-vf', `fps=${fps},scale='min(1280,iw)':-2`, '-c:v', 'mjpeg',
    '-threads', '2', '-q:v', '5', '-f', 'mpjpeg', 'pipe:1',
  ], { stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true });
}

// FFmpeg's multipart output may split headers or JPEGs across stdout chunks.
export function frameReader(onFrame) {
  let pending = Buffer.alloc(0);
  let length = 0;
  return (chunk) => {
    pending = pending.length ? Buffer.concat([pending, chunk]) : chunk;
    while (pending.length) {
      if (!length) {
        const end = pending.indexOf('\r\n\r\n');
        if (end < 0 && pending.length < 1024) return;
        if (end < 0 || end > 1024) throw new Error('Invalid header');
        length = Number(/Content-length: (\d+)/i.exec(pending.toString('ascii', 0, end))?.[1]);
        if (!length || length > 8 * 1024 * 1024) throw new Error('Invalid frame size');
        pending = pending.subarray(end + 4);
      }
      if (pending.length < length) return;
      onFrame(pending.subarray(0, length));
      pending = pending.subarray(length);
      length = 0;
    }
  };
}

export class CameraStream {
  #clients = new Set();
  #recorder;
  #encoder;
  #timer;

  constructor(camera, encode = startEncoder) {
    this.camera = camera;
    this.encode = encode;
  }

  subscribe(client) {
    this.#clients.add(client);
    client.on('error', () => client.terminate());
    client.once('close', () => {
      this.#clients.delete(client);
      if (!this.#clients.size && !this.#recorder) this.stop();
    });
    this.#start();
  }

  record(recorder) {
    this.#recorder = recorder;
    if (recorder) this.#start();
    else if (!this.#clients.size) this.stop();
  }

  #start() {
    if (this.#encoder || this.camera.enabled === false) return;

    const encoder = this.#encoder = this.encode(this.camera);
    const fail = () => {
      if (this.#encoder !== encoder) return;
      this.stop();
      this.#recorder?.disconnected();
      for (const viewer of this.#clients) viewer.close(1011, 'Stream unavailable');
    };
    this.#timer = setTimeout(fail, 15000);
    const read = frameReader((jpeg) => {
      this.#timer.refresh();
      this.#recorder?.write(jpeg);
      for (const viewer of this.#clients) {
        // Drop frames for slow viewers instead of delaying the other clients.
        if (viewer.readyState === WebSocket.OPEN && viewer.bufferedAmount === 0) {
          viewer.send(jpeg);
        }
      }
    });
    encoder.once('error', fail);
    encoder.once('close', fail);
    encoder.stdout.on('error', fail);
    encoder.stdout.on('data', (chunk) => {
      if (this.#encoder !== encoder) return;
      try { read(chunk); } catch { fail(); }
    });
  }

  stop() {
    clearTimeout(this.#timer);
    this.#encoder?.kill('SIGKILL');
    this.#encoder = undefined;
  }

  disconnect() {
    this.stop();
    for (const client of this.#clients) client.close(4001, 'Camera changed');
  }
}
