'use strict';
const {execFile} = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {test} = require('node:test');
const {promisify} = require('node:util');

const run = promisify(execFile);

async function checkFifoReplacement() {
  const fs = require('node:fs');
  const path = require('node:path');
  const {setTimeout: delay} = require('node:timers/promises');
  const [watcher, root] = process.argv.slice(1);
  const {createEngine} = require(watcher);
  const fifo = path.join(root, 'pipe');
  const log = path.join(root, 'log');
  const nextPath = path.join(root, 'after-rename');
  fs.writeFileSync(log, 'log');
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
    // FSEvents reports the replacement of an existing log path. The path is
    // now a FIFO with no writer when the watcher classifies that event.
    fs.renameSync(fifo, log);
    await waitFor(
      () => has('updated', log) || has('created', log),
      'the replacement FIFO',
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
  'macOS continues watching and can close after a FIFO replaces an existing file',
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
        `(${checkFifoReplacement})()`,
        path.resolve(__dirname, '..'),
        root,
      ],
      {timeout: 20000, killSignal: 'SIGKILL'},
    );
  },
);
