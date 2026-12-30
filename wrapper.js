'use strict';
const path = require('node:path');

function failure(message, code) {
  return Object.assign(new Error(message), {code});
}

function cancel(handle) {
  handle.disposed = true;
  handle.callback = null;
  // Avoid allocating an error and stack for every already armed source.
  handle.ready?.reject(
    Object.assign(failure('The directory watch was cancelled', 'ABORT_ERR'), {
      name: 'AbortError',
    }),
  );
  handle.ready = null;
}

function finish(handle, message, code) {
  handle.disposed = true;
  handle.callback = null;
  handle.ready?.reject(failure(message, code));
  handle.ready = null;
  handle.closed.resolve();
}

function changes(fields) {
  // The native producer passes action, path and a content flag per event.
  // An absent hint must remain absent on the public object.
  const events = new Array(fields.length / 3);
  for (let i = 0, j = 0; i < fields.length; i += 3, ++j) {
    const action = fields[i],
      path = fields[i + 1];
    events[j] = fields[i + 2]
      ? {action, path, contentChanged: true}
      : {action, path};
  }
  return events;
}

exports.createWrapper = (NativeEngine) => ({
  createEngine() {
    const handles = new Map();
    const closed = Promise.withResolvers();
    let closing = false,
      nextId = 0;
    const native = new NativeEngine((id, type, ...fields) => {
      if (type === 'engineClosed') {
        for (const handle of handles.values()) {
          finish(
            handle,
            'The filesystem engine closed before readiness',
            'ERR_ENGINE_CLOSED',
          );
        }
        handles.clear();
        native.release();
        closed.resolve();
        return;
      }
      if (type === 'engineError') {
        const error = fields[0];
        closing = true;
        for (const handle of handles.values()) {
          handle.ready?.reject(Object.assign(new Error(error.message), error));
          handle.ready = null;
          if (!handle.disposed) handle.callback({type: 'error', error});
        }
        return;
      }
      const handle = handles.get(id);
      if (!handle) return;
      if (type === 'closed') {
        finish(
          handle,
          'The directory watch closed before readiness',
          'ERR_WATCH_CLOSED',
        );
        handles.delete(id);
      } else if (type === 'ready') {
        handle.ready?.resolve();
        handle.ready = null;
      } else if (!handle.disposed) {
        if (type === 'changes') {
          handle.callback({type, events: changes(fields)});
        } else if (type === 'error') {
          const error = fields[0];
          handle.ready?.reject(Object.assign(new Error(error.message), error));
          handle.ready = null;
          handle.callback({type, error});
        } else if (type === 'invalidate') {
          handle.callback({type, reason: fields[0]});
        } else handle.callback({type});
      }
    });
    return {
      watchDirectory(directory, options, callback) {
        if (closing)
          throw failure('The filesystem engine is closed', 'ERR_ENGINE_CLOSED');
        if (
          typeof directory !== 'string' ||
          !directory ||
          directory.includes('\0')
        )
          throw new TypeError(
            'Expected a nonempty directory path without null bytes',
          );
        if (!options || typeof options !== 'object' || Array.isArray(options))
          throw new TypeError('Expected directory watch options');
        if (
          options.recursive !== undefined &&
          typeof options.recursive !== 'boolean'
        )
          throw new TypeError('Expected recursive to be a boolean');
        if (options.guard !== undefined && typeof options.guard !== 'boolean')
          throw new TypeError('Expected guard to be a boolean');
        if (options.guard && options.recursive)
          throw new TypeError('A directory guard cannot be recursive');
        if (typeof callback !== 'function')
          throw new TypeError('Expected a directory watch callback');
        const id = ++nextId;
        const ready = Promise.withResolvers();
        // Cancellation may precede the caller observing the original promise.
        ready.promise.catch(() => {});
        const handle = {
          ready,
          closed: Promise.withResolvers(),
          callback,
          disposed: false,
        };
        handles.set(id, handle);
        native.watch(
          id,
          path.resolve(directory),
          options.recursive ?? false,
          options.guard ?? false,
        );
        return {
          ready: ready.promise,
          closed: handle.closed.promise,
          dispose() {
            if (handle.disposed) return;
            cancel(handle);
            native.unwatch(id);
          },
        };
      },
      close() {
        if (!closing) {
          closing = true;
          for (const handle of handles.values()) cancel(handle);
          native.close();
        }
        return closed.promise;
      },
    };
  },
});
