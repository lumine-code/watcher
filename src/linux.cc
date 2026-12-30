#include "engine.hh"
#include <sys/inotify.h>
#include <unistd.h>
#include <poll.h>
#include <fcntl.h>
#include <cerrno>
#include <set>
#include <stdexcept>

namespace lumine {
constexpr uint32_t MASK = IN_ATTRIB | IN_CREATE | IN_DELETE | IN_DELETE_SELF | IN_MODIFY | IN_MOVE_SELF | IN_MOVED_FROM | IN_MOVED_TO | IN_ONLYDIR | IN_EXCL_UNLINK;
class Linux : public Platform {
  struct Subscription {
    Source source;
    std::map<int, std::string> paths;
    int rootWatch = -1;
  };
  int descriptor = -1, pipe[2]{-1, -1};
  std::map<Id, Subscription> sources;
  std::map<int, std::set<Id>> owners;
  std::set<int> retired;
  std::set<Id> replacements;
public:
  explicit Linux(Engine& engine) : Platform(engine) {
    if (pipe2(pipe, O_CLOEXEC | O_NONBLOCK) < 0) throw std::system_error(errno, std::generic_category(), "Cannot open wake pipe");
    descriptor = inotify_init1(IN_NONBLOCK | IN_CLOEXEC);
    if (descriptor < 0) {
      const int failure = errno;
      close(pipe[0]);
      close(pipe[1]);
      if (failure == EMFILE)
        throw std::runtime_error(
          "inotify_init1 failed (EMFILE): the inotify instance limit (fs.inotify.max_user_instances) "
          "or the process file descriptor limit (RLIMIT_NOFILE) was reached");
      throw std::system_error(failure, std::generic_category(), "Cannot open inotify");
    }
  }
  ~Linux() override { close(descriptor); close(pipe[0]); close(pipe[1]); }
  void add(const Source& source) override {
    auto& sub = sources.emplace(source.id, Subscription{source, {}}).first->second;
    sub.rootWatch = attach(sub, fs::u8path(source.path), false);
    engine.ready(source.id);
  }
  void remove(Id id) override {
    auto found = sources.find(id);
    if (found != sources.end()) {
      auto paths = std::move(found->second.paths);
      sources.erase(found);
      for (const auto& item : paths) detach(id, item.first);
    }
    engine.closed(id);
  }
  void removeAll() override { while (!sources.empty()) remove(sources.begin()->first); }
  bool empty() const override { return sources.empty(); }
  void wake() override {
    char byte = 0;
    ssize_t written;
    do { written = write(pipe[1], &byte, 1); } while (written < 0 && errno == EINTR);
    // EAGAIN means the pipe already contains a wakeup.
  }
  void pump() override {
    pollfd fds[2]{{pipe[0], POLLIN, 0}, {descriptor, POLLIN, 0}};
    int result;
    do { result = poll(fds, 2, -1); } while (result < 0 && errno == EINTR);
    if (result < 0) throw std::system_error(errno, std::generic_category(), "Cannot poll inotify");
    if (fds[0].revents) { char bytes[256]; while (read(pipe[0], bytes, sizeof(bytes)) > 0) {} }
    if (fds[1].revents) {
      drain();
      for (auto id : replacements) reconcileReplacement(id);
      replacements.clear();
    }
  }
private:
  static bool pathDisappeared(const std::error_code& error) {
    return error == std::errc::no_such_file_or_directory || error == std::errc::not_a_directory;
  }
  int attach(Subscription& sub, const fs::path& root, bool notify, std::set<int>* stale = nullptr) {
    // Arm each directory before enumerating it. Moved-in populated trees use
    // exactly the same traversal, closing the old descendant coverage hole.
    const auto sourcePath = fs::u8path(sub.source.path);
    std::vector<fs::path> pending{root};
    std::vector<Event> discovered;
    int rootWatch = -1;
    size_t visited = 0;
    while (!pending.empty()) {
      // An unwatch can arrive while a cold tree or a moved-in subtree is
      // being enumerated. The owner will detach any partial coverage.
      if (engine.cancelled(sub.source.id)) return rootWatch;
      auto path = std::move(pending.back()); pending.pop_back();
      // An explicit root may resolve through a symlink. Traversed descendants
      // must remain directories even if replaced by a symlink during startup.
      const bool sourceRoot = path == sourcePath;
      auto mask = MASK | (sourceRoot ? 0 : IN_DONT_FOLLOW);
      int wd = inotify_add_watch(descriptor, path.c_str(), mask);
      if (wd < 0) {
        std::error_code error(errno, std::generic_category());
        if ((!sourceRoot || stale) && pathDisappeared(error)) continue;
        if (error == std::errc::no_space_on_device)
          throw std::runtime_error(
            "inotify_add_watch failed for '" + utf8(path) +
            "' (ENOSPC): the inotify watch limit (fs.inotify.max_user_watches) was reached "
            "or the kernel could not allocate a watch");
        throw fs::filesystem_error("Cannot watch directory", path, error);
      }
      sub.paths[wd] = utf8(path); owners[wd].insert(sub.source.id);
      if (stale) stale->erase(wd);
      if (path == root) rootWatch = wd;
      if (sourceRoot && sub.rootWatch >= 0 && wd != sub.rootWatch) return wd;
      if (!sub.source.recursive) continue;
      std::error_code error;
      fs::directory_iterator iterator(path, error);
      if (error) {
        if (pathDisappeared(error)) continue;
        throw fs::filesystem_error("Cannot enumerate directory", path, error);
      }
      for (const fs::directory_iterator end; iterator != end; iterator.increment(error)) {
        if (++visited % 256 == 0 && engine.cancelled(sub.source.id)) return rootWatch;
        const auto& entry = *iterator;
        auto status = entry.symlink_status(error);
        if (error) {
          if (pathDisappeared(error)) continue;
          throw fs::filesystem_error("Cannot inspect directory entry", entry.path(), error);
        }
        if (notify) discovered.push_back({"created", utf8(entry.path())});
        if (fs::is_directory(status)) pending.push_back(entry.path());
        if (discovered.size() >= 256) { engine.changes(sub.source.id, std::move(discovered)); discovered.clear(); }
      }
      if (error && !pathDisappeared(error))
        throw fs::filesystem_error("Cannot enumerate directory", path, error);
    }
    engine.changes(sub.source.id, std::move(discovered));
    return rootWatch;
  }
  void reconcileBranch(Subscription& sub, const std::string& path, uint32_t mask) {
    std::set<int> stale;
    const auto prefix = path + '/';
    for (const auto& item : sub.paths) {
      if (item.second == path || item.second.compare(0, prefix.size(), prefix) == 0)
        stale.insert(item.first);
    }

    // An exchange populates both names before either pair of move events is
    // queued. Keep the watches for the directories now found at this name.
    const auto directory = fs::u8path(path);
    bool occupied = attach(sub, directory, (mask & IN_MOVED_TO) != 0, &stale) >= 0;
    if (stale.empty() || engine.cancelled(sub.source.id)) return;

    // RENAME_EXCHANGE can replace a directory with a file or a symlink.
    if (!occupied && (mask & (IN_DELETE | IN_MOVED_FROM))) {
      std::error_code error;
      occupied = fs::exists(fs::symlink_status(directory, error));
    }
    if (occupied) replacements.insert(sub.source.id);
    for (auto wd : stale) detach(sub.source.id, wd);
  }
  void reconcileReplacement(Id id) {
    auto found = sources.find(id);
    if (found == sources.end()) return;
    auto& sub = found->second;
    std::set<int> stale;
    for (const auto& item : sub.paths) stale.insert(item.first);
    try {
      // Move pairs can span pumps. Arm the whole source before notifying
      // clients, even if the remaining endpoints have yet to be processed.
      const auto rootWatch = attach(sub, fs::u8path(sub.source.path), false, &stale);
      if (engine.cancelled(id)) return;
      if (rootWatch != sub.rootWatch) {
        engine.invalidate(id, "root-changed");
        remove(id);
        return;
      }
      for (auto wd : stale) detach(id, wd);
      // Files under the previous occupants may never get individual deletions.
      engine.invalidate(id, "directory-replaced");
    } catch (const std::runtime_error& error) {
      engine.error(sub.source, error.what(), "ERR_WATCH_COVERAGE");
      remove(id);
    }
  }
  void detach(Id id, int wd) {
    auto found = owners.find(wd);
    if (found == owners.end()) return;
    found->second.erase(id);
    auto source = sources.find(id);
    if (source != sources.end()) source->second.paths.erase(wd);
    if (found->second.empty()) {
      if (inotify_rm_watch(descriptor, wd) == 0) retired.insert(wd);
      owners.erase(found);
    }
  }
  void drain() {
    alignas(inotify_event) char buffer[64 * 1024];
    // A continuously busy descriptor must yield to close/unwatch commands.
    // Read at most 1 MiB per pump; remaining events keep the fd readable.
    for (unsigned batch = 0; batch < 16; ++batch) {
      ssize_t size;
      do { size = read(descriptor, buffer, sizeof(buffer)); } while (size < 0 && errno == EINTR);
      if (size < 0) { if (errno == EAGAIN) return; throw std::system_error(errno, std::generic_category(), "Cannot read inotify"); }
      if (!size) return;
      for (ssize_t offset = 0; offset < size;) {
        auto event = reinterpret_cast<inotify_event*>(buffer + offset);
        if (size - offset < static_cast<ssize_t>(sizeof(inotify_event)) || event->len > size - offset - sizeof(inotify_event)) throw std::runtime_error("Invalid inotify event length");
        offset += sizeof(inotify_event) + event->len;
        if (event->mask & IN_Q_OVERFLOW) {
          // The fd's queue is shared: every source must be rebuilt by its owner.
          std::vector<Id> ids;
          for (const auto& pair : sources) ids.push_back(pair.first);
          for (auto id : ids) { engine.invalidate(id, "native-overflow"); remove(id); }
          continue;
        }
        if ((event->mask & IN_IGNORED) && retired.erase(event->wd)) continue;
        auto found = owners.find(event->wd);
        if (found == owners.end()) continue;
        // process may detach owners. A single ID needs no set snapshot.
        if (found->second.size() == 1) process(*found->second.begin(), *event);
        else {
          auto ids = found->second;
          for (auto id : ids) process(id, *event);
        }
      }
    }
  }
  void process(Id id, const inotify_event& event) {
    auto found = sources.find(id);
    if (found == sources.end()) return;
    auto& sub = found->second;
    auto directory = sub.paths.find(event.wd);
    if (directory == sub.paths.end()) return;
    if (!event.len && (event.mask & (IN_DELETE_SELF | IN_MOVE_SELF | IN_IGNORED | IN_UNMOUNT))) {
      if (event.wd == sub.rootWatch) { engine.invalidate(id, "root-changed"); remove(id); }
      else if (event.mask & (IN_IGNORED | IN_UNMOUNT)) { engine.invalidate(id, "directory-watch-lost"); remove(id); }
      return;
    }
    // inotify shares the descriptor and mask with ordinary watches. Filter
    // here so adding a guard never disables another owner's write events.
    if (sub.source.guard) {
      if (event.mask & (IN_CREATE | IN_MOVED_TO | IN_DELETE | IN_MOVED_FROM))
        engine.emit({"guard", id});
      return;
    }
    std::string path = directory->second;
    if (event.len) {
      if (path.back() != '/') path += '/';
      path += event.name;
    }
    std::string action;
    if (event.mask & (IN_CREATE | IN_MOVED_TO)) action = "created";
    else if (event.mask & (IN_DELETE | IN_MOVED_FROM)) action = "deleted";
    else if (event.mask & (IN_MODIFY | IN_ATTRIB)) action = "updated";
    if (!action.empty()) engine.changes(id, {{action, path, (event.mask & IN_MODIFY) != 0}});
    if ((event.mask & IN_ISDIR) && sub.source.recursive) {
      try {
        if (event.mask & IN_CREATE) attach(sub, fs::u8path(path), true);
        else if (event.mask & (IN_DELETE | IN_MOVED_FROM | IN_MOVED_TO))
          reconcileBranch(sub, path, event.mask);
      } catch (const std::runtime_error& error) {
        engine.error(sub.source, error.what(), "ERR_WATCH_COVERAGE");
        remove(id);
      }
    }
  }
};
std::unique_ptr<Platform> createPlatform(Engine& engine) { return std::make_unique<Linux>(engine); }
const char* backendName() { return "inotify"; }
}
