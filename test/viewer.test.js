import assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { WebSocket } from 'ws';
import { CameraStream, frameReader } from '../stream.js';
import { createViewer, demoCameras, parseConfig } from '../viewer.js';

const url = 'rtsp://user:secret@192.0.2.1:554/example';
const config = [{ name: 'カメラ', url }];

test('configuration errors omit the URL and credentials', () => {
  assert.deepEqual(parseConfig(JSON.stringify(config)), config);
  for (const input of [
    '[]', '{}', '[null]', JSON.stringify(config).slice(0, -1),
    JSON.stringify([{ name: ' ', url }]),
    JSON.stringify([{ name: 'test', url: 'http://user:secret@example.org' }]),
    JSON.stringify([{ name: 'test', url: 'rtsp:///secret' }]),
  ]) {
    assert.throws(() => parseConfig(input), (err) =>
      err.message.includes('cameras.json') && !err.message.includes('secret'));
  }
});

function part(data) {
  return Buffer.from(`--ffmpeg\r\nContent-type: image/jpeg\r\nContent-length: ${data.length}\r\n\r\n${data}\r\n`);
}

test('multipart reader handles split headers, partial images and multiple images per chunk', () => {
  const input = Buffer.concat([part('frame1'), part('frame2')]);
  for (let split = 0; split < input.length; split++) {
    const frames = [];
    const read = frameReader((frame) => frames.push(frame.toString()));
    read(input.subarray(0, split));
    read(input.subarray(split));
    assert.deepEqual(frames, ['frame1', 'frame2']);
  }
  assert.throws(() => frameReader(() => {})(Buffer.from('Content-length: 99999999\r\n\r\n')));
});

test('one encoder per camera, slow clients skip frames and last disconnect stops it', () => {
  let starts = 0;
  let stops = 0;
  const stdout = new EventEmitter();
  const stream = new CameraStream(config[0], () => {
    starts++;
    return Object.assign(new EventEmitter(), { stdout, kill() { stops++; } });
  });
  const viewer = () => Object.assign(new EventEmitter(), {
    readyState: WebSocket.OPEN, bufferedAmount: 0, frames: [],
    send(frame) { this.frames.push(frame.toString()); },
  });
  const a = viewer();
  const b = viewer();
  stream.subscribe(a);
  stream.subscribe(b);
  assert.equal(starts, 1);
  stdout.emit('data', part('1'));
  a.bufferedAmount = 32;
  stdout.emit('data', part('2'));
  a.emit('close');
  assert.equal(stops, 0);
  stdout.emit('data', part('3'));
  b.emit('close');
  assert.equal(stops, 1);
  assert.deepEqual(a.frames, ['1']);
  assert.deepEqual(b.frames, ['1', '2', '3']);
});

async function listen(t, cameras) {
  const dir = mkdtempSync(join(tmpdir(), 'atom-viewer-'));
  const app = createViewer(cameras, '127.0.0.1', dir);
  t.after(async () => {
    await app.close();
    rmSync(dir, { recursive: true, force: true });
  });
  app.server.listen(0, '127.0.0.1');
  await once(app.server, 'listening');
  return '127.0.0.1:' + app.server.address().port;
}

test('only public metadata is published and foreign origins are rejected', async (t) => {
  const host = await listen(t, config);
  const api = await fetch(`http://${host}/api/cameras`);
  const data = await api.json();
  assert.deepEqual(data.names, ['カメラ']);
  assert.deepEqual(data.enabled, [true]);
  assert.doesNotMatch(JSON.stringify(data), /rtsp|secret/);
  for (const path of ['/cameras.json', '/server.js', '/.env']) {
    assert.equal((await fetch(`http://${host}${path}`)).status, 404);
  }
  const client = new WebSocket(`ws://${host}/stream/0`, { origin: 'http://example.org' });
  const [err] = await once(client, 'error');
  assert.match(err.message, /403/);
});

test('three simultaneous demo streams send changing JPEG frames', { timeout: 10000 }, async (t) => {
  const host = await listen(t, demoCameras);
  const images = await Promise.all(demoCameras.map(async (_, i) => {
    const client = new WebSocket(`ws://${host}/stream/${i}`, { origin: `http://${host}` });
    const [metadata] = await once(client, 'message');
    assert.equal(JSON.parse(metadata).demo, true);
    const [a] = await once(client, 'message');
    const [b] = await once(client, 'message');
    client.close();
    assert.equal(a.readUInt16BE(), 0xffd8);
    assert.equal(a.readUInt16BE(a.length - 2), 0xffd9);
    assert.ok(!a.equals(b));
    return a;
  }));
  assert.equal(new Set(images.map((a) => a.toString('base64'))).size, 3);
});
