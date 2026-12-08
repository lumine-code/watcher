'use strict';
const assert = require('node:assert/strict');
const {EventEmitter, once} = require('node:events');
const fs = require('node:fs');
const {writeFile} = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const {test} = require('node:test');
const {
  isMainThread,
  parentPort,
  Worker,
  workerData,
} = require('node:worker_threads');
const {createEngine} = require('..');

function fixture(t) {
  const root = fs.mkdtempSync(
    path.join(fs.realpathSync(os.tmpdir()), 'lumine-watch-teardown-'),
  );
  t.after(() => fs.rmSync(root, {recursive: true, force: true}));
  return root;
}

async function exerciseLifecycle(root, operation) {
  const engine = createEngine();
  const watch = engine.watchDirectory(root, {recursive: false}, () => {});
  if (operation !== 'watch') {
    await watch.ready;
    if (operation === 'dispose') {
      watch.dispose();
    } else {
      engine.watchDirectory(root, {recursive: true}, () => {});
      engine.close();
    }
  }
  // Keep the worker available for messages while the parent terminates it.
  parentPort.on('message', () => {});
  parentPort.postMessage(operation);
}

async function exerciseCallbackError(root) {
  const engine = createEngine();
  const failure = new Error('Watch callback failed');
  const file = path.join(root, 'callback-trigger');
  const watch = engine.watchDirectory(root, {recursive: false}, (message) => {
    if (message.events?.some((event) => event.path === file)) throw failure;
  });
  await watch.ready;
  process.once('uncaughtException', async (error) => {
    await engine.close();
    parentPort.postMessage(error === failure);
  });
  await writeFile(file, 'x');
}

if (isMainThread) {
  test(
    'terminating Workers during watch lifecycle preserves a concurrent watch',
    {timeout: 20000},
    async (t) => {
      const root = fixture(t);
      const engine = createEngine();
      const deliveries = new EventEmitter();
      try {
        const watch = engine.watchDirectory(
          root,
          {recursive: false},
          (message) => {
            for (const event of message.events ?? [])
              deliveries.emit(event.path);
          },
        );
        await watch.ready;

        for (const operation of ['watch', 'dispose', 'close']) {
          const worker = new Worker(__filename, {
            workerData: {root, operation},
          });
          let exitCode;
          try {
            assert.deepEqual(
              await once(worker, 'message', {signal: t.signal}),
              [operation],
            );
          } finally {
            exitCode = await worker.terminate();
          }
          assert.equal(exitCode, 1, `Worker terminated after ${operation}`);

          const file = path.join(root, `after-${operation}`);
          await Promise.all([
            once(deliveries, file, {signal: t.signal}),
            writeFile(file, 'x'),
          ]);
        }
      } finally {
        await engine.close();
      }
    },
  );

  test(
    'ordinary callback exceptions reach the uncaught exception handler',
    {timeout: 20000},
    async (t) => {
      const root = fixture(t);
      const worker = new Worker(__filename, {
        workerData: {root, operation: 'callbackError'},
      });
      try {
        const [message, exit] = await Promise.all([
          once(worker, 'message', {signal: t.signal}),
          once(worker, 'exit', {signal: t.signal}),
        ]);
        assert.deepEqual(message, [true]);
        assert.deepEqual(exit, [0]);
      } finally {
        await worker.terminate();
      }
    },
  );
} else {
  const {root, operation} = workerData;
  const exercise =
    operation === 'callbackError'
      ? exerciseCallbackError(root)
      : exerciseLifecycle(root, operation);
  exercise.catch((error) => {
    process.nextTick(() => {
      throw error;
    });
  });
}
