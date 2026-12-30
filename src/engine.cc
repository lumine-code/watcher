#include "engine.hh"
#include <algorithm>
#include <atomic>
#include <stdexcept>
#include <string_view>
#include <unordered_map>
#include <unordered_set>
#include <utility>

namespace lumine {
namespace {
constexpr size_t MAX_QUEUED_EVENTS = 8192;
constexpr size_t MAX_BATCH_EVENTS = 256;

bool setString(napi_env env, napi_value object, const char* key, std::string_view text) {
  napi_value value;
  return napi_create_string_utf8(env, text.data(), text.size(), &value) == napi_ok &&
         napi_set_named_property(env, object, key, value) == napi_ok;
}

bool deliver(napi_env env, napi_value receiver, napi_value fn, const Message& message) {
  // Keep the private call bounded. The wrapper builds the public objects in
  // one JS loop instead of crossing Node-API for every property and element.
  napi_value args[2 + 3 * MAX_BATCH_EVENTS];
  if (napi_create_double(env, static_cast<double>(message.id), &args[0]) != napi_ok ||
      napi_create_string_utf8(env, message.type.data(), message.type.size(), &args[1]) != napi_ok) return false;
  size_t count = 2;
  if (message.type == "changes") {
    if (message.events.size() > MAX_BATCH_EVENTS) return false;
    for (const auto& change : message.events) {
      if (napi_create_string_utf8(env, change.action.data(), change.action.size(), &args[count]) != napi_ok ||
          napi_create_string_utf8(env, change.path.data(), change.path.size(), &args[count + 1]) != napi_ok ||
          napi_get_boolean(env, change.contentChanged, &args[count + 2]) != napi_ok) return false;
      count += 3;
    }
  } else if (message.type == "invalidate") {
    if (napi_create_string_utf8(env, message.reason.data(), message.reason.size(), &args[count]) != napi_ok) return false;
    ++count;
  } else if (message.type == "error" || message.type == "engineError") {
    napi_value error;
    if (napi_create_object(env, &error) != napi_ok ||
        !setString(env, error, "message", message.message) ||
        !setString(env, error, "code", message.code) ||
        !setString(env, error, "path", message.path) ||
        !setString(env, error, "backend", backendName())) return false;
    args[count++] = error;
  }
  return napi_call_function(env, receiver, fn, count, args, nullptr) == napi_ok;
}

bool reportException(napi_env env) {
  // Node-API 8 can return napi_pending_exception during termination even
  // when there is no exception value to forward to uncaughtException.
  bool pending = false;
  napi_value error;
  return napi_is_exception_pending(env, &pending) == napi_ok && pending &&
         napi_get_and_clear_last_exception(env, &error) == napi_ok &&
         napi_fatal_exception(env, error) == napi_ok;
}
}

struct Engine::Delivery {
  struct Pending {
    struct Position { size_t batch, event; };
    size_t count = 0;
    size_t lastBatch = 0;
    // Index earlier paths in the current run of updates. The newest update
    // is already at the tail, so a single hot file needs no index entries.
    std::unordered_map<std::string, Position> earlier;
  };
  std::mutex mutex;
  std::deque<Message> messages;
  std::unordered_map<Id, Pending> pending;
  std::unordered_map<Id, size_t> queuedInvalidations;
  std::unordered_set<Id> queuedGuards;
  // Only the JS thread changes cancellation state, under mutex so the
  // producer can consult it too. It outlives individual delivery batches.
  std::unordered_set<Id> cancelled;
  bool closing = false;
  size_t queuedEvents = 0;
  bool scheduled = false;
  std::atomic<bool> discarded{false};

  bool suppressed(Id id) const {
    return closing || cancelled.count(id);
  }

  void clear() {
    messages.clear();
    pending.clear();
    queuedInvalidations.clear();
    queuedGuards.clear();
    queuedEvents = 0;
    scheduled = false;
  }

  void overflow() {
    // Disposing a source is constant time. Reclaim its undelivered batches
    // here only if they would otherwise cost another source its coverage.
    for (auto it = pending.begin(); it != pending.end();) {
      if (cancelled.count(it->first)) {
        queuedEvents -= it->second.count;
        it = pending.erase(it);
      } else ++it;
    }
    if (queuedEvents == MAX_QUEUED_EVENTS) invalidateBusiest();
    compact();
  }

  void invalidateBusiest() {
    // Reclaim at least half the queue from the busiest sources. A build
    // storm should not force unrelated files to rebind and reread.
    std::vector<std::pair<size_t, Id>> sizes;
    sizes.reserve(pending.size());
    for (const auto& [id, source] : pending) sizes.emplace_back(source.count, id);
    std::sort(sizes.rbegin(), sizes.rend());
    for (const auto& [count, id] : sizes) {
      pending.erase(id);
      queuedEvents -= count;
      if (queuedEvents <= MAX_QUEUED_EVENTS / 2) break;
    }
  }

  void compact() {
    // Compaction moves batches. Restart path coalescing for survivors
    // without dropping their queued events or carrying stale positions.
    for (auto& entry : pending) entry.second.earlier.clear();

    // Keep lifecycle order and replace each lost source at its first batch.
    // Rebuild surviving indices as we compact the deque.
    size_t out = 0;
    for (size_t i = 0; i < messages.size(); ++i) {
      auto& message = messages[i];
      if (message.type == "changes") {
        if (cancelled.count(message.id)) continue;
        auto found = pending.find(message.id);
        if (found != pending.end()) found->second.lastBatch = out;
        else if (queuedInvalidations.emplace(message.id, out).second)
          message = {"invalidate", message.id, {}, "queue-overflow"};
        else continue;
      } else if (message.type == "invalidate") queuedInvalidations.at(message.id) = out;
      if (out != i) messages[out] = std::move(message);
      ++out;
    }
    messages.resize(out);
  }

  bool mergeUpdate(Pending& source, const Event& event) {
    if (!source.count) return false;
    auto& batch = messages[source.lastBatch].events;
    auto& last = batch.back();
    if (last.action != "updated") return false;
    if (last.path == event.path) {
      last.contentChanged |= event.contentChanged;
      return true;
    }

    auto found = source.earlier.find(event.path);
    if (found != source.earlier.end()) {
      const auto& position = found->second;
      messages[position.batch].events[position.event].contentChanged |= event.contentChanged;
      return true;
    }
    source.earlier.emplace(last.path, Pending::Position{source.lastBatch, batch.size() - 1});
    return false;
  }

  void appendChanges(Id id, std::vector<Event>& events) {
    auto& source = pending[id];
    for (auto& event : events) {
      if (event.action == "updated") {
        if (mergeUpdate(source, event)) continue;
      } else if (!source.earlier.empty()) {
        // A rename or replacement can change the identity of an entire
        // subtree. Never carry an update hint across a membership change.
        source.earlier.clear();
      }
      if (queuedEvents == MAX_QUEUED_EVENTS) {
        overflow();
        // Erasing a different subscription leaves this reference valid.
        if (!pending.count(id)) return;
      }
      // New events stay in global delivery order, even across subscriptions.
      if (!source.count || source.lastBatch + 1 != messages.size() ||
          messages.back().events.size() == MAX_BATCH_EVENTS) {
        source.lastBatch = messages.size();
        messages.push_back({"changes", id});
      }
      messages.back().events.push_back(std::move(event));
      ++source.count;
      ++queuedEvents;
    }
  }

  static void callJs(napi_env env, napi_value fn, void* context, void*) {
    if (!env || !fn) return;
    auto& delivery = *static_cast<Delivery*>(context);
    std::deque<Message> batch;
    {
      std::lock_guard<std::mutex> lock(delivery.mutex);
      if (delivery.discarded) return;
      batch.swap(delivery.messages);
      delivery.clear();
    }

    napi_value receiver;
    if (napi_get_undefined(env, &receiver) != napi_ok) return;
    for (const auto& message : batch) {
      // An earlier callback in this very batch may dispose another watch.
      // Suppress it before allocating paths and event objects in V8.
      if (message.type == "closed") {
        std::lock_guard<std::mutex> lock(delivery.mutex);
        delivery.cancelled.erase(message.id);
      } else if (message.id && delivery.suppressed(message.id)) continue;
      // Check without allocating a JS object. Node can stop allowing JS before
      // cleanup hooks run, while the TSFN still supplies an env and callback.
      bool same;
      if (delivery.discarded || napi_strict_equals(env, fn, fn, &same) != napi_ok) return;
      // Release temporary handles after each callback, even when thousands
      // of events shared the same wakeup. JS may retain the objects it needs.
      napi_handle_scope scope;
      if (napi_open_handle_scope(env, &scope) != napi_ok) return;
      const bool ok = deliver(env, receiver, fn, message) || reportException(env);
      if (napi_close_handle_scope(env, scope) != napi_ok || !ok) return;
    }
  }
};

Engine::Engine(Napi::Env env, Napi::Function fn) : delivery(std::make_shared<Delivery>()) {
  // The TSFN can drain after the Engine has been destroyed. Its finalizer
  // keeps the queue alive independently, with no allocation per wakeup.
  auto retained = std::make_unique<std::shared_ptr<Delivery>>(delivery);
  auto finalize = [](napi_env, void* data, void*) { delete static_cast<std::shared_ptr<Delivery>*>(data); };
  auto name = Napi::String::New(env, "Lumine filesystem engine");
  if (napi_create_threadsafe_function(env, fn, nullptr, name, 1, 1, retained.get(), finalize,
                                      delivery.get(), Delivery::callJs, &callback) != napi_ok) {
    throw std::runtime_error("Cannot create filesystem engine callback");
  }
  retained.release();
  try { thread = std::thread([this] { run(); }); }
  catch (...) { releaseCallback(); throw; }
  std::unique_lock<std::mutex> lock(startupMutex);
  startupCondition.wait(lock, [this] { return started; });
  if (!startupError.empty()) { thread.join(); throw std::runtime_error(startupError); }
}
Engine::~Engine() { shutdown(true); }
bool Engine::cancelled(Id id) const {
  std::lock_guard<std::mutex> lock(delivery->mutex);
  return delivery->discarded || delivery->suppressed(id);
}
void Engine::enqueue(Command command) {
  if (command.type != Command::Watch) {
    std::lock_guard<std::mutex> lock(delivery->mutex);
    if (command.type == Command::Close) delivery->closing = true;
    else delivery->cancelled.insert(command.source.id);
  }
  // Wakeup handles are owned by the platform. Keep the final platform release
  // mutually exclusive with a producer queuing work and waking its thread.
  std::lock_guard<std::mutex> lock(commandsMutex);
  if (!platform || delivery->discarded) return;
  if (command.type == Command::Close && closeQueued) return;
  commands.push_back(std::move(command));
  if (commands.back().type == Command::Close) closeQueued = true;
  // The owner swaps the entire deque under this lock on every wakeup.
  if (commands.size() == 1) platform->wake();
}
void Engine::shutdown(bool discard) {
  if (discard) {
    bool wasDiscarded;
    {
      std::lock_guard<std::mutex> lock(delivery->mutex);
      wasDiscarded = delivery->discarded.exchange(true);
      delivery->clear();
    }
    if (!wasDiscarded) {
      std::lock_guard<std::mutex> lock(commandsMutex);
      commands.clear();
      if (platform) platform->wake();
    }
  } else if (thread.joinable()) enqueue({Command::Close, {0, "", false}});
  if (thread.joinable()) thread.join();
}
void Engine::releaseCallback() {
  // A release is the producer's final operation on the handle.
  if (callback) napi_release_threadsafe_function(std::exchange(callback, nullptr), napi_tsfn_release);
}
void Engine::run() {
  try { platform = createPlatform(*this); }
  catch (const std::exception& error) { startupError = error.what(); }
  { std::lock_guard<std::mutex> lock(startupMutex); started = true; }
  startupCondition.notify_one();
  if (!startupError.empty()) { releaseCallback(); return; }
  bool stopping = false;
  try {
    while (true) {
      std::deque<Command> batch;
      { std::lock_guard<std::mutex> lock(commandsMutex); batch.swap(commands); }
      for (const auto& command : batch) {
        if (delivery->discarded) break;
        if (command.type == Command::Close) { stopping = true; platform->removeAll(); }
        else if (command.type == Command::Unwatch) platform->remove(command.source.id);
        else if (stopping) {
          error(command.source, "The filesystem engine is closed", "ERR_ENGINE_CLOSED");
          closed(command.source.id);
        } else if (!cancelled(command.source.id)) {
          // A skipped watch is acknowledged by the queued unwatch (even
          // for an absent source) or by engineClosed during bulk shutdown.
          try { platform->add(command.source); }
          catch (const fs::filesystem_error& failure) {
            auto code = failure.code();
            error(command.source, failure.what(), code == std::errc::no_such_file_or_directory ? "ENOENT" : code == std::errc::not_a_directory ? "ENOTDIR" : code == std::errc::permission_denied ? "EACCES" : "ERR_WATCH_START");
            platform->remove(command.source.id);
          } catch (const std::exception& failure) {
            error(command.source, failure.what(), "ERR_WATCH_START");
            platform->remove(command.source.id);
          }
        }
      }
      if (delivery->discarded && !stopping) {
        stopping = true;
        platform->removeAll();
      }
      if (stopping && platform->empty()) break;
      platform->pump();
    }
  } catch (const std::exception& failure) {
    emit({"engineError", 0, {}, "", failure.what(), "ERR_WATCH_ENGINE", ""});
    platform->removeAll();
    while (!platform->empty()) platform->pump();
  }
  {
    std::lock_guard<std::mutex> lock(commandsMutex);
    commands.clear();
    platform.reset();
  }
  emit({"engineClosed"});
  releaseCallback();
}
void Engine::emit(Message message) {
  auto& queue = *delivery;
  std::lock_guard<std::mutex> lock(queue.mutex);
  if (queue.discarded) return;
  if (message.id && message.type != "closed" && queue.suppressed(message.id)) return;
  // Once a source is invalid, more activity adds no information until JS has
  // consumed the invalidation and started reconciliation. This also bounds a
  // sustained stream of kernel-overflow notifications while JS is stalled.
  if (message.type == "invalidate") {
    auto [found, inserted] = queue.queuedInvalidations.emplace(message.id, queue.messages.size());
    if (!inserted) {
      // Queue pressure is recoverable. A later loss of native coverage can
      // close the watch, so the single notification must explain that loss.
      if (message.reason == "root-changed" || message.reason == "directory-watch-lost" ||
          message.reason == "native-overflow")
        queue.messages[found->second].reason = std::move(message.reason);
      return;
    }
  } else if ((message.type == "changes" || message.type == "guard") &&
             queue.queuedInvalidations.count(message.id)) return;
  if (message.type == "guard" && queue.queuedGuards.count(message.id)) return;
  if (message.type == "changes") {
    queue.appendChanges(message.id, message.events);
  } else {
    if (message.type == "guard") queue.queuedGuards.insert(message.id);
    queue.messages.push_back(std::move(message));
  }

  if (queue.scheduled) return;
  const auto status = napi_call_threadsafe_function(callback, nullptr, napi_tsfn_nonblocking);
  if (status == napi_ok || status == napi_queue_full) {
    // A full TSFN already has a wakeup that will drain this queue.
    queue.scheduled = true;
  } else {
    // napi_closing consumes the producer's participation. No release follows.
    if (status == napi_closing) callback = nullptr;
    queue.discarded = true;
    queue.clear();
  }
}
void Engine::ready(Id id) { emit({"ready", id}); }
void Engine::closed(Id id) { emit({"closed", id}); }
void Engine::changes(Id id, std::vector<Event> events) { if (!events.empty()) emit({"changes", id, std::move(events)}); }
void Engine::invalidate(Id id, std::string reason) { emit({"invalidate", id, {}, std::move(reason)}); }
void Engine::error(const Source& source, std::string message, std::string code) { emit({"error", source.id, {}, "", std::move(message), std::move(code), source.path}); }

class NativeEngine : public Napi::ObjectWrap<NativeEngine> {
public:
  static Napi::Function define(Napi::Env env) {
    return DefineClass(env, "NativeEngine", {InstanceMethod("watch", &NativeEngine::watch), InstanceMethod("unwatch", &NativeEngine::unwatch), InstanceMethod("close", &NativeEngine::close), InstanceMethod("release", &NativeEngine::release)});
  }
  explicit NativeEngine(const Napi::CallbackInfo& info) : Napi::ObjectWrap<NativeEngine>(info) {
    if (info.Length() != 1 || !info[0].IsFunction()) throw Napi::TypeError::New(info.Env(), "Expected a callback");
    try {
      engine = std::make_unique<Engine>(info.Env(), info[0].As<Napi::Function>());
      Ref();
      if (napi_add_env_cleanup_hook(info.Env(), cleanup, this) != napi_ok) {
        throw std::runtime_error("Cannot register filesystem engine cleanup");
      }
      cleanupRegistered = true;
    }
    catch (const std::exception& failure) {
      auto error = Napi::Error::New(info.Env(), failure.what());
      error.Value().Set("code", "ERR_WATCH_ENGINE");
      throw error;
    }
  }
  ~NativeEngine() override { if (cleanupRegistered) napi_remove_env_cleanup_hook(Env(), cleanup, this); }
private:
  std::unique_ptr<Engine> engine;
  bool cleanupRegistered = false;
  bool released = false;
  static void cleanup(void* data) {
    auto self = static_cast<NativeEngine*>(data);
    self->cleanupRegistered = false;
    self->engine->shutdown(true);
  }
  void watch(const Napi::CallbackInfo& info) {
    if (info.Length() != 4 || !info[0].IsNumber() || !info[1].IsString() || !info[2].IsBoolean() || !info[3].IsBoolean()) throw Napi::TypeError::New(info.Env(), "Expected an id, path, recursive flag and guard flag");
    engine->enqueue({Command::Watch, {static_cast<Id>(info[0].As<Napi::Number>().Int64Value()), info[1].As<Napi::String>().Utf8Value(), info[2].As<Napi::Boolean>().Value(), info[3].As<Napi::Boolean>().Value()}});
  }
  void unwatch(const Napi::CallbackInfo& info) {
    if (info.Length() != 1 || !info[0].IsNumber()) throw Napi::TypeError::New(info.Env(), "Expected an id");
    engine->enqueue({Command::Unwatch, {static_cast<Id>(info[0].As<Napi::Number>().Int64Value()), "", false}});
  }
  void close(const Napi::CallbackInfo&) { engine->enqueue({Command::Close, {0, "", false}}); }
  void release(const Napi::CallbackInfo&) {
    if (released) return;
    engine->shutdown();
    released = true;
    Unref();
  }
};
Napi::Object Init(Napi::Env env, Napi::Object exports) { exports.Set("NativeEngine", NativeEngine::define(env)); return exports; }
NODE_API_MODULE(watcher, Init)
}
