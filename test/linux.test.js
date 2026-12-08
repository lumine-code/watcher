'use strict';
const assert = require('node:assert/strict');
const {execFileSync, spawnSync} = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {test} = require('node:test');
const {setTimeout: delay} = require('node:timers/promises');

async function until(predicate, label) {
  const deadline = Date.now() + 7000;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error(`Timed out: ${label}`);
    await delay(10);
  }
}

function observe(engine, directory) {
  const events = [];
  const invalidations = [];
  const handle = engine.watchDirectory(
    directory,
    {recursive: true},
    (message) => {
      if (message.type === 'changes') events.push(...message.events);
      if (message.type === 'invalidate') invalidations.push(message.reason);
    },
  );
  return {handle, events, invalidations};
}

function waitForWrites(watch, files, label) {
  return until(
    () =>
      files.every((file) =>
        watch.events.some(
          (event) =>
            event.path === file &&
            event.action === 'updated' &&
            event.contentChanged,
        ),
      ),
    label,
  );
}

test(
  'Linux retains recursive coverage on both sides of an atomic directory exchange',
  {skip: process.platform !== 'linux'},
  async (t) => {
    const scratch = fs.mkdtempSync(
      path.join(fs.realpathSync(os.tmpdir()), 'lumine-watch-exchange-'),
    );
    t.after(() => fs.rmSync(scratch, {recursive: true, force: true}));
    const exchange = path.join(scratch, 'rename-exchange');
    execFileSync('cc', [
      path.join(__dirname, 'fixtures', 'rename-exchange.c'),
      '-o',
      exchange,
    ]);
    const {createEngine} = require('..');

    for (const crossParent of [false, true]) {
      await t.test(
        crossParent ? 'different parent directories' : 'same parent directory',
        async (t) => {
          const root = fs.mkdtempSync(path.join(scratch, 'tree-'));
          const leftParent = crossParent ? path.join(root, 'first') : root;
          const rightParent = crossParent ? path.join(root, 'second') : root;
          const left = path.join(leftParent, 'left');
          const right = path.join(rightParent, 'right');
          const leftEntry = path.join('left-leaf', 'nested', 'left.txt');
          const rightEntry = path.join('right-leaf', 'nested', 'right.txt');
          for (const file of [
            path.join(left, leftEntry),
            path.join(right, rightEntry),
          ]) {
            fs.mkdirSync(path.dirname(file), {recursive: true});
            fs.writeFileSync(file, 'original');
          }

          const engine = createEngine();
          t.after(() => engine.close());
          const tree = observe(engine, root);
          const overlap = observe(engine, leftParent);
          await Promise.all([tree.handle.ready, overlap.handle.ready]);

          const result = spawnSync(exchange, [left, right], {encoding: 'utf8'});
          if (result.error) throw result.error;
          if (result.status === 77)
            return t.skip('RENAME_EXCHANGE is unavailable');
          assert.equal(result.status, 0, result.stderr);

          await until(
            () =>
              [tree, overlap].every((watch) =>
                watch.invalidations.includes('directory-replaced'),
              ),
            'directory replacement signaled to both subscriptions',
          );

          // A discovery scan cannot satisfy a content update to an existing file.
          const leftFile = path.join(left, rightEntry);
          const rightFile = path.join(right, leftEntry);
          const afterWrites = path.join(leftParent, 'after-writes');
          for (const file of [leftFile, rightFile])
            fs.appendFileSync(file, 'changed');
          fs.writeFileSync(afterWrites, 'ready');
          await Promise.all([
            waitForWrites(
              tree,
              [leftFile, rightFile],
              'writes to both exchanged subtrees',
            ),
            waitForWrites(
              overlap,
              crossParent ? [leftFile] : [leftFile, rightFile],
              'writes seen by the overlapping subscription',
            ),
            until(
              () => overlap.events.some((event) => event.path === afterWrites),
              'overlapping subscription drained past the writes',
            ),
          ]);
          if (crossParent) {
            const movedOut = path.join(left, leftEntry);
            assert.deepEqual(
              overlap.events.filter(
                (event) =>
                  event.contentChanged &&
                  (event.path === movedOut || event.path === rightFile),
              ),
              [],
              'the overlapping subscription does not report writes to the moved-out subtree',
            );
          }

          overlap.handle.dispose();
          await overlap.handle.closed;
          tree.events.length = 0;
          for (const file of [leftFile, rightFile])
            fs.appendFileSync(file, 'again');
          await waitForWrites(
            tree,
            [leftFile, rightFile],
            'writes after closing the overlapping subscription',
          );
        },
      );
    }
  },
);
