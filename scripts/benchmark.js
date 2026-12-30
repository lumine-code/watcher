'use strict';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {createEngine} = require('..');
const RENAME_PAIRS = 1500;

function renameBurst(first, second) {
  for (let i = 0; i < RENAME_PAIRS; ++i) {
    fs.renameSync(first, second);
    fs.renameSync(second, first);
  }
}

async function burst(
  engine,
  directory,
  {writes = 0, existingFiles = 0, rename = false},
) {
  fs.mkdirSync(directory);
  const files = Array.from({length: existingFiles}, (_, index) =>
    path.join(directory, 'current-' + index),
  );
  const end = path.join(directory, 'end');
  for (const file of files) fs.writeFileSync(file, 'original');
  const done = Promise.withResolvers();
  let callbacks = 0,
    events = 0,
    hints = 0,
    guards = 0;
  let reachedEnd = false;
  const watch = engine.watchDirectory(directory, {}, (message) => {
    if (message.type !== 'changes') {
      done.reject(new Error(message.reason ?? message.error.message));
      return;
    }
    ++callbacks;
    events += message.events.length;
    for (const event of message.events) {
      if (event.contentChanged) ++hints;
      if (event.path === end) reachedEnd = true;
    }
    if (reachedEnd && guards) done.resolve();
  });
  const guard = engine.watchDirectory(directory, {guard: true}, (message) => {
    if (message.type === 'guard') {
      ++guards;
      if (reachedEnd) done.resolve();
    } else done.reject(new Error(message.reason ?? message.error.message));
  });
  let timer;
  try {
    await Promise.all([watch.ready, guard.ready]);
    // Keep JS occupied while the OS and the native thread collect work.
    // Measure delivery separately from the cost of the synchronous writes.
    if (rename) renameBurst(files[0], path.join(directory, 'other'));
    for (let i = 0; i < writes; ++i) {
      if (files.length) fs.appendFileSync(files[i % files.length], 'x');
      else fs.writeFileSync(path.join(directory, String(i)), 'x');
    }
    fs.writeFileSync(end, '');
    const start = performance.now();
    timer = setTimeout(() => done.reject(new Error('Burst timed out')), 10000);
    await done.promise;
    return {
      writes,
      existingFiles,
      renames: rename ? 2 * RENAME_PAIRS : 0,
      callbacks,
      events,
      hints,
      guards,
      drainMs: performance.now() - start,
    };
  } finally {
    clearTimeout(timer);
    watch.dispose();
    guard.dispose();
    await Promise.all([watch.closed, guard.closed]);
  }
}

async function cancellation(engine, directory) {
  fs.mkdirSync(directory);
  const first = path.join(directory, 'first');
  const second = path.join(directory, 'second');
  fs.writeFileSync(first, 'x');
  const watch = engine.watchDirectory(directory, {}, () => {});
  await watch.ready;
  renameBurst(first, second);
  const start = performance.now();
  watch.dispose();
  await watch.closed;
  const disposed = performance.now();
  const starting = Array.from({length: 500}, () => {
    const handle = engine.watchDirectory(directory, {}, () => {});
    handle.dispose();
    return handle.closed;
  });
  await Promise.all(starting);
  return {
    disposeAfterRenamesMs: disposed - start,
    cancel500StartsMs: performance.now() - disposed,
  };
}

async function main() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'watcher-benchmark-'));
  for (let d = 0; d < 100; ++d) {
    fs.mkdirSync(path.join(root, String(d)));
    for (let f = 0; f < 10; ++f)
      fs.writeFileSync(path.join(root, String(d), String(f)), 'x');
  }
  const rss = process.memoryUsage().rss,
    start = performance.now();
  const engine = createEngine();
  const callbacks = new Map();
  const watch = engine.watchDirectory(root, {recursive: true}, (message) => {
    if (message.type !== 'changes') return;
    for (const event of message.events) {
      const done = callbacks.get(event.path);
      if (done) {
        callbacks.delete(event.path);
        done();
      }
    }
  });
  try {
    await watch.ready;
    const readyMs = performance.now() - start;
    const idleStart = process.cpuUsage();
    await new Promise((resolve) => setTimeout(resolve, 2000));
    const idle = process.cpuUsage(idleStart);
    // Measure through delivery, with the first write outside the warm sample.
    // Keep the synchronous write cost for the slowest sample separately.
    const latency = [];
    for (let i = 0; i <= 100; ++i) {
      const file = path.join(root, `latency-${i}`);
      let start, writeMs;
      await new Promise((resolve, reject) => {
        const timer = setTimeout(
          () => reject(new Error('Event delivery timed out')),
          7000,
        );
        callbacks.set(file, () => {
          clearTimeout(timer);
          resolve();
        });
        start = performance.now();
        fs.writeFileSync(file, 'x');
        writeMs = performance.now() - start;
      });
      latency.push({totalMs: performance.now() - start, writeMs});
    }
    const closeStart = performance.now();
    watch.dispose();
    await watch.closed;
    await engine.close();
    const closeMs = performance.now() - closeStart;
    const rssDelta = process.memoryUsage().rss - rss;
    const cold = latency.shift();
    latency.sort((a, b) => a.totalMs - b.totalMs);
    const middle = latency.length / 2;
    const worst = latency.at(-1);
    const bursts = createEngine();
    try {
      const repeated = await burst(bursts, path.join(root, 'repeated'), {
        writes: 2000,
        existingFiles: 1,
      });
      const rotating = await burst(bursts, path.join(root, 'rotating'), {
        writes: 4500,
        existingFiles: 300,
      });
      const distinct = await burst(bursts, path.join(root, 'distinct'), {
        writes: 1500,
      });
      const renamed = await burst(bursts, path.join(root, 'renamed'), {
        rename: true,
        existingFiles: 1,
      });
      const cancelled = await cancellation(
        bursts,
        path.join(root, 'cancelled'),
      );
      console.log(
        JSON.stringify({
          node: process.version,
          platform: process.platform,
          directories: 100,
          files: 1000,
          readyMs,
          closeMs,
          rssDelta,
          idleCpuMs: (idle.user + idle.system) / 1000,
          firstLatencyMs: cold.totalMs,
          latencySamples: latency.length,
          latencyP50Ms:
            (latency[middle - 1].totalMs + latency[middle].totalMs) / 2,
          latencyP95Ms: latency[Math.ceil(0.95 * latency.length) - 1].totalMs,
          latencyMaxMs: worst.totalMs,
          writeAtMaxLatencyMs: worst.writeMs,
          repeated,
          rotating,
          distinct,
          renamed,
          cancelled,
        }),
      );
    } finally {
      await bursts.close();
    }
  } finally {
    await engine.close();
    fs.rmSync(root, {recursive: true, force: true});
  }
}
main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
