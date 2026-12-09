'use strict';
const {execFile} = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {test} = require('node:test');
const {promisify} = require('node:util');

const run = promisify(execFile);

async function checkFifoRename() {
  const fs = require('node:fs');
  const path = require('node:path');
  const {setTimeout: delay} = require('node:timers/promises');
  const [watcher, root, rename] = process.argv.slice(1);
  const {createEngine} = require(watcher);
  const oldPath = path.join(root, 'pipe');
  const newPath = path.join(root, rename === 'replace' ? 'log' : 'PIPE');
  const nextPath = path.join(root, 'after-rename');
  if (rename === 'replace') fs.writeFileSync(newPath, 'log');
  const events = [];
  const has = (action, file) =>
    events.some((event) => event.action === action && event.path === file);
  async function waitFor(predicate, label) {
    const deadline = Date.now() + 7000;
    while (!predicate()) {
      if (Date.now() > deadline)
        throw new Error(
          `Timed out: ${label}. Events: ${JSON.stringify(events)}`,
        );
      await delay(10);
    }
  }

  const engine = createEngine();
  try {
    const watch = engine.watchDirectory(root, {recursive: false}, (message) => {
      if (message.type === 'changes') events.push(...message.events);
    });
    await watch.ready;
    fs.renameSync(oldPath, newPath);
    fs.writeFileSync(nextPath, 'x');
    await waitFor(
      () => has('created', nextPath),
      'delivery after the FIFO rename',
    );
    await waitFor(
      () =>
        rename === 'replace'
          ? events.some(
              (event) => event.path === newPath && event.action !== 'deleted',
            )
          : has('deleted', oldPath) && has('created', newPath),
      rename === 'replace'
        ? 'the replacement FIFO'
        : 'both spellings of the FIFO rename',
    );
  } catch (error) {
    console.error(error);
    process.exitCode = 1;
  } finally {
    await engine.close();
  }
}

for (const [rename, scenario] of [
  ['case-only', 'a case-only FIFO rename'],
  ['replace', 'a FIFO replaces an existing file'],
]) {
  test(
    `macOS continues watching and can close after ${scenario}`,
    {skip: process.platform !== 'darwin'},
    async (t) => {
      const root = fs.mkdtempSync(
        path.join(fs.realpathSync(os.tmpdir()), 'lumine-watch-fifo-'),
      );
      t.after(() => fs.rmSync(root, {recursive: true, force: true}));
      await run('mkfifo', [path.join(root, 'pipe')]);

      // A native regression can strand engine.close() on the FSEvents thread.
      // Bound the scenario outside the process that owns that thread.
      await run(
        process.execPath,
        [
          '-e',
          `(${checkFifoRename})()`,
          path.resolve(__dirname, '..'),
          root,
          rename,
        ],
        {timeout: 20000, killSignal: 'SIGKILL'},
      );
    },
  );
}
