const states = {
  off: '録画オフ', paused: 'カメラ停止中', waiting: '映像待ち', recording: '録画中', retrying: '再接続待ち',
  lowSpace: '容量不足で一時停止', error: '録画エラー', unknown: '録画状態を確認できません',
};

export function setupRecording(cards, config, syncCameras) {
  const { names, demo } = config;
  const open = document.querySelector('#record');
  const dialog = document.querySelector('#recording');
  const form = dialog.querySelector('form');
  const save = dialog.querySelector('#save-record');
  const warning = dialog.querySelector('#record-warning');
  const rows = names.map((name) => {
    const row = document.querySelector('#camera-setting').content.firstElementChild.cloneNode(true);
    row.querySelector('strong').textContent = name;
    const enabled = row.querySelector('input[type=checkbox]');
    const period = row.querySelector('input[type=number]');
    const unit = row.querySelector('select');
    period.setAttribute('aria-label', name + 'の保存期間');
    unit.setAttribute('aria-label', name + 'の保存単位');
    unit.onchange = () => { period.max = 8760 / Number(unit.value); };
    dialog.querySelector('#settings').append(row);
    return { enabled, period, unit, status: row.querySelector('small') };
  });

  let current, editing, request = 0;
  function warn(message) {
    warning.textContent = message;
    warning.hidden = !message;
  }
  function show(status) {
    current = status;
    const active = status?.cameras.filter((cam) => cam.state === 'recording').length ?? 0;
    const count = open.querySelector('b');
    count.hidden = !active;
    count.textContent = active;
    open.classList.toggle('active', !!active);
    open.classList.toggle('problem', !status?.available || status.cleanupError ||
      status.cameras.some((cam) => ['error', 'lowSpace', 'retrying'].includes(cam.state)));
    cards.forEach((card, i) => {
      const cam = status?.cameras[i];
      const badge = card.querySelector('.record-state');
      const state = cam?.state ?? 'unknown';
      badge.hidden = !cam?.enabled || state === 'paused';
      badge.classList.toggle('active', state === 'recording');
      badge.textContent = states[state];
      rows[i].status.textContent = cam ? '現在 ' + states[state] + ' ・ ' + cam.folder : states.unknown;
    });
    const free = status?.freeBytes;
    const space = free == null ? '' : ` ・ 空き ${(free / 1024 ** 3).toFixed(1)} GiB`;
    dialog.querySelector('#storage').textContent =
      `保存先　${status?.directory ?? '録画フォルダ'}/${demo ? 'demo' : 'live'}/${space}`;
    if (dialog.open && editing && status?.revision !== editing.revision) {
      save.disabled = true;
      warn('設定を再確認するため、いったん閉じて開き直してください。');
    }
  }

  async function refresh() {
    const id = ++request;
    try {
      const res = await fetch('/api/recording');
      if (!res.ok) throw new Error();
      const data = await res.json();
      if (id === request) await syncCameras(data.cameraRevision);
      if (id === request) show(data);
    } catch {
      if (id === request) show(null);
    }
  }
  open.onclick = async () => {
    editing = null;
    save.disabled = true;
    warn('設定を読み込んでいます…');
    dialog.showModal();
    await refresh();
    if (!current?.available) return warn('録画設定を読み込めません。サーバーと保存先を確認してください。');
    editing = current;
    rows.forEach(({ enabled, period, unit }, i) => {
      const cam = editing.cameras[i];
      enabled.checked = cam.enabled;
      unit.value = cam.hours % 24 ? '1' : '24';
      unit.onchange();
      period.value = cam.hours / Number(unit.value);
    });
    warn(editing.cleanupError ? '期限切れファイルを削除できません。保存先を確認してください。' : '');
    save.disabled = false;
  };
  dialog.querySelector('#cancel-record').onclick = () => dialog.close();
  dialog.querySelector('#enable-all').onclick = () => rows.forEach((row) => row.enabled.checked = true);
  dialog.querySelector('#disable-all').onclick = () => rows.forEach((row) => row.enabled.checked = false);

  form.onsubmit = async (event) => {
    event.preventDefault();
    if (save.disabled) return;
    const cameras = rows.map(({ enabled, period, unit }) => ({
      enabled: enabled.checked, hours: period.valueAsNumber * Number(unit.value),
    }));
    if (cameras.some((cam, i) => cam.hours < editing.cameras[i].hours) &&
        !confirm('保存期間を短くすると、期限を過ぎた録画は自動削除されます。適用しますか？')) return;
    save.disabled = true;
    request++;
    try {
      const res = await fetch('/api/recording', {
        method: 'PUT', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ revision: editing.revision, cameras }),
      });
      if (res.status === 409) return warn('他の画面で設定が変更されました。閉じて開き直してください。');
      if (!res.ok) throw new Error();
      const result = await res.json();
      dialog.close();
      show(result);
    } catch {
      warn('設定を保存できません。サーバーと保存先を確認してください。');
      save.disabled = false;
    }
  };
  refresh();
  setInterval(refresh, 3000);
}
