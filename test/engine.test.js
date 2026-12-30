'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {test} = require('node:test');
const {Worker} = require('node:worker_threads');
const {createEngine} = require('..');

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function until(predicate, label) {
  const deadline = Date.now() + 7000;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error(`Timed out: ${label}`);
    await delay(10);
  }
}
function fixture(t, factory = createEngine) {
  const root = fs.mkdtempSync(
    path.join(fs.realpathSync(os.tmpdir()), 'lumine-watch-'),
  );
  const engine = factory();
  t.after(async () => {
    await engine.close();
    fs.rmSync(root, {recursive: true, force: true});
  });
  return {root, engine};
}

function trackedFixture(t) {
  // Count deliveries at the native boundary. The public wrapper also drops
  // cancelled notifications, after they have already been materialized.
  const {NativeEngine} = require('../build/Release/watcher.node');
  const {createWrapper} = require('../wrapper');
  const delivered = [];
  class TrackedEngine extends NativeEngine {
    constructor(callback) {
      super((id, type, ...fields) => {
        delivered.push({id, type});
        callback(id, type, ...fields);
      });
    }
  }
  return {...fixture(t, createWrapper(TrackedEngine).createEngine), delivered};
}

function observe(engine, root, recursive = false) {
  const messages = [];
  const handle = engine.watchDirectory(root, {recursive}, (message) =>
    messages.push(message),
  );
  return {
    handle,
    messages,
    has(action, file) {
      return messages.some((message) =>
        message.events?.some(
          (event) => event.action === action && event.path === file,
        ),
      );
    },
    any(file) {
      return messages.some((message) =>
        message.events?.some((event) => event.path === file),
      );
    },
  };
}

test('exports only the engine factory', () =>
  assert.deepEqual(Object.keys(require('..')), ['createEngine']));

test('ready arms creation, modification and deletion notifications', async (t) => {
  const {root, engine} = fixture(t);
  const watch = observe(engine, root);
  assert.equal(typeof watch.handle.dispose, 'function');
  assert.ok(watch.handle.ready instanceof Promise);
  await watch.handle.ready;
  const file = path.join(root, 'file.txt');
  fs.writeFileSync(file, 'first');
  await until(() => watch.has('created', file), 'create');
  watch.messages.length = 0;
  fs.appendFileSync(file, 'second');
  await until(() => watch.has('updated', file), 'update');
  fs.unlinkSync(file);
  await until(() => watch.has('deleted', file), 'delete');
});

test(
  'queued updates keep content hints and both sides of replacement in order',
  // FSEvents can report only the final state of the entire sequence.
  {skip: process.platform === 'darwin'},
  async (t) => {
    const {root, engine} = fixture(t);
    const file = path.join(root, 'current');
    const neighbor = path.join(root, 'neighbor');
    const old = path.join(root, 'previous');
    const sentinel = path.join(root, 'end');
    fs.writeFileSync(file, 'before');
    fs.writeFileSync(neighbor, 'before');
    const watch = observe(engine, root);
    await watch.handle.ready;

    // Keep JS busy while the native producer queues the writes. Metadata
    // following the write must not erase the Linux content hint.
    for (let i = 0; i < 128; ++i) fs.appendFileSync(file, 'x');
    fs.utimesSync(file, 1000, 1000);
    fs.appendFileSync(neighbor, 'x');
    fs.renameSync(file, old);
    fs.writeFileSync(file, 'after');
    fs.writeFileSync(sentinel, '');
    await until(() => watch.has('created', sentinel), 'end of burst');
    const events = watch.messages.flatMap((message) => message.events);
    const moved = events.findIndex((event) => event.action === 'deleted');
    assert.ok(moved > 0);
    for (const target of [file, neighbor]) {
      assert.ok(
        events
          .slice(0, moved)
          .some((event) => event.path === target && event.contentChanged),
      );
    }
    assert.deepEqual(events.slice(moved, moved + 3), [
      {action: 'deleted', path: file},
      {action: 'created', path: old},
      {action: 'created', path: file},
    ]);
    assert.ok(
      events
        .slice(moved + 3)
        .some((event) => event.path === file && event.contentChanged),
    );
    for (const {events} of watch.messages) {
      for (let i = 1; i < events.length; ++i) {
        const previous = events[i - 1];
        if (previous.action === 'updated' && events[i].action === 'updated')
          assert.notEqual(previous.path, events[i].path);
      }
    }
  },
);

test(
  'retained batches preserve ordered Unicode rename pairs and the final write hint',
  // FSEvents can report only the final name.
  {skip: process.platform === 'darwin', timeout: 15000},
  async (t) => {
    const {root, engine} = fixture(t);
    const names = ['nowy-ą😀', 'stary-Ł'].map((name) => path.join(root, name));
    const end = path.join(root, 'end');
    fs.writeFileSync(names[0], 'before');
    const watch = observe(engine, root);
    await watch.handle.ready;
    const expected = [];
    for (let i = 0; i < 300; ++i) {
      const from = names[i % 2];
      const to = names[(i + 1) % 2];
      fs.renameSync(from, to);
      expected.push(
        {action: 'deleted', path: from},
        {action: 'created', path: to},
      );
    }
    fs.appendFileSync(names[0], 'after');
    fs.writeFileSync(end, '');
    await until(() => watch.has('created', end), 'rename burst');
    watch.handle.dispose();
    await watch.handle.closed;

    const events = [];
    for (const message of watch.messages) {
      assert.deepEqual(Object.keys(message), ['type', 'events']);
      assert.equal(message.type, 'changes');
      assert.ok(message.events.length > 0 && message.events.length <= 256);
      events.push(...message.events);
    }
    assert.deepEqual(events.slice(0, expected.length), expected);
    assert.deepEqual(events[expected.length], {
      action: 'updated',
      path: names[0],
      contentChanged: true,
    });
  },
);

test(
  'rotating writes retain each path and content hint across batches and overlapping watches',
  {skip: process.platform === 'darwin', timeout: 20000},
  async (t) => {
    const {root, engine} = fixture(t);
    const files = Array.from({length: 300}, (_, i) =>
      path.join(root, 'log-' + i),
    );
    for (const file of files) fs.writeFileSync(file, 'before');
    const watches = [observe(engine, root), observe(engine, root, true)];
    await Promise.all(watches.map(({handle}) => handle.ready));
    // Exceed one 256-event batch before revisiting a path. On Linux the
    // metadata-only notification must acquire a content hint on the next pass.
    for (const file of files) fs.utimesSync(file, 1000, 1000);
    for (let i = 0; i < 15; ++i) {
      for (const file of files) fs.appendFileSync(file, 'x');
    }
    const end = path.join(root, 'complete');
    fs.writeFileSync(end, '');
    for (const watch of watches) {
      await until(
        () =>
          watch.any(end) || watch.messages.some((m) => m.type !== 'changes'),
        'rotating writes',
      );
      assert.ok(
        watch.messages.every((m) => m.type === 'changes'),
        'no invalidation',
      );
      const events = watch.messages.flatMap((m) => m.events);
      const hints = new Set(
        events
          .filter((e) => e.path !== end && e.contentChanged)
          .map((e) => e.path),
      );
      assert.deepEqual(hints, new Set(files));
      assert.ok(events.length < 15 * files.length, 'repeated writes coalesced');
    }
  },
);

test(
  'interleaved writes to overlapping watches do not exhaust the delivery queue',
  {skip: process.platform === 'darwin', timeout: 20000},
  async (t) => {
    const {root, engine} = fixture(t);
    const file = path.join(root, 'log');
    const end = path.join(root, 'end');
    fs.writeFileSync(file, 'original');
    const watches = [observe(engine, root), observe(engine, root, true)];
    await Promise.all(watches.map(({handle}) => handle.ready));
    // Both subscriptions together exceed 8192 notifications. The alternating
    // metadata changes also keep inotify from coalescing all the writes.
    for (let i = 0; i < 2200; ++i) {
      fs.appendFileSync(file, 'x');
      fs.utimesSync(file, i + 1, i + 1);
    }
    fs.writeFileSync(end, '');
    for (const watch of watches) {
      await until(
        () =>
          watch.any(end) || watch.messages.some((m) => m.type !== 'changes'),
        'delivery through both sources',
      );
      assert.ok(watch.messages.every((m) => m.type === 'changes'));
      const updates = watch.messages
        .flatMap((m) => m.events)
        .filter((e) => e.path === file);
      assert.ok(updates.some((event) => event.contentChanged));
      assert.ok(updates.length < 2200, 'redundant updates coalesced per watch');
    }
  },
);

test('shallow and recursive watches coexist and close independently', async (t) => {
  const {root, engine} = fixture(t);
  const child = path.join(root, 'child');
  fs.mkdirSync(child);
  const shallow = observe(engine, root),
    recursive = observe(engine, root, true);
  await Promise.all([shallow.handle.ready, recursive.handle.ready]);
  const file = path.join(child, 'deep.txt');
  fs.writeFileSync(file, 'deep');
  await until(() => recursive.any(file), 'recursive child');
  await delay(150);
  assert.equal(shallow.any(file), false);
  shallow.handle.dispose();
  await shallow.handle.closed;
  const other = path.join(child, 'other.txt');
  fs.writeFileSync(other, 'other');
  await until(() => recursive.any(other), 'recursive survives shallow close');
});

test('a shallow source does not enumerate an existing subtree', async (t) => {
  const {root, engine} = fixture(t);
  fs.mkdirSync(path.join(root, 'deep', 'deeper'), {recursive: true});
  const watch = observe(engine, root);
  await watch.handle.ready;
  const directory = path.join(root, 'new-directory');
  fs.mkdirSync(directory);
  await until(
    () => watch.has('created', directory),
    'shallow direct directory',
  );
  const file = path.join(directory, 'invisible.txt');
  fs.writeFileSync(file, 'x');
  await delay(150);
  assert.equal(watch.any(file), false);
});

test('recursive sources attach a populated subtree moved into the root', async (t) => {
  const {root, engine} = fixture(t);
  const outside = path.join(root, 'outside'),
    watched = path.join(root, 'watched');
  fs.mkdirSync(path.join(outside, 'deep'), {recursive: true});
  fs.mkdirSync(watched);
  fs.writeFileSync(path.join(outside, 'deep', 'file.txt'), 'old');
  const watch = observe(engine, watched, true);
  await watch.handle.ready;
  const incoming = path.join(watched, 'incoming');
  fs.renameSync(outside, incoming);
  await until(() => watch.any(incoming), 'incoming tree');
  const file = path.join(incoming, 'deep', 'file.txt');
  fs.appendFileSync(file, 'new');
  await until(() => watch.any(file), 'incoming grandchild');
  watch.messages.length = 0;
  fs.appendFileSync(file, 'again');
  await until(
    () => watch.has('updated', file),
    'future incoming grandchild update',
  );
});

test('recursive sources remove moved-out coverage and attach internal renamed descendants', async (t) => {
  const {root, engine} = fixture(t);
  const watched = path.join(root, 'watched');
  fs.mkdirSync(path.join(watched, 'child', 'deep'), {recursive: true});
  const watch = observe(engine, watched, true);
  await watch.handle.ready;
  const renamed = path.join(watched, 'renamed');
  fs.renameSync(path.join(watched, 'child'), renamed);
  await until(() => watch.any(renamed), 'renamed directory');
  const file = path.join(renamed, 'deep', 'new.txt');
  fs.writeFileSync(file, 'x');
  await until(() => watch.any(file), 'renamed deep file');
  fs.renameSync(renamed, path.join(root, 'gone'));
  await until(() => watch.has('deleted', renamed), 'moved-out directory');
  watch.messages.length = 0;
  fs.writeFileSync(path.join(root, 'gone', 'deep', 'outside.txt'), 'x');
  await delay(150);
  assert.equal(
    watch.messages.some((message) =>
      message.events?.some((event) => event.path.endsWith('outside.txt')),
    ),
    false,
  );
});

test('mass deletion of nested files preserves directory cleanup and later recreations', async (t) => {
  const {root, engine} = fixture(t);
  const watched = path.join(root, 'watched');
  fs.mkdirSync(watched);
  const watch = observe(engine, watched, true);
  await watch.handle.ready;
  const tree = path.join(watched, 'tree');
  const files = [];
  for (let directory = 0; directory < 8; ++directory) {
    const nested = path.join(tree, String(directory), 'nested');
    fs.mkdirSync(nested, {recursive: true});
    for (let index = 0; index < 32; ++index) {
      const file = path.join(nested, String(index));
      fs.writeFileSync(file, 'before');
      files.push(file);
    }
  }
  const survivor = path.join(watched, 'survivor');
  fs.writeFileSync(survivor, 'before');
  await until(
    () => files.every((file) => watch.has('created', file)),
    'populated nested tree',
  );
  for (const {events} of watch.messages) {
    if (events) assert.ok(events.length <= 256, 'bounded change batch');
  }
  watch.messages.length = 0;
  for (const file of files) fs.unlinkSync(file);
  await until(
    () => files.every((file) => watch.has('deleted', file)),
    'each nested file deletion',
  );
  watch.messages.length = 0;
  for (const file of files) fs.writeFileSync(file, 'before');
  await until(
    () => files.every((file) => watch.has('created', file)),
    'nested files recreated before directory relocation',
  );
  // Moving out a populated directory need not enumerate child deletions.
  // Its directory event must discard cached descendants at their old names.
  fs.renameSync(tree, path.join(root, 'moved-out'));
  await until(() => watch.has('deleted', tree), 'nested directory deletion');
  watch.messages.length = 0;
  const recreated = files[0];
  fs.mkdirSync(path.dirname(recreated), {recursive: true});
  fs.writeFileSync(recreated, 'after!');
  await until(() => watch.has('created', recreated), 'fresh recreated entry');
  fs.writeFileSync(survivor, 'after!');
  await until(() => watch.has('updated', survivor), 'unrelated file survives');
});

test('identical native directory sources remain independent', async (t) => {
  const {root, engine} = fixture(t);
  const first = observe(engine, root),
    second = observe(engine, root);
  await Promise.all([first.handle.ready, second.handle.ready]);
  first.handle.dispose();
  await first.handle.closed;
  const file = path.join(root, 'survivor');
  fs.writeFileSync(file, 'x');
  await until(() => second.any(file), 'second identical source');
  assert.equal(first.any(file), false);
});

test('ready rejects absent paths and file targets with structured errors', async (t) => {
  const {root, engine} = fixture(t);
  const missing = observe(engine, path.join(root, 'missing'));
  await assert.rejects(missing.handle.ready, {code: 'ENOENT'});
  await missing.handle.closed;
  const file = path.join(root, 'file');
  fs.writeFileSync(file, 'x');
  const regular = observe(engine, file);
  await assert.rejects(regular.handle.ready, {code: 'ENOTDIR'});
  await regular.handle.closed;
  assert.equal(regular.messages[0].type, 'error');
  assert.equal(regular.messages[0].error.path, file);
  assert.ok(regular.messages[0].error.backend);
});

test('dispose before readiness is synchronous, cancellable and idempotent', async (t) => {
  const {root, engine} = fixture(t);
  const watch = observe(engine, root, true);
  watch.handle.dispose();
  watch.handle.dispose();
  await assert.rejects(watch.handle.ready, {
    name: 'AbortError',
    code: 'ABORT_ERR',
  });
  await watch.handle.closed;
  assert.deepEqual(watch.messages, []);
});

test('dispose suppresses already queued notifications and closed drains native work', async (t) => {
  const {root, engine, delivered} = trackedFixture(t);
  const watch = observe(engine, root);
  await watch.handle.ready;
  delivered.length = 0;
  for (let i = 0; i < 100; ++i)
    fs.writeFileSync(path.join(root, `burst-${i}`), 'x');
  watch.handle.dispose();
  const count = watch.messages.length;
  await watch.handle.closed;
  assert.equal(watch.messages.length, count);
  assert.deepEqual(
    delivered.map((message) => message.type),
    ['closed'],
  );
  fs.rmSync(root, {recursive: true});
  fs.mkdirSync(root);
});

test(
  'disposing in the first callback suppresses the rest of the native batch',
  {timeout: 15000},
  async (t) => {
    const {root, engine, delivered} = trackedFixture(t);
    let writing = false;
    const watch = engine.watchDirectory(root, {}, (message) => {
      if (writing && message.type === 'changes') watch.dispose();
    });
    await watch.ready;
    delivered.length = 0;
    writing = true;
    for (let i = 0; i < 600; ++i)
      fs.writeFileSync(path.join(root, String(i)), 'x');
    await watch.closed;
    assert.deepEqual(
      delivered.map((message) => message.type),
      ['changes', 'closed'],
    );
  },
);

test(
  'cancelled batches cannot evict a live subscription during overflow',
  {timeout: 20000},
  async (t) => {
    const {root, engine, delivered} = trackedFixture(t);
    const folders = ['retired', 'active'].map((name) => path.join(root, name));
    for (const folder of folders) {
      fs.mkdirSync(folder);
      fs.writeFileSync(path.join(folder, 'a'), 'x');
    }
    const [retired, active] = folders.map((folder) => observe(engine, folder));
    await Promise.all([retired.handle.ready, active.handle.ready]);
    delivered.length = 0;
    function renamePairs(directory, count) {
      const a = path.join(directory, 'a'),
        b = path.join(directory, 'b');
      for (let i = 0; i < count; ++i) {
        fs.renameSync(a, b);
        fs.renameSync(b, a);
      }
    }
    // 3000 + 5600 endpoints exceed the shared cap on Windows and Linux.
    // The larger active stream still fits once the retired work is dropped.
    renamePairs(folders[0], 750);
    retired.handle.dispose();
    renamePairs(folders[1], 1400);
    const end = path.join(folders[1], 'end');
    fs.writeFileSync(end, 'done');
    await retired.handle.closed;
    await until(
      () =>
        active.any(end) || active.messages.some((m) => m.type !== 'changes'),
      'active subscription after cancellation',
    );
    assert.ok(active.any(end));
    assert.ok(active.messages.every((m) => m.type === 'changes'));
    assert.deepEqual(
      delivered.filter((m) => m.id === 1).map((m) => m.type),
      ['closed'],
    );
  },
);

test('engine close drains active and starting sources and rejects further work', async (t) => {
  const {root, engine, delivered} = trackedFixture(t);
  const first = observe(engine, root);
  await first.handle.ready;
  delivered.length = 0;
  fs.writeFileSync(path.join(root, 'pending'), 'x');
  const second = observe(engine, root, true);
  const closed = engine.close();
  assert.equal(engine.close(), closed);
  await closed;
  await Promise.all([first.handle.closed, second.handle.closed]);
  assert.equal(delivered.at(-1)?.type, 'engineClosed');
  assert.ok(
    delivered.every(({type}) => type === 'closed' || type === 'engineClosed'),
  );
  await assert.rejects(second.handle.ready, {name: 'AbortError'});
  assert.throws(() => observe(engine, root), {code: 'ERR_ENGINE_CLOSED'});
});

test(
  'closed engines release Linux control descriptors even while their JS objects are retained',
  {skip: process.platform !== 'linux'},
  async () => {
    const count = () => fs.readdirSync('/proc/self/fd').length;
    const before = count();
    const retained = [];
    for (let i = 0; i < 50; ++i) {
      const engine = createEngine();
      retained.push(engine);
      await engine.close();
    }
    assert.ok(
      count() <= before + 2,
      `Descriptors increased from ${before} to ${count()}`,
    );
    assert.equal(retained.length, 50);
  },
);

test(
  'Linux closes its engine while independent producers continue flooding events',
  {skip: process.platform !== 'linux', timeout: 20000},
  async (t) => {
    const root = fs.mkdtempSync(
      path.join(fs.realpathSync(os.tmpdir()), 'lumine-watch-flood-'),
    );
    const engine = createEngine();
    const producers = [];
    t.after(async () => {
      await Promise.all(producers.map((producer) => producer.terminate()));
      await engine.close();
      fs.rmSync(root, {recursive: true, force: true});
    });
    const handle = engine.watchDirectory(root, {recursive: false}, () => {});
    await handle.ready;
    const readiness = [];
    for (let index = 0; index < 2; ++index) {
      const producer = new Worker(
        `const fs = require('node:fs');
         const path = require('node:path');
         const {parentPort, workerData} = require('node:worker_threads');
         const descriptors = Array.from({length: 64}, (_, file) =>
           fs.openSync(path.join(workerData.root, workerData.index + '-' + file), 'w'));
         const content = Buffer.from('x');
         parentPort.postMessage('ready');
         while (true) {
           for (const descriptor of descriptors)
             fs.writeSync(descriptor, content, 0, 1, 0);
         }`,
        {eval: true, workerData: {root, index}},
      );
      producers.push(producer);
      readiness.push(
        new Promise((resolve, reject) => {
          producer.once('message', resolve);
          producer.once('error', reject);
        }),
      );
    }
    await Promise.all(readiness);
    await delay(10);
    let timeout;
    try {
      await Promise.race([
        engine.close(),
        new Promise((_, reject) => {
          timeout = setTimeout(
            () =>
              reject(new Error('Engine close starved behind event producers')),
            5000,
          );
        }),
      ]);
      await handle.closed;
      assert.ok(producers.every((producer) => producer.threadId !== -1));
    } finally {
      clearTimeout(timeout);
    }
  },
);

test('deleted native roots explicitly invalidate instead of remaining apparently active', async (t) => {
  const {root, engine} = fixture(t);
  const directory = path.join(root, 'watched');
  fs.mkdirSync(directory);
  const watch = observe(engine, directory, true);
  await watch.handle.ready;
  fs.rmdirSync(directory);
  await until(
    () => watch.messages.some((message) => message.type === 'invalidate'),
    'root invalidation',
  );
  await watch.handle.closed;
});

test('Unicode and prototype-like names remain ordinary paths', async (t) => {
  const {root, engine} = fixture(t);
  const directory = path.join(root, '__proto__', 'zażółć-😀');
  fs.mkdirSync(directory, {recursive: true});
  const watch = observe(engine, directory);
  await watch.handle.ready;
  const file = path.join(directory, 'constructor');
  fs.writeFileSync(file, 'x');
  await until(() => watch.any(file), 'Unicode source path');
});

test('atomic replacement emits activity at the original path', async (t) => {
  const {root, engine} = fixture(t);
  const file = path.join(root, 'file');
  fs.writeFileSync(file, 'old');
  const watch = observe(engine, root);
  await watch.handle.ready;
  const temp = path.join(root, 'temp');
  fs.writeFileSync(temp, 'new');
  fs.renameSync(temp, file);
  await until(() => watch.any(file), 'atomic replacement');
  assert.equal(fs.readFileSync(file, 'utf8'), 'new');
});

test('multiple N-API environments close independently', async (t) => {
  const {root, engine} = fixture(t);
  const watch = observe(engine, root);
  await watch.handle.ready;
  const worker = new Worker(
    `const {parentPort}=require('node:worker_threads'); const e=require(${JSON.stringify(path.resolve(__dirname, '..'))}).createEngine(); const h=e.watchDirectory(${JSON.stringify(root)}, {recursive:true},()=>{}); h.ready.then(()=>parentPort.postMessage('ready'));`,
    {eval: true},
  );
  t.after(() => worker.terminate());
  await new Promise((resolve, reject) => {
    worker.once('message', resolve);
    worker.once('error', reject);
  });
  await worker.terminate();
  const file = path.join(root, 'after-worker');
  fs.writeFileSync(file, 'x');
  await until(
    () => watch.any(file),
    'main environment survived worker termination',
  );
});

test('rejects malformed API inputs without allocating sources', async (t) => {
  const {root, engine} = fixture(t);
  for (const value of ['', null, 42, 'bad\0path'])
    assert.throws(() => engine.watchDirectory(value, {}, () => {}), TypeError);
  assert.throws(
    () => engine.watchDirectory(root, {recursive: 'yes'}, () => {}),
    TypeError,
  );
  assert.throws(() => engine.watchDirectory(root, {}, null), TypeError);
});

test('content hints distinguish writes from reads and preserve ambiguous chmod activity', async (t) => {
  const {root, engine} = fixture(t);
  const watch = observe(engine, root);
  await watch.handle.ready;
  const file = path.join(root, 'content');
  fs.writeFileSync(file, 'old');
  await until(() => watch.any(file), 'initial content');
  fs.appendFileSync(file, 'new');
  await until(
    () =>
      watch.messages.some((message) =>
        message.events?.some(
          (event) => event.path === file && event.contentChanged,
        ),
      ),
    'native content hint',
  );
  await delay(100);
  watch.messages.length = 0;
  fs.readFileSync(file);
  await delay(150);
  assert.equal(
    watch.messages.some((message) =>
      message.events?.some((event) => event.contentChanged),
    ),
    false,
  );
  fs.chmodSync(file, 0o400);
  try {
    await delay(150);
    // FSEvents may retain ItemModified on chmod. Changed ctime cannot prove
    // that no same-stamp write was coalesced with that permissions change.
    if (process.platform !== 'darwin') {
      assert.equal(
        watch.messages.some((message) =>
          message.events?.some((event) => event.contentChanged),
        ),
        false,
      );
    } else {
      await until(
        () => watch.has('updated', file),
        'permissions activity on the watched file',
      );
    }
    assert.equal(fs.readFileSync(file, 'utf8'), 'oldnew');
  } finally {
    fs.chmodSync(file, 0o600);
  }
});

test('recursive traversal does not follow directory symlinks outside its root', async (t) => {
  const {root, engine} = fixture(t);
  const watched = path.join(root, 'watched'),
    outside = path.join(root, 'outside');
  const link = path.join(watched, 'linked');
  fs.mkdirSync(watched);
  fs.mkdirSync(outside);
  fs.symlinkSync(
    outside,
    link,
    process.platform === 'win32' ? 'junction' : 'dir',
  );
  try {
    const watch = observe(engine, watched, true);
    await watch.handle.ready;
    fs.writeFileSync(path.join(outside, 'external'), 'x');
    await delay(150);
    assert.equal(
      watch.messages.some((message) =>
        message.events?.some((event) => event.path.endsWith('external')),
      ),
      false,
    );
  } finally {
    fs.unlinkSync(link);
  }
});

test('case-only renames report the old and new spelling', async (t) => {
  const {root, engine} = fixture(t);
  const oldPath = path.join(root, 'case-name'),
    newPath = path.join(root, 'CASE-NAME');
  fs.writeFileSync(oldPath, 'x');
  const watch = observe(engine, root);
  await watch.handle.ready;
  fs.renameSync(oldPath, newPath);
  await until(
    () => watch.has('deleted', oldPath) && watch.has('created', newPath),
    'case-only rename pair',
  );
});

test('last-access reads on a pooled parent do not become content updates', async (t) => {
  const {root, engine} = fixture(t);
  const watch = observe(engine, root);
  await watch.handle.ready;
  const file = path.join(root, 'access-only');
  const old = new Date(Date.now() - 60000);
  fs.writeFileSync(file, 'seeded');
  fs.utimesSync(file, old, old);
  await until(() => watch.any(file), 'seeded pooled entry');
  await delay(100);
  watch.messages.length = 0;
  fs.readFileSync(file);
  await delay(200);
  assert.equal(
    watch.messages.some((message) =>
      message.events?.some(
        (event) => event.path === file && event.contentChanged,
      ),
    ),
    false,
  );
});

test('existing files rewritten with restored size and mtime retain a content hint', async (t) => {
  const {root, engine} = fixture(t);
  const file = path.join(root, 'same-stamp');
  const old = new Date(Date.now() - 60000);
  fs.writeFileSync(file, 'before');
  fs.utimesSync(file, old, old);
  const watch = observe(engine, root);
  await watch.handle.ready;
  fs.writeFileSync(file, 'after!');
  fs.utimesSync(file, old, old);
  await until(
    () =>
      watch.messages.some((message) =>
        message.events?.some(
          (event) => event.path === file && event.contentChanged,
        ),
      ),
    'same-stamp rewrite',
  );
});

test('same-stamp writes retain a content hint when access time also changes', async (t) => {
  const {root, engine} = fixture(t);
  const file = path.join(root, 'same-stamp-access');
  const old = new Date(Date.now() - 60000);
  fs.writeFileSync(file, 'before');
  fs.utimesSync(file, old, old);
  const watch = observe(engine, root);
  await watch.handle.ready;
  await delay(50);
  fs.writeFileSync(file, 'after!');
  fs.utimesSync(file, new Date(), old);
  await until(
    () =>
      watch.messages.some((message) =>
        message.events?.some(
          (event) => event.path === file && event.contentChanged,
        ),
      ),
    'same-stamp rewrite with changed access time',
  );
});

test(
  'macOS preserves same-stamp writes coalesced with permissions changes',
  {skip: process.platform !== 'darwin'},
  async (t) => {
    const {root, engine} = fixture(t);
    const file = path.join(root, 'same-stamp-permissions');
    const old = new Date(Date.now() - 60000);
    fs.writeFileSync(file, 'before');
    fs.chmodSync(file, 0o600);
    fs.utimesSync(file, old, old);
    const watch = observe(engine, root);
    await watch.handle.ready;
    await delay(50);
    fs.writeFileSync(file, 'after!');
    fs.utimesSync(file, old, old);
    fs.chmodSync(file, 0o400);
    try {
      await until(
        () =>
          watch.messages.some((message) =>
            message.events?.some(
              (event) => event.path === file && event.contentChanged,
            ),
          ),
        'same-stamp rewrite with changed permissions',
      );
    } finally {
      fs.chmodSync(file, 0o600);
    }
  },
);

test(
  'removing a directory after queue overflow reports why the watch closed',
  {skip: process.platform === 'darwin', timeout: 20000},
  async (t) => {
    const {root, engine} = fixture(t);
    const first = path.join(root, 'first');
    const second = path.join(root, 'second');
    fs.writeFileSync(first, 'x');
    const watch = observe(engine, root);
    await watch.handle.ready;
    // Two pairs of rename endpoints per iteration fill the queue without
    // creating thousands of files. Remove the root before JS can drain.
    for (let i = 0; i < 2200; ++i) {
      fs.renameSync(first, second);
      fs.renameSync(second, first);
    }
    fs.unlinkSync(first);
    fs.rmdirSync(root);
    await watch.handle.closed;
    assert.equal(watch.messages.at(-1)?.reason, 'root-changed');
  },
);

test(
  'a stalled JS consumer gets bounded-queue invalidation and watching continues',
  {timeout: 30000},
  async (t) => {
    const {root, engine} = fixture(t);
    const settings = path.join(root, 'settings');
    fs.mkdirSync(settings);
    const first = path.join(settings, 'first');
    const neighbor = path.join(settings, 'neighbor');
    const second = path.join(settings, 'second');
    fs.writeFileSync(first, 'x');
    fs.writeFileSync(neighbor, 'x');
    const quiet = observe(engine, settings);
    const watches = [observe(engine, root), observe(engine, root)];
    await quiet.handle.ready;
    await Promise.all(watches.map((watch) => watch.handle.ready));
    // Both create and write notifications accumulate while JS cannot drain the
    // native queue. macOS may coalesce writes; exceed the cap with distinct paths.
    for (let i = 0; i < 10000; ++i) {
      fs.writeFileSync(path.join(root, `burst-${i}`), 'x');
      if (i === 512) {
        // Put two updates behind batches which will be removed. Revisiting
        // the first path must not use a position from before compaction.
        fs.utimesSync(first, 1000, 1000);
        fs.appendFileSync(neighbor, 'x');
      }
    }
    fs.appendFileSync(first, 'y');
    fs.writeFileSync(second, 'y');
    // Lifecycle acknowledgements survive replacement of queued changes with
    // invalidations, including a source armed while those messages are pending.
    const starting = observe(engine, root);
    await starting.handle.ready;
    starting.handle.dispose();
    await starting.handle.closed;
    await until(
      () =>
        (quiet.any(first) && quiet.any(neighbor) && quiet.any(second)) ||
        quiet.messages.some((m) => m.type !== 'changes'),
      'small subscription across the overflow',
    );
    if (
      process.platform === 'linux' &&
      quiet.messages.some((m) => m.reason === 'native-overflow')
    ) {
      await quiet.handle.closed;
    } else {
      assert.ok(
        quiet.messages.every((m) => m.type === 'changes'),
        'unrelated source remained valid',
      );
      assert.ok(quiet.any(first) && quiet.any(neighbor) && quiet.any(second));
      if (process.platform !== 'darwin') {
        assert.ok(
          quiet.messages.some(({events}) =>
            events.some(
              (event) => event.path === first && event.contentChanged,
            ),
          ),
        );
      }
    }
    for (const watch of watches) {
      await until(
        () => watch.messages.some((message) => message.type === 'invalidate'),
        'queue overflow invalidation for each independent source',
      );
      if (process.platform === 'linux') {
        // An inotify kernel overflow invalidates and closes all sources sharing
        // its fd. A JS-queue overflow keeps each source armed; both are explicit.
        const nativeLoss = watch.messages.some(
          (message) => message.reason === 'native-overflow',
        );
        if (nativeLoss) {
          await watch.handle.closed;
          continue;
        }
      }
      const file = path.join(root, `after-overflow-${watches.indexOf(watch)}`);
      fs.writeFileSync(file, 'x');
      await until(() => watch.any(file), 'continued delivery after overflow');
      watch.handle.dispose();
      await watch.handle.closed;
    }
  },
);
