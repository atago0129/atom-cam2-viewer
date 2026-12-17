import { setupLayout } from './layout.js';
import { setupRecording } from './recording.js';
import { setupCameras } from './cameras.js';

const wall = document.querySelector('#wall');
const layouts = document.querySelector('#layouts');
const count = document.querySelector('#count');
const all = document.querySelector('#all');
const cards = [];
const compact = matchMedia('(max-width: 850px), (max-aspect-ratio: 1/1)');
let arrange;

function tick() {
  const now = new Date();
  document.querySelector('#date').textContent = now.toLocaleDateString('ja-JP', {
    year: 'numeric', month: '2-digit', day: '2-digit', weekday: 'short',
  });
  document.querySelector('time').textContent = now.toTimeString().slice(0, 8);
}
tick();
setInterval(tick, 1000);

function layout(nextMode, nextMain) {
  const { mode, main } = arrange(compact.matches, nextMode, nextMain);
  wall.dataset.layout = mode;
  for (const button of layouts.querySelectorAll('button')) {
    button.setAttribute('aria-pressed', button.dataset.layout === mode);
  }
  cards.forEach((card, index) => {
    const featured = mode === 'focus' && index === main;
    card.classList.toggle('featured', featured);
    const screen = card.querySelector('.screen');
    const action = cards.length === 3 && !featured && !compact.matches ? 'メインに表示' : '全画面表示';
    screen.title = action;
    screen.setAttribute('aria-label', card.querySelector('h2').textContent + 'を' + action);
  });
}

function fullscreen(target, button, name) {
  const update = () => {
    const active = document.fullscreenElement === target || target.classList.contains('maximized');
    button.querySelector('use').setAttribute('href', active ? '#shrink' : '#expand');
    button.title = active ? '全画面を終了' : '全画面表示';
    button.setAttribute('aria-label', name + 'の' + button.title);
  };
  document.addEventListener('fullscreenchange', update);
  button.onclick = async () => {
    if (document.fullscreenElement === target) return document.exitFullscreen();
    if (target.requestFullscreen) {
      try {
        await target.requestFullscreen();
        return;
      } catch { /* Use the full viewport on unsupported devices. */ }
    }
    target.classList.toggle('maximized');
    update();
  };
  update();
}
fullscreen(document.querySelector('main'), all, '一覧');

function setupRotation(card, index, { names, demo }) {
  const name = names[index];
  const occurrence = names.slice(0, index).filter((other) => other === name).length;
  const key = `atomcam:rotation:${demo ? 'demo' : 'live'}:${occurrence}:${name}`;
  const button = card.querySelector('.rotate');
  let angle = 0;
  try {
    const saved = Number(localStorage.getItem(key));
    if ([90, 180, 270].includes(saved)) angle = saved;
  } catch { /* Storage may be disabled. */ }

  function update() {
    card.dataset.rotation = angle;
    button.querySelector('span').textContent = angle ? `${angle}°` : '';
    button.title = `右に90°回転（現在 ${angle}°）`;
    button.setAttribute('aria-label', name + 'の映像を' + button.title);
  }
  button.onclick = () => {
    angle = (angle + 90) % 360;
    update();
    try {
      localStorage.setItem(key, String(angle));
    } catch { /* Keep the orientation for this page even if saving fails. */ }
  };
  update();
}

function addCamera(name, index, config) {
  const { demo } = config;
  const card = document.querySelector('#camera').content.firstElementChild.cloneNode(true);
  const img = card.querySelector('img');
  const badge = card.querySelector('.badge');
  const expand = card.querySelector('.fullscreen');
  const number = String(index + 1).padStart(2, '0');
  card.querySelector('h2').textContent = name;
  card.querySelector('.number').textContent = number;
  if (demo) card.querySelector('.target').textContent = number;
  setupRotation(card, index, config);
  fullscreen(card, expand, name);
  card.querySelector('.screen').onclick = () => {
    if (compact.matches || cards.length !== 3 || card.classList.contains('featured') ||
        document.fullscreenElement === card || card.classList.contains('maximized')) {
      expand.click();
    } else {
      layout('focus', index);
    }
  };
  wall.append(card);
  cards.push(card);

  function status(state) {
    card.dataset.state = state;
    badge.textContent = { live: demo ? 'DEMO' : 'LIVE', connecting: '接続中', offline: '切断', paused: '停止中' }[state];
    badge.title = state === 'paused' ? '接続を再開' : '接続と録画を一時停止';
    badge.setAttribute('aria-label', name + 'の' + badge.title);
    card.querySelector('.message span').textContent = {
      offline: '映像を取得できません。自動再接続します',
      connecting: '接続しています…', paused: '接続を一時停止しています',
    }[state] ?? '';
    const total = config.enabled.filter(Boolean).length;
    const live = wall.querySelectorAll('[data-state=live]').length;
    count.textContent = total ? `${live} / ${total} 台 ${demo ? 'デモ再生中' : '接続中'}` : '全台停止中';
    count.classList.toggle('online', total > 0 && live === total);
  }

  let socket, timer, frame;
  function clearStream() {
    clearTimeout(timer);
    socket?.close();
    socket = null;
    img.removeAttribute('src');
    if (frame) URL.revokeObjectURL(frame);
    frame = null;
  }
  function connect() {
    clearStream();
    if (!config.enabled[index]) return status('paused');
    status('connecting');
    const ws = socket = new WebSocket(`ws://${location.host}/stream/${index}`);
    function disconnect() {
      if (socket !== ws) return;
      clearStream();
      status('offline');
      timer = setTimeout(connect, 3000);
    }
    // Also clear stale images when the viewer loses network connectivity silently.
    timer = setTimeout(disconnect, 18000);
    ws.onclose = disconnect;
    ws.onmessage = ({ data }) => {
      if (socket !== ws) return;
      if (typeof data === 'string') {
        const next = JSON.parse(data);
        if (next.demo !== demo || JSON.stringify(next.names) !== JSON.stringify(config.names)) location.reload();
        return;
      }
      clearTimeout(timer);
      timer = setTimeout(disconnect, 10000);
      const previous = frame;
      frame = URL.createObjectURL(data.slice(0, data.size, 'image/jpeg'));
      img.src = frame;
      if (previous) URL.revokeObjectURL(previous);
      if (card.dataset.state !== 'live') status('live');
    };
  }
  card.querySelector('.retry').onclick = connect;
  connect();
  return connect;
}

try {
  const response = await fetch('/api/cameras');
  const config = await response.json();
  const { names, demo } = config;
  document.querySelector('details').hidden = !demo;
  layouts.hidden = names.length !== 3;
  const switches = names.map((name, index) => addCamera(name, index, config));
  const syncCameras = setupCameras(config, cards, switches);
  setupRecording(cards, config, syncCameras);
  arrange = setupLayout(wall, cards, document.querySelector('#reset'), config);
  layout();
  compact.onchange = () => layout();
  for (const button of layouts.querySelectorAll('button')) {
    button.onclick = () => layout(button.dataset.layout);
  }
} catch {
  document.querySelector('#error').hidden = false;
}
