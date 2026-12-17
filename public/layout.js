const gap = 12;
const minRow = 140;
const minShare = 0.22;
const clamp = (value, low, high) => Math.min(high, Math.max(low, value));

function gridColumns(count) {
  return count === 4 ? 2 : Math.min(count, 3);
}

function restoreSizes(saved, cols, rows, focus = false) {
  const sizes = {};
  const ratio = (value) => Number.isFinite(value) && value > 0 && value <= 2;
  const shares = saved?.shares;
  if (cols > 1 && Array.isArray(shares) && shares.length === cols &&
      shares.every((share) => Number.isFinite(share) && share >= minShare - 1e-8) &&
      Math.abs(shares.reduce((sum, share) => sum + share, 0) - 1) < 1e-8) {
    sizes.shares = shares;
  }
  if (focus) {
    if (ratio(saved?.height)) sizes.height = saved.height;
    if (ratio(saved?.split) && saved.split < 1) sizes.split = saved.split;
  } else if (Array.isArray(saved?.heights)) {
    // Unadjusted rows are null after a sparse array passes through JSON.
    saved.heights.slice(0, rows).forEach((height, i) => {
      if (ratio(height)) (sizes.heights ??= [])[i] = height;
    });
  }
  return sizes;
}

export function layoutPreferences({ demo, names }, storage) {
  const key = `atomcam:layout:v1:${demo ? 'demo' : 'live'}:${JSON.stringify(names)}`;
  let saved;
  try {
    storage ??= localStorage;
    saved = JSON.parse(storage.getItem(key));
  } catch { /* Use defaults when storage is blocked or the data is damaged. */ }
  const count = names.length;
  const cols = gridColumns(count);
  const state = {
    mode: count === 3 && saved?.mode !== 'grid' ? 'focus' : 'grid',
    main: Number.isInteger(saved?.main) && saved.main >= 0 && saved.main < count ? saved.main : 0,
    focus: restoreSizes(saved?.focus, 2, 2, true),
    grid: restoreSizes(saved?.grid, cols, Math.ceil(count / cols)),
    compact: restoreSizes(saved?.compact, 1, count),
  };
  function save() {
    try {
      storage?.setItem(key, JSON.stringify(state));
    } catch { /* The layout still works for this page when writes are blocked. */ }
  }
  return { state, save };
}

// Sizes are relative to the wall width, so resizing the window keeps the split.
export function measure(width, focus, cols, rows, sizes) {
  const available = width - gap * (cols - 1);
  const shares = sizes.shares ?? (focus ? [2 / 3, 1 / 3] : Array(cols).fill(1 / cols));
  const widths = shares.map((share) => share * available);
  const natural = Math.max(...widths) * 9 / 16;
  let heights;
  if (focus) {
    const total = Math.max(2 * minRow, sizes.height
      ? sizes.height * width : Math.max(natural - gap, widths[1] * 9 / 8));
    const top = clamp(total * (sizes.split ?? 0.5), minRow, total - minRow);
    heights = [top, total - top];
  } else {
    heights = Array.from({ length: rows }, (_, i) =>
      Math.max(minRow, sizes.heights?.[i] ? sizes.heights[i] * width : natural));
  }
  return { width, available, widths, heights };
}

function divider(vertical, label, adjust, save) {
  const handle = document.createElement('div');
  handle.className = 'divider';
  handle.tabIndex = 0;
  handle.setAttribute('role', 'separator');
  handle.setAttribute('aria-orientation', vertical ? 'vertical' : 'horizontal');
  handle.setAttribute('aria-label', label);
  handle.title = label + '（ドラッグまたは矢印キー）';
  const axis = vertical ? 'clientX' : 'clientY';
  handle.onpointerdown = (event) => {
    if (event.button !== 0 || !event.isPrimary) return;
    event.preventDefault();
    handle.focus({ preventScroll: true });
    const start = event[axis];
    const move = adjust();
    handle.setPointerCapture(event.pointerId);
    handle.onpointermove = (next) => {
      if (next.pointerId === event.pointerId) move(next[axis] - start);
    };
    handle.classList.add('dragging');
  };
  handle.onlostpointercapture = () => {
    handle.onpointermove = null;
    handle.classList.remove('dragging');
    save();
  };
  handle.onkeydown = (event) => {
    const step = vertical ? { ArrowLeft: -16, ArrowRight: 16 } : { ArrowUp: -16, ArrowDown: 16 };
    if (!step[event.key]) return;
    event.preventDefault();
    adjust()(step[event.key]);
    save();
  };
  return handle;
}

export function setupLayout(wall, cards, reset, config) {
  const { state, save } = layoutPreferences(config);
  let render;
  const observer = new ResizeObserver(() => render?.());
  observer.observe(wall);

  return (compact, mode = state.mode, main = state.main) => {
    if (state.mode !== mode || state.main !== main) {
      state.mode = mode;
      state.main = main;
      save();
    }
    const focus = mode === 'focus' && !compact;
    const cols = compact ? 1 : focus ? 2 : gridColumns(cards.length);
    const rows = Math.ceil(cards.length / cols);
    const sizes = compact ? state.compact : state[mode];
    const handles = [];
    let current;
    wall.querySelectorAll('.divider').forEach((node) => node.remove());

    // Alternating grid tracks hold the video frames and their draggable edges.
    let slot = 0;
    cards.forEach((card, i) => {
      if (focus && i === main) {
        card.style.gridArea = '1 / 1 / 4 / 2';
        return;
      }
      const row = focus ? slot : Math.floor(slot / cols);
      const col = focus ? 1 : slot % cols;
      card.style.gridArea = `${2 * row + 1} / ${2 * col + 1}`;
      slot++;
    });

    for (let i = 0; i < cols - 1; i++) {
      const handle = divider(true, `${i + 1}列目の幅を調整`, () => {
        const { widths, available } = current;
        const min = available * minShare;
        return (delta) => {
          const dx = clamp(delta, min - widths[i], widths[i + 1] - min);
          sizes.shares = widths.map((w) => w / available);
          sizes.shares[i] += dx / available;
          sizes.shares[i + 1] -= dx / available;
          render();
        };
      }, save);
      handle.style.gridColumn = 2 * i + 2;
      handle.style.gridRow = '1 / -2';
      handles.push(handle);
    }

    for (let i = 0; i < rows; i++) {
      const bottom = focus && i === rows - 1;
      const handle = divider(false, bottom ? '全体の高さを調整' : `${i + 1}段目の高さを調整`, () => {
        const { width, heights } = current;
        return (delta) => {
          if (focus) {
            const total = heights[0] + heights[1];
            if (bottom) sizes.height = clamp(total + delta, 2 * minRow, 2 * width) / width;
            else sizes.split = clamp(heights[0] + delta, minRow, total - minRow) / total;
          } else {
            sizes.heights ??= [];
            sizes.heights[i] = clamp(heights[i] + delta, minRow, 2 * width) / width;
          }
          render();
        };
      }, save);
      handle.style.gridColumn = focus && !bottom ? '3' : '1 / -1';
      handle.style.gridRow = 2 * i + 2;
      handles.push(handle);
    }
    wall.append(...handles);
    render = () => {
      const width = wall.clientWidth;
      if (!width) return;
      current = measure(width, focus, cols, rows, sizes);
      const { widths, heights } = current;
      const tracks = (values) => values.map((v) => v + 'px').join(` ${gap}px `);
      wall.style.gridTemplateColumns = tracks(widths);
      wall.style.gridTemplateRows = tracks(heights) + ` ${gap}px`;
      handles.forEach((handle, i) => {
        const bottom = focus && i === handles.length - 1;
        const value = bottom ? heights[0] + heights[1] + gap :
          i < cols - 1 ? widths[i] : heights[i - cols + 1];
        handle.setAttribute('aria-valuemax', Math.ceil(i < cols - 1 ? width : 2 * width + gap));
        handle.setAttribute('aria-valuenow', Math.round(value));
        handle.setAttribute('aria-valuetext', Math.round(value) + ' px');
      });
      reset.disabled = !Object.keys(sizes).length;
    };
    reset.onclick = () => {
      for (const prop of Object.keys(sizes)) delete sizes[prop];
      save();
      render();
    };
    render();
    return { mode, main };
  };
}
