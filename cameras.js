import { randomUUID } from 'node:crypto';
import { readFileSync, renameSync, writeFileSync } from 'node:fs';

export const demoCameras = ['玄関', '駐車場', '庭'].map((name, demo) => ({ name, demo }));

export function parseConfig(text) {
  let rows;
  try {
    rows = JSON.parse(text);
  } catch {
    throw new Error('cameras.json の JSON 形式を確認してください。');
  }
  if (!Array.isArray(rows) || !rows.length) {
    throw new Error('cameras.json にカメラを1台以上設定してください。');
  }
  return rows.map((row, i) => {
    const url = row?.url;
    if (typeof row?.name !== 'string' || !row.name.trim() ||
        (row.enabled !== undefined && typeof row.enabled !== 'boolean') ||
        typeof url !== 'string' || !/^rtsp:\/\//i.test(url) || /[\s\x00-\x1f]/.test(url) ||
        !URL.canParse(url) || !new URL(url).hostname) {
      throw new Error(`cameras.json の ${i + 1} 台目の名前、RTSP URL、有効状態を確認してください。`);
    }
    return { name: row.name.trim(), url, ...(row.enabled === false && { enabled: false }) };
  });
}

function loadText(file) {
  try {
    return readFileSync(file, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

export class CameraConfig {
  #revision = randomUUID();
  #file;
  #source;

  constructor(cameras, file) {
    this.#file = file;
    this.#source = file ? loadText(file) : null;
    this.cameras = cameras;
    this.demo = cameras === demoCameras;
  }

  get metadata() {
    return {
      demo: this.demo, setup: this.demo && !!this.#file,
      names: this.cameras.map((c) => c.name),
      enabled: this.cameras.map((c) => c.enabled !== false),
      revision: this.#revision,
    };
  }

  update(body) {
    if (body?.revision !== this.#revision) return 409;
    const rows = body.cameras;
    if (!Array.isArray(rows) || !rows.length) return 400;
    const setup = this.demo && !!this.#file;
    const demoOnly = this.demo && !this.#file;
    const used = new Set();
    let next;
    try {
      // A blank URL on an existing row keeps the secret on the server.
      next = rows.map((row, position) => {
        const { index, name, enabled, url } = row;
        if (typeof enabled !== 'boolean' || typeof name !== 'string' || !name.trim() ||
            (url !== undefined && typeof url !== 'string')) throw new Error();
        let previous;
        if (index != null) {
          if (setup || !Number.isInteger(index) || !this.cameras[index] || used.has(index)) throw new Error();
          used.add(index);
          previous = this.cameras[index];
        }
        if (demoOnly) {
          if (index !== position || url || rows.length !== this.cameras.length) throw new Error();
          return { ...previous, enabled };
        }
        return { name, enabled, url: url?.trim() || previous?.url };
      });
      if (!demoOnly) next = parseConfig(JSON.stringify(next));
    } catch {
      return 400;
    }
    if (this.#file) {
      try {
        if (loadText(this.#file) !== this.#source) return 409;
        const text = JSON.stringify(next, null, 2) + '\n';
        const temp = this.#file + '.' + randomUUID() + '.tmp';
        writeFileSync(temp, text, { flag: 'wx', mode: 0o600 });
        renameSync(temp, this.#file);
        this.#source = text;
      } catch {
        return 503;
      }
    }
    this.cameras = next;
    this.demo = demoOnly;
    this.#revision = randomUUID();
    return 200;
  }
}
