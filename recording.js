import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { lstatSync, mkdirSync, readFileSync, renameSync, statfsSync, writeFileSync } from 'node:fs';
import { lstat, readdir, unlink } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import ffmpeg from 'ffmpeg-static';
import { fps } from './stream.js';

const hour = 3600000;
const reserve = 1024 ** 3;
const clipPattern = /^atom-\d{4}-\d\d-\d\dT\d\d-\d\d-\d\d\.\d{3}Z-[a-f0-9]{32}\.mp4$/;
const cameraPattern = /^cam-[0-9a-f]{24}$/;
const defaults = { enabled: false, hours: 168 };

function valid(setting) {
  return typeof setting?.enabled === 'boolean' && Number.isInteger(setting.hours)
    && setting.hours >= 1 && setting.hours <= 365 * 24;
}

function ensureDirectory(path) {
  mkdirSync(path, { recursive: true, mode: 0o700 });
  if (!lstatSync(path).isDirectory()) throw new Error('Invalid recording directory');
}

// Only visit known camera directories and finalized files owned by this app.
export async function expireClips(root, settings, active, now = Date.now(), cancelled = () => false) {
  if (Object.keys(settings).length === 0) return;
  if (!(await lstat(root)).isDirectory()) throw new Error('Invalid recording directory');
  let failed = false;
  for (const [id, setting] of Object.entries(settings)) {
    if (!cameraPattern.test(id) || !valid(setting)) continue;
    const dir = join(root, id);
    try {
      if (!(await lstat(dir)).isDirectory()) continue;
      for (const entry of await readdir(dir, { withFileTypes: true })) {
        if (!entry.isFile() || !clipPattern.test(entry.name)) continue;
        const path = join(dir, entry.name);
        if (active.has(path)) continue;
        const file = await lstat(path);
        if (cancelled()) return;
        if (file.isFile() && file.mtimeMs <= now - setting.hours * hour) await unlink(path);
      }
    } catch (error) {
      if (error.code !== 'ENOENT') failed = true;
    }
  }
  if (failed) throw new Error('Could not clean all recording directories');
}

class Recorder {
  state = 'off';
  #clip;

  constructor(stream, dir, active) {
    this.stream = stream;
    this.dir = dir;
    this.active = active;
  }

  start() {
    if (this.state === 'recording' || this.state === 'waiting') return;
    try {
      ensureDirectory(this.dir);
      this.state = 'waiting';
      this.stream.record(this);
    } catch {
      this.stop('error');
    }
  }

  stop(state = 'off') {
    this.state = state;
    this.stream.record(null);
    this.#finish();
  }

  disconnected() {
    this.stop('retrying');
  }

  #finish() {
    const clip = this.#clip;
    if (!clip) return;
    this.#clip = undefined;
    clip.child.stdin.end();
    const timeout = setTimeout(() => clip.child.kill('SIGKILL'), 10000);
    clip.child.once('close', () => clearTimeout(timeout));
  }

  #open() {
    const timestamp = new Date().toISOString().replaceAll(':', '-');
    const path = join(this.dir, `atom-${timestamp}-${randomUUID().replaceAll('-', '')}.mp4`);
    const child = spawn(ffmpeg, [
      '-nostdin', '-n', '-loglevel', 'error', '-progress', 'pipe:1',
      '-f', 'mjpeg', '-framerate', String(fps), '-probesize', '32', '-analyzeduration', '0',
      '-threads', '1', '-i', 'pipe:0', '-an', '-c:v', 'libx264',
      '-preset', 'veryfast', '-tune', 'zerolatency', '-crf', '23', '-threads', '2',
      '-pix_fmt', 'yuv420p', '-g', String(2 * fps),
      '-movflags', '+frag_keyframe+empty_moov+default_base_moof', '-flush_packets', '1', path,
    ], { stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true });
    const clip = this.#clip = { child, frames: 0 };
    this.active.set(path, child);
    const fail = () => {
      if (this.#clip === clip) this.stop('error');
    };
    child.once('error', fail);
    child.stdin.on('error', fail);
    child.stdout.on('error', fail);
    child.stdout.on('data', (chunk) => {
      if (this.#clip === clip && /frame=[1-9]/.test(chunk.toString())) this.state = 'recording';
    });
    child.once('close', () => {
      this.active.delete(path);
      if (this.#clip === clip) {
        this.#clip = undefined;
        this.stop('error');
      }
    });
    return clip;
  }

  write(jpeg) {
    try {
      const clip = this.#clip ?? this.#open();
      // A blocked disk must not build an unlimited queue or stall live video.
      if (clip.child.stdin.writableLength > 8 * 1024 * 1024) return this.stop('error');
      clip.child.stdin.write(jpeg);
      if (++clip.frames >= fps * 300) this.#finish();
    } catch {
      this.stop('error');
    }
  }
}

export class Recordings {
  #settings = {};
  #revision = randomUUID();
  #active = new Map();
  #jobs = [];
  #timer;
  #cleaning;
  #cleanupError = false;
  #free;
  #unavailable = false;

  constructor(streams, root) {
    this.root = resolve(root);
    this.file = join(this.root, 'settings.json');
    this.#setStreams(streams);
  }

  #setStreams(streams) {
    const previous = new Map(this.#jobs.map((job) => [job.recorder.stream, job]));
    const seen = new Map();
    this.#jobs = streams.map((stream) => {
      const url = stream.camera.url && new URL(stream.camera.url);
      // Credentials can change without moving the camera to a different archive.
      const input = url ? url.host + url.pathname + url.search : `demo-${stream.camera.demo}`;
      const occurrence = seen.get(input) ?? 0;
      seen.set(input, occurrence + 1);
      const hash = createHash('sha256').update(JSON.stringify([input, occurrence])).digest('hex');
      const id = 'cam-' + hash.slice(0, 24);
      const existing = previous.get(stream);
      if (existing?.id === id) {
        previous.delete(stream);
        return existing;
      }
      return { id, recorder: new Recorder(stream, join(this.root, id), this.#active) };
    });
    for (const { recorder } of previous.values()) recorder.stop();
  }

  reconfigure(streams) {
    this.#setStreams(streams);
    this.#revision = randomUUID();
    if (!this.#unavailable) this.#sync();
  }

  start() {
    try {
      if (!lstatSync(this.root).isDirectory()) throw new Error();
      const data = JSON.parse(readFileSync(this.file, 'utf8'));
      if (!data || Array.isArray(data) || typeof data !== 'object' ||
          Object.entries(data).some(([id, setting]) => !cameraPattern.test(id) || !valid(setting))) {
        throw new Error();
      }
      this.#settings = data;
    } catch (error) {
      if (error.code !== 'ENOENT') {
        this.#unavailable = true;
        console.error('録画設定を読み込めません。保存先を確認してください。');
        return;
      }
    }
    this.#sync();
    this.#cleanup();
    let ticks = 0;
    this.#timer = setInterval(() => {
      this.#sync();
      if (++ticks % 12 === 0) this.#cleanup();
    }, 5000);
  }

  #sync() {
    try {
      if (!lstatSync(this.root).isDirectory()) throw new Error();
      const stats = statfsSync(this.root, { bigint: true });
      this.#free = Number(stats.bavail * stats.bsize);
    } catch {
      this.#free = null;
    }
    for (const { id, recorder } of this.#jobs) {
      if (!this.#settings[id]?.enabled) {
        if (recorder.state !== 'off') recorder.stop();
      } else if (recorder.stream.camera.enabled === false) recorder.stop('paused');
      else if (this.#free === null) recorder.stop('error');
      else if (this.#free < reserve) recorder.stop('lowSpace');
      else recorder.start();
    }
  }

  #cleanup() {
    if (this.#cleaning) return;
    const settings = this.#settings;
    const changed = () => settings !== this.#settings;
    this.#cleaning = expireClips(this.root, settings, this.#active, Date.now(), changed)
      .then(() => { this.#cleanupError = false; })
      .catch(() => { this.#cleanupError = true; })
      .finally(() => {
        this.#cleaning = null;
        if (changed() && !this.#unavailable) this.#cleanup();
      });
  }

  status() {
    return {
      revision: this.#revision, available: !this.#unavailable,
      freeBytes: this.#free, cleanupError: this.#cleanupError,
      cameras: this.#jobs.map(({ id, recorder }) => {
        const { enabled, hours } = this.#settings[id] ?? defaults;
        return { folder: id, state: recorder.state, enabled, hours };
      }),
    };
  }

  update(body) {
    if (this.#unavailable) return 503;
    if (!Array.isArray(body?.cameras) || body.cameras.length !== this.#jobs.length ||
        !body.cameras.every(valid)) return 400;
    if (body.revision !== this.#revision) return 409;
    const next = { ...this.#settings };
    this.#jobs.forEach(({ id }, i) => {
      const { enabled, hours } = body.cameras[i];
      next[id] = { enabled, hours };
    });
    try {
      ensureDirectory(this.root);
      const temp = this.file + '.' + randomUUID();
      writeFileSync(temp, JSON.stringify(next, null, 2), { flag: 'wx', mode: 0o600 });
      renameSync(temp, this.file);
    } catch {
      return 503;
    }
    this.#settings = next;
    this.#revision = randomUUID();
    this.#sync();
    this.#cleanup();
    return 200;
  }

  async close() {
    this.#unavailable = true;
    clearInterval(this.#timer);
    for (const { recorder } of this.#jobs) recorder.stop();
    const pending = [...this.#active.values()].map((child) =>
      new Promise((resolve) => child.once('close', resolve)));
    await Promise.all([...pending, this.#cleaning]);
  }
}
