#include <CoreServices/CoreServices.h>
#include <fcntl.h>
#include <unistd.h>
#include <sys/stat.h>
#include <sys/event.h>
#include "engine.hh"
#include <set>

namespace lumine {
class MacOS : public Platform {
  struct GuardNode {
    std::string path;
    int fd = -1;
    uintptr_t token = 0;
    uint32_t mask = 0;
    dev_t device = 0;
    ino_t inode = 0;
    std::map<Id, bool> owners;
    ~GuardNode() { if (fd >= 0) close(fd); }
  };
  struct Subscription {
    MacOS* owner;
    Source source;
    fs::path canonical;
    // Keep descendants contiguous so removing a subtree never scans the
    // metadata for every unrelated entry in the project.
    std::map<std::string, struct stat> seen;
    FSEventStreamRef stream = nullptr;
    std::vector<std::shared_ptr<GuardNode>> guardNodes;
  };
  CFRunLoopRef loop;
  CFRunLoopSourceRef wakeSource;
  int guardQueue = -1;
  CFFileDescriptorRef guardDescriptor = nullptr;
  CFRunLoopSourceRef guardRunSource = nullptr;
  uintptr_t nextGuardToken = 0;
  std::map<std::string, std::shared_ptr<GuardNode>> guardPaths;
  std::map<int, std::shared_ptr<GuardNode>> guardFds;
  std::map<Id, std::unique_ptr<Subscription>> sources;
  std::set<Id> pendingClose;
public:
  explicit MacOS(Engine& engine) : Platform(engine), loop(CFRunLoopGetCurrent()) {
    CFRetain(loop);
    CFRunLoopSourceContext context{};
    context.perform = [](void*) {};
    wakeSource = CFRunLoopSourceCreate(nullptr, 0, &context);
    CFRunLoopAddSource(loop, wakeSource, kCFRunLoopDefaultMode);
  }
  ~MacOS() override {
    clearGuardQueue();
    CFRunLoopSourceInvalidate(wakeSource); CFRelease(wakeSource); CFRelease(loop);
  }
  void add(const Source& source) override {
    auto canonical = fs::canonical(fs::u8path(source.path));
    if (!fs::is_directory(canonical)) throw fs::filesystem_error("Expected a directory", canonical, std::make_error_code(std::errc::not_a_directory));
    auto sub = std::make_unique<Subscription>();
    sub->owner = this; sub->source = source; sub->canonical = canonical;
    if (source.guard) {
      sources.emplace(source.id, std::move(sub));
      addGuard(*sources.at(source.id));
      engine.ready(source.id);
      return;
    }
    auto root = CFStringCreateWithCString(nullptr, utf8(canonical).c_str(), kCFStringEncodingUTF8);
    const void* values[]{root};
    auto paths = CFArrayCreate(nullptr, values, 1, &kCFTypeArrayCallBacks);
    FSEventStreamContext context{0, sub.get(), nullptr, nullptr, nullptr};
    sub->stream = FSEventStreamCreate(nullptr, [](ConstFSEventStreamRef, void* context, size_t count, void* paths, const FSEventStreamEventFlags flags[], const FSEventStreamEventId[]) {
      auto sub = static_cast<Subscription*>(context);
      try { sub->owner->process(*sub, count, static_cast<char**>(paths), flags); }
      catch (const std::exception& error) {
        sub->owner->engine.error(sub->source, error.what(), "ERR_WATCH_READ");
        sub->owner->pendingClose.insert(sub->source.id);
      }
    }, &context, paths, kFSEventStreamEventIdSinceNow, 0.02, kFSEventStreamCreateFlagFileEvents | kFSEventStreamCreateFlagWatchRoot | kFSEventStreamCreateFlagNoDefer);
    CFRelease(paths); CFRelease(root);
    if (!sub->stream) throw std::runtime_error("Cannot create FSEvents stream");
    FSEventStreamScheduleWithRunLoop(sub->stream, loop, kCFRunLoopDefaultMode);
    if (!FSEventStreamStart(sub->stream)) {
      FSEventStreamInvalidate(sub->stream); FSEventStreamRelease(sub->stream);
      throw std::runtime_error("Cannot start FSEvents stream");
    }
    sources.emplace(source.id, std::move(sub));
    if (!source.recursive) {
      auto& state = *sources.at(source.id);
      // Shallow sources back fixed files. Seed immediate metadata while the
      // stream is armed so delayed pre-subscription ItemModified flags can be
      // distinguished from a later write restoring the same size and mtime.
      // Recursive project streams never crawl their tree for this metadata.
      size_t visited = 0;
      for (const auto& entry : fs::directory_iterator(canonical)) {
        // The stream is held by sources until the pending unwatch or close.
        if (visited++ % 256 == 0 && engine.cancelled(source.id)) return;
        struct stat status{};
        if (lstat(entry.path().c_str(), &status) == 0) {
          state.seen.emplace(utf8(fs::u8path(source.path) / entry.path().filename()), status);
        } else if (errno != ENOENT) throw fs::filesystem_error("Cannot inspect initial directory entry", entry.path(), std::error_code(errno, std::generic_category()));
      }
    }
    engine.ready(source.id);
  }
  void remove(Id id) override {
    auto found = sources.find(id);
    if (found != sources.end()) {
      bool wasGuard = found->second->source.guard;
      // Source storage outlives its stream. Stop, unschedule and invalidate on
      // the runloop owner before releasing the raw callback context.
      auto stream = found->second->stream;
      if (stream) {
        FSEventStreamStop(stream);
        FSEventStreamUnscheduleFromRunLoop(stream, loop, kCFRunLoopDefaultMode);
        FSEventStreamInvalidate(stream); FSEventStreamRelease(stream);
      }
      for (const auto& node : found->second->guardNodes) releaseGuardNode(node, id);
      sources.erase(found);
      // The CF descriptor is one-shot. Retire its notification state along
      // with the last vnode registration before this queue is reused.
      if (guardFds.empty()) clearGuardQueue();
      else if (wasGuard) rearmGuardQueue();
    }
    pendingClose.erase(id);
    engine.closed(id);
  }
  void removeAll() override { while (!sources.empty()) remove(sources.begin()->first); }
  bool empty() const override { return sources.empty(); }
  void pump() override {
    // The wake source keeps an otherwise empty runloop asleep until a command
    // wakes it; there is no polling interval or permanent idle CPU wakeup.
    CFRunLoopRunInMode(kCFRunLoopDefaultMode, 3600, true);
    auto closing = pendingClose;
    for (auto id : closing) remove(id);
  }
  void wake() override {
    CFRunLoopSourceSignal(wakeSource);
    CFRunLoopWakeUp(loop);
  }
private:
  void rearmGuardQueue() {
    // Deleting a queued vnode may clear readability before the one-shot CF
    // callback arrives. Refresh that registration after topology changes.
    CFFileDescriptorDisableCallBacks(guardDescriptor, kCFFileDescriptorReadCallBack);
    CFFileDescriptorEnableCallBacks(guardDescriptor, kCFFileDescriptorReadCallBack);
  }

  void clearGuardQueue() {
    if (guardRunSource) {
      CFRunLoopRemoveSource(loop, guardRunSource, kCFRunLoopDefaultMode);
      CFRelease(guardRunSource);
      guardRunSource = nullptr;
    }
    if (guardDescriptor) {
      CFFileDescriptorInvalidate(guardDescriptor);
      CFRelease(guardDescriptor);
      guardDescriptor = nullptr;
    }
    if (guardQueue >= 0) { close(guardQueue); guardQueue = -1; }
  }

  void ensureGuardQueue() {
    if (guardQueue >= 0) return;
    guardQueue = kqueue();
    if (guardQueue < 0) throw std::system_error(errno, std::generic_category(), "Cannot open vnode guard queue");
    if (fcntl(guardQueue, F_SETFD, FD_CLOEXEC) < 0) {
      int error = errno;
      clearGuardQueue();
      throw std::system_error(error, std::generic_category(), "Cannot configure vnode guard queue");
    }
    CFFileDescriptorContext context{0, this, nullptr, nullptr, nullptr};
    guardDescriptor = CFFileDescriptorCreate(nullptr, guardQueue, false, [](CFFileDescriptorRef descriptor, CFOptionFlags, void* context) {
      auto self = static_cast<MacOS*>(context);
      try { self->drainGuards(); }
      catch (const std::exception& error) {
        for (const auto& pair : self->sources) {
          if (!pair.second->source.guard) continue;
          self->engine.error(pair.second->source, error.what(), "ERR_WATCH_GUARD");
          self->pendingClose.insert(pair.first);
        }
      }
      // CFFileDescriptor disables callbacks when firing; re-enable after the
      // bounded nonblocking kevent drain, always on the engine's owner thread.
      CFFileDescriptorEnableCallBacks(descriptor, kCFFileDescriptorReadCallBack);
    }, &context);
    if (!guardDescriptor) { clearGuardQueue(); throw std::bad_alloc(); }
    guardRunSource = CFFileDescriptorCreateRunLoopSource(nullptr, guardDescriptor, 0);
    if (!guardRunSource) { clearGuardQueue(); throw std::bad_alloc(); }
    CFRunLoopAddSource(loop, guardRunSource, kCFRunLoopDefaultMode);
    CFFileDescriptorEnableCallBacks(guardDescriptor, kCFFileDescriptorReadCallBack);
  }

  void configureGuardNode(const std::shared_ptr<GuardNode>& node) {
    uint32_t mask = NOTE_DELETE | NOTE_RENAME | NOTE_REVOKE;
    for (const auto& owner : node->owners) if (owner.second) { mask |= NOTE_WRITE | NOTE_LINK; break; }
    if ((node->mask & mask) == mask) return;
    mask |= node->mask;
    struct kevent change;
    EV_SET(&change, node->fd, EVFILT_VNODE, EV_ADD | EV_CLEAR, mask, 0, reinterpret_cast<void*>(node->token));
    if (kevent(guardQueue, &change, 1, nullptr, 0, nullptr) < 0) throw fs::filesystem_error("Cannot arm directory guard", fs::u8path(node->path), std::error_code(errno, std::generic_category()));
    node->mask = mask;
  }

  void addGuard(Subscription& sub) {
    ensureGuardQueue();
    // NOTE_WRITE on a directory is immediate membership activity, not writes
    // to descendant contents. Ancestors only need relocation/unmount signals;
    // shared vnode descriptors keep a guard for '/' cheap and non-recursive.
    std::vector<fs::path> paths;
    auto current = sub.canonical;
    while (true) {
      paths.push_back(current);
      auto parent = current.parent_path();
      if (parent == current) break;
      current = parent;
    }
    for (auto it = paths.rbegin(); it != paths.rend(); ++it) {
      auto key = utf8(*it);
      struct stat status{};
      if (stat(it->c_str(), &status) < 0) throw fs::filesystem_error("Cannot inspect guard directory", *it, std::error_code(errno, std::generic_category()));
      std::shared_ptr<GuardNode> node;
      auto found = guardPaths.find(key);
      if (found != guardPaths.end() && found->second->device == status.st_dev && found->second->inode == status.st_ino) node = found->second;
      if (!node) {
        node = std::make_shared<GuardNode>();
        node->path = key;
        node->fd = open(it->c_str(), O_EVTONLY | O_DIRECTORY | O_CLOEXEC);
        if (node->fd < 0) throw fs::filesystem_error("Cannot open guard directory", *it, std::error_code(errno, std::generic_category()));
        if (fstat(node->fd, &status) < 0) throw fs::filesystem_error("Cannot inspect guard descriptor", *it, std::error_code(errno, std::generic_category()));
        node->device = status.st_dev; node->inode = status.st_ino;
        node->token = ++nextGuardToken;
        guardPaths[key] = node;
        guardFds[node->fd] = node;
      }
      sub.guardNodes.push_back(node);
      node->owners[sub.source.id] = *it == sub.canonical;
      configureGuardNode(node);
    }
    rearmGuardQueue();
  }

  void releaseGuardNode(const std::shared_ptr<GuardNode>& node, Id id) {
    node->owners.erase(id);
    if (!node->owners.empty()) {
      // Keep existing registration intact for other owners. Any membership
      // hints left in its mask are ignored when no remaining owner needs them.
      return;
    }
    struct kevent change;
    EV_SET(&change, node->fd, EVFILT_VNODE, EV_DELETE, 0, 0, nullptr);
    kevent(guardQueue, &change, 1, nullptr, 0, nullptr);
    guardFds.erase(node->fd);
    auto found = guardPaths.find(node->path);
    if (found != guardPaths.end() && found->second == node) guardPaths.erase(found);
    // Closing the last fd removes any queued vnode event. Event tokens also
    // reject stale deliveries if the OS later reuses the descriptor number.
    close(node->fd);
    node->fd = -1;
  }

  void drainGuards() {
    struct kevent events[64];
    const struct timespec immediate{};
    for (unsigned batch = 0; batch < 16; ++batch) {
      int count = kevent(guardQueue, nullptr, 0, events, 64, &immediate);
      if (count < 0) { if (errno == EINTR) continue; throw std::system_error(errno, std::generic_category(), "Cannot read vnode guard queue"); }
      if (!count) return;
      for (int i = 0; i < count; ++i) {
        auto found = guardFds.find(static_cast<int>(events[i].ident));
        if (found == guardFds.end() || reinterpret_cast<uintptr_t>(events[i].udata) != found->second->token) continue;
        auto node = found->second;
        for (const auto& owner : node->owners) {
          if (events[i].flags & EV_ERROR) {
            engine.error(sources.at(owner.first)->source, std::system_category().message(static_cast<int>(events[i].data)), "ERR_WATCH_GUARD");
            pendingClose.insert(owner.first);
          } else if (events[i].fflags & (NOTE_DELETE | NOTE_RENAME | NOTE_REVOKE)) {
            engine.invalidate(owner.first, "root-changed");
            pendingClose.insert(owner.first);
          } else if (owner.second && (events[i].fflags & (NOTE_WRITE | NOTE_LINK))) engine.emit({"guard", owner.first});
        }
      }
    }
  }

  static bool existsAtSpelling(const fs::path& path, const struct stat& status) {
    // Both spellings can resolve to the same FIFO after a case-only rename.
    // Read the stored directory entry without opening the pipe.
    if (S_ISFIFO(status.st_mode)) {
      const auto name = path.filename();
      std::error_code error;
      for (fs::directory_iterator entry(path.parent_path(), error), end;
           !error && entry != end; entry.increment(error)) {
        if (entry->path().filename() == name) return true;
      }
      // An unreadable parent cannot disprove the successful lstat.
      return static_cast<bool>(error);
    }

    // The entry can be replaced by a FIFO after lstat.
    int fd = open(path.c_str(), O_EVTONLY | O_SYMLINK | O_NONBLOCK);
    if (fd < 0) return true;
    char actual[PATH_MAX];
    int result = fcntl(fd, F_GETPATH, actual);
    close(fd);
    return result != 0 || path == fs::path(actual);
  }

  void process(Subscription& sub, size_t count, char** paths, const FSEventStreamEventFlags flags[]) {
    std::vector<Event> events;
    for (size_t i = 0; i < count; ++i) {
      if (i % 256 == 0 && engine.cancelled(sub.source.id)) return;
      // Loss/root flags precede shallow filtering: dropped events may name '/'.
      if (flags[i] & (kFSEventStreamEventFlagRootChanged | kFSEventStreamEventFlagUnmount)) {
        engine.invalidate(sub.source.id, "root-changed"); pendingClose.insert(sub.source.id); return;
      }
      if (flags[i] & (kFSEventStreamEventFlagMustScanSubDirs | kFSEventStreamEventFlagUserDropped | kFSEventStreamEventFlagKernelDropped | kFSEventStreamEventFlagEventIdsWrapped)) {
        engine.invalidate(sub.source.id, "native-overflow"); continue;
      }
      auto path = fs::u8path(paths[i]);
      auto relative = path.lexically_relative(sub.canonical);
      if (relative.empty() || *relative.begin() == "..") continue;
      if (!sub.source.recursive && path != sub.canonical && path.parent_path() != sub.canonical) continue;
      auto lexical = utf8((fs::u8path(sub.source.path) / relative).lexically_normal());
      bool created = flags[i] & kFSEventStreamEventFlagItemCreated;
      bool removed = flags[i] & kFSEventStreamEventFlagItemRemoved;
      bool renamed = flags[i] & kFSEventStreamEventFlagItemRenamed;
      auto previous = sub.seen.find(lexical);
      struct stat current{};
      bool inspected = lstat(path.c_str(), &current) == 0;
      std::string action = "updated";
      if ((created && removed) || renamed) {
        bool exists = inspected && (!renamed || existsAtSpelling(path, current));
        action = !exists ? "deleted" : previous != sub.seen.end() ? "updated" : "created";
      } else if (created) action = previous != sub.seen.end() ? "updated" : "created";
      else if (removed) action = "deleted";
      bool contentChanged = action == "updated" && (flags[i] & kFSEventStreamEventFlagItemModified);
      if (contentChanged && inspected && previous != sub.seen.end()) {
        const auto& old = previous->second;
        bool sameContentStamp = current.st_dev == old.st_dev && current.st_ino == old.st_ino && current.st_size == old.st_size && current.st_mtimespec.tv_sec == old.st_mtimespec.tv_sec && current.st_mtimespec.tv_nsec == old.st_mtimespec.tv_nsec;
        bool statusTimeChanged = current.st_ctimespec.tv_sec != old.st_ctimespec.tv_sec || current.st_ctimespec.tv_nsec != old.st_ctimespec.tv_nsec;
        // A read can change atime while leaving a retained ItemModified flag.
        // Stable content metadata and ctime suppress that read-only hint. A
        // changed ctime remains ambiguous: writes restoring size/mtime can be
        // coalesced with chmod or atime changes, so preserve their content hint.
        if (sameContentStamp && !statusTimeChanged) contentChanged = false;
      }
      // FSEvents can retain ItemCreated on a later write notification. Keep
      // only live entry metadata needed to disambiguate subsequent activity.
      if (action == "deleted") {
        bool directory = (flags[i] & kFSEventStreamEventFlagItemIsDir) || (previous != sub.seen.end() && S_ISDIR(previous->second.st_mode));
        if (previous != sub.seen.end()) sub.seen.erase(previous);
        if (directory) {
          auto prefix = lexical;
          if (prefix.back() != '/') prefix += '/';
          auto it = sub.seen.lower_bound(prefix);
          while (it != sub.seen.end() && it->first.compare(0, prefix.size(), prefix) == 0)
            it = sub.seen.erase(it);
        }
      } else if (inspected) {
        if (previous != sub.seen.end()) previous->second = current;
        else sub.seen.emplace(lexical, current);
      }
      events.push_back({std::move(action), std::move(lexical), contentChanged});
    }
    engine.changes(sub.source.id, std::move(events));
  }
};
std::unique_ptr<Platform> createPlatform(Engine& engine) { return std::make_unique<MacOS>(engine); }
const char* backendName() { return "fs-events"; }
}
