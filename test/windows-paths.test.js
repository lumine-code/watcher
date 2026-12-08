'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {test} = require('node:test');
const {createEngine} = require('..');

const windowsOnly = {skip: process.platform !== 'win32', timeout: 10000};

function fixture(t, parent = os.tmpdir()) {
  const engine = createEngine();
  let base;
  t.after(async () => {
    try {
      await engine.close();
    } finally {
      if (base)
        fs.rmSync(path.toNamespacedPath(base), {recursive: true, force: true});
    }
  });
  base = fs.mkdtempSync(path.join(parent, 'lumine-watch-long-'));
  const directory = path.join(base, ...Array(4).fill('zażółć-😀'.repeat(10)));
  assert.ok(directory.length > 260);
  fs.mkdirSync(path.toNamespacedPath(directory), {recursive: true});
  return {engine, directory};
}

async function checkCreationPaths(engine, directory) {
  const roots = [directory, path.toNamespacedPath(directory)];
  assert.notEqual(roots[0], roots[1]);
  const watches = roots.map((root) => {
    const {promise, resolve} = Promise.withResolvers();
    const handle = engine.watchDirectory(root, {}, (message) => {
      const event = message.events?.find(({action}) => action === 'created');
      if (event) resolve(event.path);
    });
    return {handle, created: promise};
  });
  await Promise.all(watches.map(({handle}) => handle.ready));
  const filename = 'żółć-😀.txt';
  fs.writeFileSync(path.join(roots[1], filename), 'first');
  assert.deepEqual(
    await Promise.all(watches.map(({created}) => created)),
    roots.map((root) => path.join(root, filename)),
  );
}

test(
  'Windows watches long Unicode DOS paths in either spelling',
  windowsOnly,
  async (t) => {
    const {engine, directory} = fixture(t);
    await checkCreationPaths(engine, directory);
  },
);

test(
  'Windows reports errors at the original long path',
  windowsOnly,
  async (t) => {
    const {engine, directory} = fixture(t);
    const file = path.join(directory, 'plik-😀.txt');
    fs.writeFileSync(path.toNamespacedPath(file), 'content');
    const missing = path.join(directory, 'brak-😀');
    for (const [source, code] of [
      [missing, 'ENOENT'],
      [path.toNamespacedPath(missing), 'ENOENT'],
      [file, 'ENOTDIR'],
    ]) {
      const reported = [];
      const handle = engine.watchDirectory(source, {}, ({error}) =>
        reported.push(error),
      );
      await assert.rejects(handle.ready, {
        code,
        path: source,
        backend: 'windows',
      });
      await handle.closed;
      assert.equal(reported.length, 1);
      assert.equal(reported[0].code, code);
      assert.equal(reported[0].path, source);
    }
  },
);

const uncRoot = process.env.LUMINE_WATCHER_TEST_UNC_ROOT;
test(
  'Windows watches long Unicode UNC paths in either spelling',
  {
    ...windowsOnly,
    skip:
      windowsOnly.skip ||
      (!uncRoot &&
        'set LUMINE_WATCHER_TEST_UNC_ROOT to a writable UNC directory'),
  },
  async (t) => {
    assert.ok(uncRoot.startsWith('\\\\'));
    const {engine, directory} = fixture(t, uncRoot);
    await checkCreationPaths(engine, directory);
  },
);
