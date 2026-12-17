import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync,
  symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as wait } from 'node:timers/promises';
import ffmpeg from 'ffmpeg-static';
import { WebSocket } from 'ws';
import { expireClips, Recordings } from '../recording.js';
import { CameraStream } from '../stream.js';
import { createViewer, demoCameras } from '../viewer.js';

function temporary(t) {
  const root = mkdtempSync(join(tmpdir(), 'atom-recording-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

async function until(check) {
  for (let i = 0; i < 100; i++) {
    if (await check()) return;
    await wait(100);
  }
  assert.fail('Recording did not reach expected state');
}

test('expiry uses the clip end time, even while off, and skips unrelated and active files', async (t) => {
  const root = temporary(t);
  const id = 'cam-' + 'a'.repeat(24);
  const other = 'cam-' + 'b'.repeat(24);
  const dir = join(root, id);
  mkdirSync(dir);
  const now = Date.now();
  const settings = {
    [id]: { enabled: false, hours: 1 },
    [other]: { enabled: true, hours: 24 },
  };
  function file(folder, n, age) {
    const path = join(folder, `atom-2026-01-01T00-00-00.000Z-${String(n).padStart(32, '0')}.mp4`);
    writeFileSync(path, 'fixture');
    const time = new Date(now - age * 60_000);
    utimesSync(path, time, time);
    return path;
  }
  mkdirSync(join(root, other));
  const expired = file(dir, 1, 61);
  const fresh = file(dir, 2, 59);
  const active = file(dir, 3, 90);
  const untracked = file(root, 4, 3000);
  const retained = file(join(root, other), 5, 61);
  const unrelated = join(dir, 'family.mp4');
  writeFileSync(unrelated, 'other');
  utimesSync(unrelated, 1, 1);
  await expireClips(root, settings, new Set([active]), now);
  assert.ok(!existsSync(expired));
  for (const path of [fresh, active, untracked, retained, unrelated]) assert.ok(existsSync(path));
  await expireClips(root, settings, new Set(), now + 120000);
  assert.ok(!existsSync(active) && !existsSync(fresh));
});

test('cleanup never follows a camera directory symlink', { skip: process.platform === 'win32' }, async (t) => {
  const root = temporary(t);
  const id = 'cam-' + 'c'.repeat(24);
  const target = join(root, 'atom-2026-01-01T00-00-00.000Z-' + '2'.repeat(32) + '.mp4');
  writeFileSync(target, 'other');
  utimesSync(target, 1, 1);
  symlinkSync(root, join(root, id));
  await expireClips(root, { [id]: { enabled: true, hours: 1 } }, new Set());
  assert.ok(existsSync(target));
});

test('recording API validates origin, retention, revision and never serves recordings', async (t) => {
  const root = temporary(t);
  const app = createViewer(demoCameras, '127.0.0.1', root);
  t.after(() => app.close());
  app.server.listen(0, '127.0.0.1');
  await once(app.server, 'listening');
  const origin = 'http://127.0.0.1:' + app.server.address().port;
  const url = origin + '/api/recording';
  const initial = await (await fetch(url)).json();
  assert.ok(initial.cameras.every((c) => !c.enabled && c.hours === 168));
  const update = (body, from = origin) => fetch(url, {
    method: 'PUT', headers: { origin: from, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  assert.equal((await update(initial, 'http://other.test')).status, 403);
  for (const hours of [0, -1, 0.5, '24', 8761]) {
    initial.cameras[1].hours = hours;
    assert.equal((await update(initial)).status, 400);
  }
  assert.ok(!existsSync(join(root, 'demo')));
  initial.cameras[1].hours = 48;
  assert.equal((await update(initial)).status, 200);
  assert.equal((await update(initial)).status, 409);
  assert.equal((await fetch(origin + '/recordings/demo/settings.json')).status, 404);
});

test('three independent MP4s continue without viewers, persist after restart and stop individually', async (t) => {
  const root = temporary(t);
  const streams = demoCameras.map((cam) => new CameraStream(cam));
  const manager = new Recordings(streams, root);
  manager.start();
  t.after(() => manager.close());
  const initial = manager.status();
  initial.cameras.forEach((cam, i) => { cam.enabled = true; cam.hours = i + 1; });
  assert.equal(manager.update(initial), 200);
  await until(() => manager.status().cameras.every((cam) => cam.state === 'recording'));
  await wait(600);
  const changed = manager.status();
  changed.cameras[1].enabled = false;
  assert.equal(manager.update(changed), 200);
  assert.deepEqual(manager.status().cameras.map((c) => c.state), ['recording', 'off', 'recording']);
  await manager.close();
  for (const cam of changed.cameras) {
    const dir = join(root, cam.folder);
    const files = readdirSync(dir);
    assert.equal(files.length, 1);
    const output = execFileSync(ffmpeg, ['-v', 'error', '-xerror', '-i', join(dir, files[0]),
      '-f', 'framemd5', 'pipe:1'], { encoding: 'utf8' });
    assert.ok(output.split('\n').filter((line) => line.startsWith('0,')).length > 1);
  }
  const restarted = new Recordings([...streams].reverse(), root);
  t.after(() => restarted.close());
  restarted.start();
  await until(() => restarted.status().cameras[0].state === 'recording');
  const restored = restarted.status().cameras;
  assert.deepEqual(restored.map((c) => c.hours), [3, 2, 1]);
  assert.deepEqual(restored.map((c) => c.enabled), [true, false, true]);
});

test('an active viewer can leave without stopping the shared recorder', async (t) => {
  const root = temporary(t);
  const app = createViewer(demoCameras, '127.0.0.1', root);
  t.after(() => app.close());
  app.server.listen(0, '127.0.0.1');
  await once(app.server, 'listening');
  const host = '127.0.0.1:' + app.server.address().port;
  const origin = 'http://' + host;
  const client = new WebSocket('ws://' + host + '/stream/0', { origin });
  await once(client, 'message');
  const url = origin + '/api/recording';
  const body = await (await fetch(url)).json();
  body.cameras[0].enabled = true;
  const result = await fetch(url, { method: 'PUT', headers: { origin, 'Content-Type': 'application/json' },
    body: JSON.stringify(body) });
  assert.equal(result.status, 200);
  client.close();
  await once(client, 'close');
  await until(async () => (await (await fetch(url)).json()).cameras[0].state === 'recording');
  const settings = readFileSync(join(root, 'demo', 'settings.json'), 'utf8');
  assert.ok(!settings.includes('rtsp://'));
});

test('a five-minute boundary keeps all frames and a shorter period prunes existing clips', async (t) => {
  const root = temporary(t);
  const stream = {
    camera: demoCameras[0],
    record(recorder) { this.writer = recorder; },
  };
  const archive = new Recordings([stream], root);
  t.after(() => archive.close());
  archive.start();
  const body = archive.status();
  body.cameras[0].enabled = true;
  assert.equal(archive.update(body), 200);
  const jpeg = execFileSync(ffmpeg, ['-v', 'error', '-f', 'lavfi', '-i', 'color=teal:s=160x90',
    '-frames:v', '1', '-c:v', 'mjpeg', '-f', 'image2pipe', 'pipe:1']);
  for (let i = 0; i < 2403; i++) stream.writer.write(jpeg);
  body.revision = archive.status().revision;
  body.cameras[0].enabled = false;
  assert.equal(archive.update(body), 200);
  await archive.close();
  const dir = join(root, body.cameras[0].folder);
  const files = readdirSync(dir).map((name) => join(dir, name));
  assert.equal(files.length, 2);
  const counts = files.map((file) => {
    const decoded = execFileSync(ffmpeg, ['-v', 'error', '-xerror', '-i', file,
      '-f', 'framemd5', 'pipe:1'], { encoding: 'utf8' });
    return decoded.split('\n').filter((line) => line.startsWith('0,')).length;
  });
  assert.deepEqual(counts.sort((a, b) => a - b), [3, 2400]);

  const old = new Date(Date.now() - 2 * 3600000);
  utimesSync(files[0], old, old);
  const next = new Recordings([stream], root);
  next.start();
  t.after(() => next.close());
  const change = next.status();
  change.cameras[0].hours = 1;
  assert.equal(next.update(change), 200);
  await until(() => !existsSync(files[0]));
  assert.ok(existsSync(files[1]));
});
