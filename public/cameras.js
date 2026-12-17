export function setupCameras(config, cards, switches) {
  const dialog = document.querySelector('#cameras');
  const list = dialog.querySelector('#camera-list');
  const add = dialog.querySelector('#add-camera');
  const warning = dialog.querySelector('#camera-warning');
  const save = dialog.querySelector('#save-cameras');
  const demoOnly = config.demo && !config.setup;
  let editing;

  function apply(next) {
    if (next.demo !== config.demo || JSON.stringify(next.names) !== JSON.stringify(config.names)) {
      location.reload();
      return;
    }
    const previous = config.enabled;
    Object.assign(config, next);
    next.enabled.forEach((enabled, i) => {
      if (enabled !== previous[i]) switches[i](enabled);
    });
  }

  async function saveChanges(revision, cameras) {
    const res = await fetch('/api/cameras', {
      method: 'PUT', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ revision, cameras }),
    });
    if (res.status === 409) throw new Error('別の画面で設定が変更されました。再読み込みしてから操作してください。');
    if (res.status === 400) throw new Error('カメラ名とRTSP URLを確認してください。');
    if (!res.ok) throw new Error('保存できません。サーバーの設定ファイルを確認してください。');
    apply(await res.json());
  }

  function existing() {
    return config.names.map((name, index) => ({ index, name, enabled: config.enabled[index] }));
  }

  cards.forEach((card, index) => {
    const badge = card.querySelector('.badge');
    const resume = card.querySelector('.resume');
    badge.disabled = config.setup;
    badge.onclick = resume.onclick = async () => {
      const cameras = existing();
      cameras[index].enabled = !cameras[index].enabled;
      badge.disabled = resume.disabled = true;
      try {
        await saveChanges(config.revision, cameras);
      } catch (error) {
        alert(error.message);
      } finally {
        badge.disabled = resume.disabled = false;
      }
    };
  });

  function rowFor({ index, name = '', enabled = true } = {}) {
    const row = document.querySelector('#edit-camera').content.firstElementChild.cloneNode(true);
    if (index != null) row.dataset.index = index;
    const input = row.querySelector('.camera-name');
    input.value = name;
    input.readOnly = demoOnly;
    row.querySelector('input[type=checkbox]').checked = enabled;
    const url = row.querySelector('.camera-url');
    url.required = index == null;
    url.placeholder = url.required ? 'rtsp://…' : '変更しない場合は空欄';
    row.querySelector('.url-label').hidden = demoOnly;
    const remove = row.querySelector('.remove');
    remove.hidden = demoOnly;
    remove.onclick = () => row.remove();
    list.append(row);
    return input;
  }

  document.querySelector('#manage').onclick = () => {
    editing = config.revision;
    warning.hidden = true;
    document.querySelector('#camera-hint').textContent = demoOnly
      ? 'デモ専用モードです。実機の登録には pnpm start で起動してください。'
      : config.setup ? 'カメラを登録するとデモから実機に切り替わります。'
      : '保存済みのURLは表示しません。変更するときだけ新しいURLを入力してください。';
    list.replaceChildren();
    if (config.setup) rowFor();
    else existing().forEach(rowFor);
    add.hidden = demoOnly;
    dialog.showModal();
  };
  add.onclick = () => rowFor().focus();
  document.querySelector('#cancel-cameras').onclick = () => dialog.close();
  dialog.onclose = () => list.replaceChildren();
  dialog.querySelector('form').onsubmit = async (event) => {
    event.preventDefault();
    warning.hidden = true;
    const cameras = Array.from(list.children, (row) => ({
      index: row.hasAttribute('data-index') ? Number(row.dataset.index) : null,
      name: row.querySelector('.camera-name').value.trim(),
      enabled: row.querySelector('input[type=checkbox]').checked,
      url: row.querySelector('.camera-url').value.trim(),
    }));
    save.disabled = true;
    try {
      if (!cameras.length) throw new Error('1台以上登録してください。全台停止するには「接続」を外します。');
      const invalid = cameras.findIndex(({ name, url, index }) =>
        !name || (!url && index == null) || (url && !/^rtsp:\/\/\S+$/i.test(url)));
      if (invalid >= 0) throw new Error(`${invalid + 1}台目の名前とRTSP URLを確認してください。`);
      const removed = config.setup ? 0 : config.names.length - cameras.filter((c) => c.index != null).length;
      if (removed && !confirm(`${removed}台の登録を削除しますか？ 録画済みファイルの自動削除は保存期間に従って続きます。`)) return;
      await saveChanges(editing, cameras);
      dialog.close();
    } catch (error) {
      warning.hidden = false;
      warning.textContent = error.message;
    } finally {
      save.disabled = false;
    }
  };

  // Even an entirely paused wall must detect a resume from another browser.
  return async (revision) => {
    if (revision === config.revision) return;
    const before = config.revision;
    const result = await fetch('/api/cameras');
    if (!result.ok) return;
    const next = await result.json();
    if (before === config.revision) apply(next);
  };
}
