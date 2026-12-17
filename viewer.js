import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { WebSocketServer } from 'ws';
import { CameraStream } from './stream.js';
import { Recordings } from './recording.js';
import { CameraConfig } from './cameras.js';
export { demoCameras, parseConfig } from './cameras.js';

async function configApi(req, res, getData, update) {
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  if (req.method === 'PUT') {
    if (req.headers.origin !== `http://${req.headers.host}` ||
        req.headers['content-type'] !== 'application/json') {
      return res.writeHead(403).end();
    }
    let data = '';
    try {
      req.setEncoding('utf8');
      for await (const chunk of req) {
        data += chunk;
        if (data.length > 32768) return res.writeHead(413).end();
      }
      const code = update(JSON.parse(data));
      if (code !== 200) return res.writeHead(code).end();
    } catch {
      return res.writeHead(400).end();
    }
  } else if (req.method !== 'GET') {
    return res.writeHead(405).end();
  }
  res.end(JSON.stringify(getData()));
}

export function createViewer(cameras, host = '127.0.0.1', directory = 'recordings', file = null) {
  const config = new CameraConfig(cameras, file);
  let streams = cameras.map((camera) => new CameraStream(camera));
  const archive = () => new Recordings(streams, join(directory, config.demo ? 'demo' : 'live'));
  let recordings = archive();
  let closed = false;

  function updateCameras(body) {
    if (closed) return 503;
    const wasDemo = config.demo;
    const code = config.update(body);
    if (code !== 200) return code;
    const old = streams;
    streams = config.cameras.map((camera, i) => {
      const existing = old[body.cameras[i].index];
      if (existing && existing.camera.url === camera.url &&
          (existing.camera.enabled !== false) === (camera.enabled !== false)) {
        existing.camera = camera;
        return existing;
      }
      return new CameraStream(camera);
    });
    if (wasDemo !== config.demo) {
      recordings.close();
      recordings = archive();
      recordings.start();
    } else {
      recordings.reconfigure(streams);
    }
    for (const stream of old) {
      if (!streams.includes(stream)) stream.disconnect();
    }
    return 200;
  }

  const assets = new Map([
    ['/', ['text/html', readFileSync(new URL('./public/index.html', import.meta.url))]],
    ['/app.js', ['text/javascript', readFileSync(new URL('./public/app.js', import.meta.url))]],
    ['/layout.js', ['text/javascript', readFileSync(new URL('./public/layout.js', import.meta.url))]],
    ['/recording.js', ['text/javascript', readFileSync(new URL('./public/recording.js', import.meta.url))]],
    ['/style.css', ['text/css', readFileSync(new URL('./public/style.css', import.meta.url))]],
    ['/cameras.js', ['text/javascript', readFileSync(new URL('./public/cameras.js', import.meta.url))]],
  ]);
  const validHost = (req) => {
    const name = req.headers.host?.split(':')[0];
    return name === host || (host === '127.0.0.1' && name === 'localhost');
  };

  const server = createServer((req, res) => {
    if (!validHost(req)) return res.writeHead(403).end();
    if (req.url === '/api/cameras') return configApi(req, res, () => config.metadata, updateCameras);
    if (req.url === '/api/recording') {
      return configApi(req, res, () => ({
        ...recordings.status(), cameraRevision: config.metadata.revision,
        directory: directory === 'recordings' ? 'recordings' : '指定フォルダ',
      }), (body) => recordings.update(body));
    }
    const asset = assets.get(req.url);
    if (!asset || req.method !== 'GET') {
      res.writeHead(404).end();
      return;
    }
    res.writeHead(200, {
      'Content-Type': `${asset[0]}; charset=utf-8`,
      'Content-Security-Policy': "default-src 'self'; img-src 'self' blob: data:; frame-ancestors 'none'; base-uri 'none'",
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
    });
    res.end(asset[1]);
  });

  server.once('listening', () => recordings.start());
  const sockets = new WebSocketServer({ noServer: true, maxPayload: 1024 });
  server.on('upgrade', (req, socket, head) => {
    const match = /^\/stream\/(\d+)$/.exec(req.url);
    const stream = match && streams[match[1]];
    if (stream?.camera.enabled === false) return socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
    if (!stream || !validHost(req) || req.headers.origin !== `http://${req.headers.host}`) {
      socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
      return;
    }
    sockets.handleUpgrade(req, socket, head, (viewer) => {
      // Detect a configuration change when a browser reconnects after restart.
      viewer.send(JSON.stringify(config.metadata));
      stream.subscribe(viewer);
    });
  });
  return {
    server,
    close() {
      closed = true;
      const finished = recordings.close();
      for (const stream of streams.values()) stream.stop();
      for (const client of sockets.clients) client.terminate();
      sockets.close();
      server.close();
      return finished;
    },
  };
}
