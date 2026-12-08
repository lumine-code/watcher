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
  const [watcher, root] = process.argv.slice(1);
  const {createEngine} = require(watcher);
  const oldPath = path.join(root, 'pipe');
  const newPath = path.join(root, 'PIPE');
  const nextPath = path.join(root, 'after-rename');
  const events = [];
  const has = (action, file) =>
    events.some((event) => event.action === action && event.path === file);
  async function waitFor(predicate, label) {
    const deadline = Date.now() + 7000;
    while (!predicate()) {
      if (Date.now() > deadline) throw new Error(`Timed out: ${label}`);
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
    await waitFor(
      () => has('deleted', oldPath) && has('created', newPath),
      'both spellings of the FIFO rename',
    );
    fs.writeFileSync(nextPath, 'x');
    await waitFor(
      () => has('created', nextPath),
      'delivery after the FIFO rename',
    );
  } catch (error) {
    console.error(error);
    process.exitCode = 1;
  } finally {
    await engine.close();
  }
}

test(
  'macOS continues watching and can close after a case-only FIFO rename',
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
      ['-e', `(${checkFifoRename})()`, path.resolve(__dirname, '..'), root],
      {timeout: 20000, killSignal: 'SIGKILL'},
    );
  },
);
