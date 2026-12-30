#ifndef NOMINMAX
#define NOMINMAX
#endif
#include <windows.h>
#include "engine.hh"
#include <unordered_map>

namespace lumine {
namespace {
fs::path extendedLengthPath(fs::path path) {
  // The JS wrapper resolves relative components before handing us the path.
  // MAX_PATH includes the terminating NUL.
  if (path.native().size() < MAX_PATH || !path.is_absolute()) return path;
  path.make_preferred();
  const auto& value = path.native();
  if (value.compare(0, 4, LR"(\\?\)") == 0 ||
      value.compare(0, 4, LR"(\\.\)") == 0) return path;
  if (value.compare(0, 2, LR"(\\)") == 0) return LR"(\\?\UNC\)" + value.substr(2);
  return LR"(\\?\)" + value;
}
}

class Windows : public Platform {
  static constexpr DWORD BUFFER_BYTES = 64 * 1024;
  using Buffer = std::unique_ptr<DWORD[]>;
  static Buffer allocateBuffer() { return Buffer(new DWORD[BUFFER_BYTES / sizeof(DWORD)]); }

  struct Subscription {
    Windows* owner;
    Source source;
    std::string prefix;
    HANDLE directory = INVALID_HANDLE_VALUE;
    OVERLAPPED overlapped{};
    Buffer write = allocateBuffer();
    bool pending = false, closing = false;
    ~Subscription() { if (directory != INVALID_HANDLE_VALUE) CloseHandle(directory); }
  };
  std::unordered_map<Id, std::shared_ptr<Subscription>> sources;
  // Completion routines run serially on this thread in SleepEx. Only the
  // buffer owned by the outstanding read needs to be per subscription.
  Buffer read = allocateBuffer();
  HANDLE ownerThread;
public:
  explicit Windows(Engine& engine) : Platform(engine) {
    if (!DuplicateHandle(GetCurrentProcess(), GetCurrentThread(), GetCurrentProcess(), &ownerThread, 0, FALSE, DUPLICATE_SAME_ACCESS)) throw std::runtime_error("Cannot open filesystem engine thread");
  }
  ~Windows() override { CloseHandle(ownerThread); }
  void add(const Source& source) override {
    const auto path = fs::u8path(source.path);
    const auto nativePath = extendedLengthPath(path);
    std::error_code statusError;
    const auto status = fs::status(nativePath, statusError);
    if (statusError && !fs::status_known(status)) throw fs::filesystem_error("status", path, statusError);
    if (!fs::exists(status)) throw fs::filesystem_error("Directory does not exist", path, std::make_error_code(std::errc::no_such_file_or_directory));
    if (!fs::is_directory(status)) throw fs::filesystem_error("Expected a directory", path, std::make_error_code(std::errc::not_a_directory));
    auto sub = std::make_shared<Subscription>();
    sub->source = source;
    sub->prefix = source.path;
    if (sub->prefix.back() != '\\') sub->prefix += '\\';
    sub->owner = this;
    sub->overlapped.hEvent = sub.get();
    sub->directory = CreateFileW(nativePath.c_str(), FILE_LIST_DIRECTORY, FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE, nullptr, OPEN_EXISTING, FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OVERLAPPED, nullptr);
    if (sub->directory == INVALID_HANDLE_VALUE) throw fs::filesystem_error("Cannot open directory", path, std::error_code(GetLastError(), std::system_category()));
    sources.emplace(source.id, sub);
    if (arm(sub)) engine.ready(source.id);
  }
  void remove(Id id) override {
    auto found = sources.find(id);
    if (found == sources.end()) { engine.closed(id); return; }
    auto sub = found->second;
    if (sub->closing) return;
    sub->closing = true;
    // CancelIo is only a request. The source, buffers and OVERLAPPED remain
    // owned by sources until the completion routine acknowledges cancellation.
    if (sub->pending) CancelIo(sub->directory);
    else finish(sub);
  }
  void removeAll() override {
    std::vector<Id> ids;
    for (const auto& pair : sources) ids.push_back(pair.first);
    for (auto id : ids) remove(id);
  }
  bool empty() const override { return sources.empty(); }
  void pump() override { SleepEx(INFINITE, TRUE); }
  void wake() override { QueueUserAPC([](ULONG_PTR) {}, ownerThread, 0); }
private:
  void finish(const std::shared_ptr<Subscription>& sub) {
    sources.erase(sub->source.id);
    CloseHandle(sub->directory);
    sub->directory = INVALID_HANDLE_VALUE;
    engine.closed(sub->source.id);
  }
  bool arm(const std::shared_ptr<Subscription>& sub) {
    DWORD filter = FILE_NOTIFY_CHANGE_FILE_NAME | FILE_NOTIFY_CHANGE_DIR_NAME;
    if (!sub->source.guard) filter |= FILE_NOTIFY_CHANGE_SIZE | FILE_NOTIFY_CHANGE_LAST_WRITE;
    BOOL result = ReadDirectoryChangesW(sub->directory, sub->write.get(), BUFFER_BYTES, sub->source.recursive, filter,
      nullptr, &sub->overlapped, [](DWORD error, DWORD bytes, OVERLAPPED* overlapped) {
        auto raw = static_cast<Subscription*>(overlapped->hEvent);
        // The map owns every pending source. Keep a local reference while
        // complete() may remove it; all operations run on the owner thread.
        auto self = raw->owner->sources.at(raw->source.id);
        self->pending = false;
        self->owner->complete(self, error, bytes);
      });
    if (!result) {
      auto error = GetLastError();
      engine.error(sub->source, std::system_category().message(error), error == ERROR_ACCESS_DENIED ? "EACCES" : "ERR_WATCH_READ");
      finish(sub);
      return false;
    }
    sub->pending = true;
    return true;
  }
  void complete(const std::shared_ptr<Subscription>& sub, DWORD error, DWORD bytes) {
    if (sub->closing || error == ERROR_OPERATION_ABORTED) { finish(sub); return; }
    if (error == ERROR_ACCESS_DENIED || error == ERROR_PATH_NOT_FOUND || error == ERROR_FILE_NOT_FOUND) {
      engine.invalidate(sub->source.id, "root-changed"); finish(sub); return;
    }
    if (error != ERROR_SUCCESS && error != ERROR_NOTIFY_ENUM_DIR) {
      engine.error(sub->source, std::system_category().message(error), "ERR_WATCH_READ"); finish(sub); return;
    }
    read.swap(sub->write);
    if (!arm(sub)) return;
    if (bytes == 0 || error == ERROR_NOTIFY_ENUM_DIR) { engine.invalidate(sub->source.id, "native-overflow"); return; }
    if (sub->source.guard) { engine.emit({"guard", sub->source.id}); return; }
    std::vector<Event> events;
    const auto* buffer = reinterpret_cast<const unsigned char*>(read.get());
    size_t offset = 0;
    const size_t header = offsetof(FILE_NOTIFY_INFORMATION, FileName);
    while (offset < bytes) {
      if (bytes - offset < header) { engine.invalidate(sub->source.id, "invalid-native-event"); return; }
      auto info = reinterpret_cast<const FILE_NOTIFY_INFORMATION*>(buffer + offset);
      if (info->FileNameLength % sizeof(WCHAR) || info->FileNameLength > bytes - offset - header) { engine.invalidate(sub->source.id, "invalid-native-event"); return; }
      const char* action;
      switch (info->Action) {
        case FILE_ACTION_ADDED: case FILE_ACTION_RENAMED_NEW_NAME: action = "created"; break;
        case FILE_ACTION_REMOVED: case FILE_ACTION_RENAMED_OLD_NAME: action = "deleted"; break;
        case FILE_ACTION_MODIFIED: action = "updated"; break;
        default: engine.invalidate(sub->source.id, "unknown-native-event"); return;
      }
      // The OS supplies a relative name. Convert just that suffix, keeping
      // the caller's exact drive, UNC or extended-length root spelling.
      const int length = static_cast<int>(info->FileNameLength / sizeof(WCHAR));
      const auto& prefix = sub->prefix;
      std::string path(prefix);
      path.resize(prefix.size() + 3 * length);
      int written = WideCharToMultiByte(CP_UTF8, WC_ERR_INVALID_CHARS, info->FileName, length,
                                        path.data() + prefix.size(), 3 * length, nullptr, nullptr);
      if (!written) { engine.invalidate(sub->source.id, "invalid-native-event"); return; }
      path.resize(prefix.size() + written);
      events.push_back({action, std::move(path), info->Action == FILE_ACTION_MODIFIED});
      if (!info->NextEntryOffset) break;
      if (info->NextEntryOffset < header + info->FileNameLength || info->NextEntryOffset % alignof(DWORD) || info->NextEntryOffset >= bytes - offset) { engine.invalidate(sub->source.id, "invalid-native-event"); return; }
      offset += info->NextEntryOffset;
    }
    engine.changes(sub->source.id, std::move(events));
  }
};
std::unique_ptr<Platform> createPlatform(Engine& engine) { return std::make_unique<Windows>(engine); }
const char* backendName() { return "windows"; }
}
