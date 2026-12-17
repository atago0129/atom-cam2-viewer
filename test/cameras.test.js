import assert from 'node:assert/strict';
import { once } from 'node:events';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { WebSocket } from 'ws';
import { CameraConfig } from '../cameras.js';
import { createViewer, demoCameras, parseConfig } from '../viewer.js';

function directory(t) {
  const root = mkdtempSync(join(tmpdir(), 'atom-cameras-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

async function fixture(t, setup) {
  const root = directory(t);
  const file = setup ? join(root, 'cameras.json') : null;
  const app = createViewer(demoCameras, '127.0.0.1', root, file);
  t.after(() => app.close());
  app.server.listen(0, '127.0.0.1');
  await once(app.server, 'listening');
  const host = '127.0.0.1:' + app.server.address().port;
  const origin = 'http://' + host;
  const get = async (path = 'cameras') => (await fetch(origin + '/api/' + path)).json();
  const put = (body, path = 'cameras', from = origin) => fetch(origin + '/api/' + path, {
    method: 'PUT', headers: { origin: from, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const watch = (index) => new WebSocket('ws://' + host + '/stream/' + index, { origin });
  return { get, put, watch, file };
}

test('first setup and updates persist without returning credentials or overwriting stale edits', async (t) => {
  const { get, put, file } = await fixture(t, true);
  const initial = await get();
  assert.ok(initial.setup);
  const url = 'rtsp://user:secret@192.0.2.10/live';
  const rows = [{ name: '玄関', enabled: false, url }];
  const create = { revision: initial.revision, cameras: rows };
  assert.equal((await put(create, 'cameras', 'http://other.test')).status, 403);
  assert.ok(!existsSync(file));
  const saved = await (await put(create)).json();
  assert.equal(saved.demo, false);
  assert.deepEqual(saved.enabled, [false]);
  assert.doesNotMatch(JSON.stringify(saved), /rtsp|secret/);
  assert.deepEqual(parseConfig(readFileSync(file, 'utf8')), rows);
  assert.equal((await put(create)).status, 409);
  const original = readFileSync(file, 'utf8');
  const rename = { index: 0, name: '入口', enabled: false, url: '' };
  for (const invalid of [
    [], [rename, rename], [{ ...rename, index: 1 }], [{ ...rename, enabled: 'false' }],
    [{ ...rename, url: 'file:///tmp/secret' }], [{ ...rename, url: 'rtsp:///' }],
  ]) {
    assert.equal((await put({ revision: saved.revision, cameras: invalid })).status, 400);
    assert.equal(readFileSync(file, 'utf8'), original);
  }
  const other = { name: '庭', enabled: false, url: 'rtsp://192.0.2.11/live' };
  const updated = await (await put({ revision: saved.revision, cameras: [rename, other] })).json();
  assert.deepEqual(updated.names, ['入口', '庭']);
  assert.equal(JSON.parse(readFileSync(file, 'utf8'))[0].url, url);
  const replacement = 'rtsp://192.0.2.12/new';
  await put({ revision: updated.revision, cameras: [{ ...rename, url: replacement }] });
  assert.deepEqual(parseConfig(readFileSync(file, 'utf8')), [{ name: '入口', url: replacement, enabled: false }]);
  const current = await get();
  writeFileSync(file, original);
  assert.equal((await put({ revision: current.revision, cameras: [rename] })).status, 409);
  assert.equal(readFileSync(file, 'utf8'), original);
});

test('pause disconnects existing clients, blocks new ones, and keeps unrelated streams alive', async (t) => {
  const { get, put, watch } = await fixture(t, false);
  const a = watch(0);
  const b = watch(1);
  await Promise.all([once(a, 'message'), once(b, 'message')]);
  const recording = await get('recording');
  recording.cameras[0].enabled = true;
  assert.equal((await put(recording, 'recording')).status, 200);
  const { revision, names } = await get();
  const cameras = names.map((name, index) => ({ index, name, enabled: index !== 0 }));
  const closed = once(a, 'close');
  const paused = await (await put({ revision, cameras })).json();
  assert.equal((await closed)[0], 4001);
  const [err] = await once(watch(0), 'error');
  assert.match(err.message, /403/);
  const rec = (await get('recording')).cameras[0];
  assert.equal(rec.state, 'paused');
  assert.equal(rec.enabled, true);
  const [frame] = await once(b, 'message');
  assert.equal(frame.readUInt16BE(), 0xffd8);
  cameras[0].enabled = true;
  assert.equal((await put({ revision: paused.revision, cameras })).status, 200);
  const resumed = watch(0);
  await once(resumed, 'message');
  const [jpeg] = await once(resumed, 'message');
  assert.equal(jpeg.readUInt16BE(), 0xffd8);
  assert.equal((await get('recording')).cameras[0].enabled, true);
  b.close();
  resumed.close();
});

test('legacy files default to connected and a paused camera remains off across restarts', (t) => {
  const file = join(directory(t), 'cameras.json');
  const original = [{ name: 'test', url: 'rtsp://user:secret@192.0.2.11/live' }];
  writeFileSync(file, JSON.stringify(original));
  const load = () => new CameraConfig(parseConfig(readFileSync(file, 'utf8')), file);
  const config = load();
  assert.deepEqual(config.metadata.enabled, [true]);
  assert.equal(config.update({ revision: config.metadata.revision,
    cameras: [{ index: 0, name: 'test', enabled: false }] }), 200);
  assert.deepEqual(load().metadata.enabled, [false]);
});
