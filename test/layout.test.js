import assert from 'node:assert/strict';
import { test } from 'node:test';
import { layoutPreferences, measure } from '../public/layout.js';

test('main layout uses the full width including on a wide display', () => {
  const { widths, heights } = measure(2412, true, 2, 2, {});
  assert.deepEqual(widths, [1600, 800]);
  assert.deepEqual(heights, [450, 450]);
});

test('the column and row splits scale with the window and respect minimum heights', () => {
  const sizes = { shares: [0.75, 0.25], height: 0.5, split: 0.25 };
  const wide = measure(1600, true, 2, 2, sizes);
  assert.deepEqual(wide.widths, [1191, 397]);
  assert.deepEqual(wide.heights, [200, 600]);
  const narrow = measure(960, true, 2, 2, sizes);
  assert.deepEqual(narrow.widths, [711, 237]);
  assert.deepEqual(narrow.heights, [140, 340]);
});

test('grid keeps the split and stacked cameras can change height independently', () => {
  const grid = measure(1224, false, 3, 1, { shares: [0.25, 0.5, 0.25] });
  assert.deepEqual(grid.widths, [300, 600, 300]);
  assert.deepEqual(grid.heights, [337.5]);
  const stacked = measure(400, false, 1, 3, { heights: [null, 0.75] });
  assert.deepEqual(stacked.heights, [225, 300, 225]);
});

const cameras = { demo: false, names: ['玄関', '庭', '庭'] };

test('layout selection and all three sets of sizes round-trip per camera list', () => {
  const values = new Map();
  const storage = {
    getItem: (key) => values.get(key) ?? null,
    setItem: (key, value) => values.set(key, value),
  };
  const { state, save } = layoutPreferences(cameras, storage);
  assert.equal(state.mode, 'focus');
  state.mode = 'grid';
  state.main = 2;
  state.focus = { shares: [0.75, 0.25], height: 0.5, split: 0.4 };
  state.grid = { shares: [0.25, 0.5, 0.25], heights: [0.3] };
  state.compact.heights = [];
  state.compact.heights[2] = 0.75;
  save();

  const restored = layoutPreferences(cameras, storage);
  assert.deepEqual(restored.state, state);
  assert.deepEqual(measure(400, false, 1, 3, restored.state.compact).heights, [225, 225, 300]);
  assert.equal(layoutPreferences({ ...cameras, demo: true }, storage).state.main, 0);
  assert.equal(layoutPreferences({ names: ['庭', '玄関', '庭'] }, storage).state.main, 0);
  restored.state.grid = {};
  restored.save();
  assert.deepEqual(layoutPreferences(cameras, storage).state, { ...state, grid: {} });
});

test('invalid stored positions and dimensions cannot break the wall', () => {
  const storage = { getItem: () => JSON.stringify({
    main: 3, mode: 'unknown',
    focus: { shares: [0.9, 0.1], height: -1, split: 2 },
    grid: { shares: [0.5, 0.5], heights: ['100px'] },
    compact: { heights: [0, -1, 3, 1] },
  }) };
  const { state } = layoutPreferences(cameras, storage);
  assert.deepEqual(state, { mode: 'focus', main: 0, focus: {}, grid: {}, compact: {} });
  const four = layoutPreferences({ names: ['a', 'b', 'c', 'd'] }, storage);
  assert.equal(four.state.mode, 'grid');
  assert.deepEqual(four.state.grid.shares, [0.5, 0.5]);
});

test('malformed JSON or disabled storage leaves the layout usable', () => {
  const blocked = () => { throw new Error('unavailable'); };
  for (const getItem of [blocked, () => '{']) {
    const { state, save } = layoutPreferences(cameras, { getItem, setItem: blocked });
    assert.equal(state.mode, 'focus');
    state.main = 1;
    save();
    assert.equal(state.main, 1);
  }
});
