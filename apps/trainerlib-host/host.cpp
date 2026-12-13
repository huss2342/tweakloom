// Only the observed Tophat thread entry is invoked from the loaded service.
// External mode queries target identity only. Explicit internal mode invokes
// own bootstrap in the held target; no guessed trainer exports or unload ABI.
#define WIN32_LEAN_AND_MEAN
#define NOMINMAX
#include <windows.h>
#include <bcrypt.h>
#include <algorithm>
#include <array>
#include <cstdint>
#include <cstdio>
#include <cwctype>
#include <map>
#include <string>
#include <vector>
#include "guardian.h"
#include "injector.h"
#include "internal.h"

#pragma comment(lib, "bcrypt.lib")

namespace {
constexpr size_t kMaxConfig = 16384;
constexpr ULONGLONG kMaxDll = 128ULL * 1024 * 1024;
#ifdef _WIN64
constexpr WORD kMachine = IMAGE_FILE_MACHINE_AMD64;
constexpr WORD kOptionalMagic = IMAGE_NT_OPTIONAL_HDR64_MAGIC;
constexpr wchar_t kServiceName[] = L"tophat_service_x64.dll";
#else
constexpr WORD kMachine = IMAGE_FILE_MACHINE_I386;
constexpr WORD kOptionalMagic = IMAGE_NT_OPTIONAL_HDR32_MAGIC;
constexpr wchar_t kServiceName[] = L"tophat_service_x86.dll";
#endif

struct Handle {
    HANDLE value = INVALID_HANDLE_VALUE;
    explicit Handle(HANDLE h = INVALID_HANDLE_VALUE) : value(h) {}
    ~Handle() { if (value != INVALID_HANDLE_VALUE && value) CloseHandle(value); }
    Handle(const Handle&) = delete;
    Handle& operator=(const Handle&) = delete;
    Handle(Handle&& other) noexcept : value(other.value) { other.value = INVALID_HANDLE_VALUE; }
};

void Status(const char* status, const char* stage = nullptr, DWORD error = 0) {
    char line[256];
    int size = stage
        ? snprintf(line, sizeof(line), "{\"status\":\"%s\",\"stage\":\"%s\",\"win32\":%lu,\"pid\":%lu}\n",
                   status, stage, error, GetCurrentProcessId())
        : snprintf(line, sizeof(line), "{\"status\":\"%s\",\"pid\":%lu}\n", status, GetCurrentProcessId());
    DWORD written = 0;
    if (size <= 0 || size >= static_cast<int>(sizeof(line)) ||
        !WriteFile(GetStdHandle(STD_OUTPUT_HANDLE), line, static_cast<DWORD>(size), &written, nullptr) ||
        written != static_cast<DWORD>(size)) ExitProcess(1);
}

int Fail(const char* stage, DWORD error = ERROR_INVALID_DATA) {
    Status("start-failed", stage, error);
    return 1;
}

enum class LineResult { Line, Eof, TooLong, Error };
LineResult ReadLine(std::string& line, size_t maximum) {
    line.clear();
    for (;;) {
        char ch;
        DWORD count = 0;
        if (!ReadFile(GetStdHandle(STD_INPUT_HANDLE), &ch, 1, &count, nullptr)) {
            return GetLastError() == ERROR_BROKEN_PIPE ? LineResult::Eof : LineResult::Error;
        }
        if (!count) return LineResult::Eof;
        if (ch == '\n') {
            if (!line.empty() && line.back() == '\r') line.pop_back();
            return LineResult::Line;
        }
        if (line.size() == maximum) return LineResult::TooLong;
        line.push_back(ch);
    }
}

// The bootstrap is a flat allowlisted JSON object. No general JSON evaluator or
// recursive parser is needed. Original validated bytes, not a reserialization,
// are passed to the DLL. Decoding keys also detects escaped duplicate names.
class Bootstrap {
    const std::string& input_;
    size_t pos_ = 0;
    void Space() {
        while (pos_ < input_.size() && (input_[pos_] == ' ' || input_[pos_] == '\t' || input_[pos_] == '\r')) ++pos_;
    }
    bool Take(char ch) {
        Space();
        if (pos_ == input_.size() || input_[pos_] != ch) return false;
        ++pos_;
        return true;
    }
    bool Hex4(uint32_t& value) {
        value = 0;
        for (int i = 0; i != 4; ++i) {
            if (pos_ == input_.size()) return false;
            unsigned char c = static_cast<unsigned char>(input_[pos_++]);
            unsigned d;
            if (c >= '0' && c <= '9') d = c - '0';
            else if (c >= 'a' && c <= 'f') d = c - 'a' + 10;
            else if (c >= 'A' && c <= 'F') d = c - 'A' + 10;
            else return false;
            value = (value << 4) | d;
        }
        return true;
    }
    static void Utf8(std::string& out, uint32_t c) {
        if (c < 0x80) out.push_back(static_cast<char>(c));
        else if (c < 0x800) {
            out.push_back(static_cast<char>(0xc0 | (c >> 6)));
            out.push_back(static_cast<char>(0x80 | (c & 63)));
        } else if (c < 0x10000) {
            out.push_back(static_cast<char>(0xe0 | (c >> 12)));
            out.push_back(static_cast<char>(0x80 | ((c >> 6) & 63)));
            out.push_back(static_cast<char>(0x80 | (c & 63)));
        } else {
            out.push_back(static_cast<char>(0xf0 | (c >> 18)));
            out.push_back(static_cast<char>(0x80 | ((c >> 12) & 63)));
            out.push_back(static_cast<char>(0x80 | ((c >> 6) & 63)));
            out.push_back(static_cast<char>(0x80 | (c & 63)));
        }
    }
    bool String(std::string& out, size_t maximum) {
        out.clear();
        if (!Take('"')) return false;
        while (pos_ < input_.size()) {
            unsigned char c = static_cast<unsigned char>(input_[pos_++]);
            if (c == '"') return out.size() <= maximum;
            if (c < 32) return false;
            if (c == '\\') {
                if (pos_ == input_.size()) return false;
                c = static_cast<unsigned char>(input_[pos_++]);
                if (c == 'u') {
                    uint32_t code;
                    if (!Hex4(code) || code < 32) return false;
                    if (code >= 0xd800 && code <= 0xdbff) {
                        if (pos_ + 2 > input_.size() || input_[pos_] != '\\' || input_[pos_ + 1] != 'u') return false;
                        pos_ += 2;
                        uint32_t low;
                        if (!Hex4(low) || low < 0xdc00 || low > 0xdfff) return false;
                        code = 0x10000 + ((code - 0xd800) << 10) + (low - 0xdc00);
                    } else if (code >= 0xdc00 && code <= 0xdfff) return false;
                    Utf8(out, code);
                } else if (c == '"' || c == '\\' || c == '/') out.push_back(static_cast<char>(c));
                else return false; // Bootstrap strings never need control escapes.
            } else out.push_back(static_cast<char>(c));
            if (out.size() > maximum) return false;
        }
        return false;
    }
public:
    explicit Bootstrap(const std::string& input) : input_(input) {}
    bool Valid() {
        if (input_.empty() || input_.size() > kMaxConfig || input_.find('\0') != std::string::npos ||
            !MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, input_.data(), static_cast<int>(input_.size()), nullptr, 0)) return false;
        if (!Take('{')) return false;
        std::map<std::string, std::string> fields;
        bool port = false;
        for (;;) {
            std::string key;
            if (!String(key, 64) || fields.count(key) || !Take(':')) return false;
            std::string value;
            if (key == "wandPort") {
                Space();
                unsigned n = 0;
                size_t first = pos_;
                while (pos_ < input_.size() && input_[pos_] >= '0' && input_[pos_] <= '9') {
                    if (pos_ - first >= 5) return false;
                    n = n * 10 + static_cast<unsigned>(input_[pos_++] - '0');
                }
                if (first == pos_ || !n || n > 65535 || (pos_ - first > 1 && input_[first] == '0')) return false;
                port = true;
            } else {
                size_t bound = 0;
                if (key == "clientId" || key == "trainerSessionId" || key == "operationId") bound = 128;
                else if (key == "traceparent" || key == "sessionTraceparent" || key == "tracestate") bound = 512;
                else if (key == "dumpBaseDir") bound = 2048;
                if (!bound || !String(value, bound) || value.empty()) return false;
            }
            fields.emplace(key, value);
            if (Take('}')) break;
            if (!Take(',') || fields.size() >= 8) return false;
        }
        Space();
        return pos_ == input_.size() && port && fields.count("clientId") != 0;
    }
};

bool DigestShape(std::wstring& digest) {
    if (digest.size() != 64) return false;
    for (wchar_t& c : digest) {
        c = static_cast<wchar_t>(towlower(c));
        if (!((c >= L'0' && c <= L'9') || (c >= L'a' && c <= L'f'))) return false;
    }
    return true;
}

bool PositiveDecimal(const wchar_t* text, ULONGLONG maximum, ULONGLONG& value) {
    value = 0;
    if (!*text || *text == L'0') return false;
    for (size_t index = 0; text[index]; ++index) {
        wchar_t c = text[index];
        if (index >= 20 || c < L'0' || c > L'9') return false;
        ULONGLONG digit = static_cast<ULONGLONG>(c - L'0');
        if (value > (maximum - digit) / 10) return false;
        value = value * 10 + digit;
    }
    return value != 0;
}

bool OrdinaryPath(std::wstring& path, bool requireServiceName = true) {
    std::replace(path.begin(), path.end(), L'/', L'\\');
    if (path.size() < 4 || path.size() >= 240 ||
        !((path[0] >= L'A' && path[0] <= L'Z') || (path[0] >= L'a' && path[0] <= L'z')) ||
        path[1] != L':' || path[2] != L'\\') return false;
    size_t begin = 3;
    while (begin < path.size()) {
        size_t end = path.find(L'\\', begin);
        if (end == std::wstring::npos) end = path.size();
        std::wstring part = path.substr(begin, end - begin);
        if (part.empty() || part == L"." || part == L".." || part.back() == L'.' || part.back() == L' ') return false;
        for (wchar_t c : part) if (c < 32 || wcschr(L"<>:\"|?*", c)) return false;
        std::wstring device = part.substr(0, part.find(L'.'));
        for (wchar_t& c : device) c = static_cast<wchar_t>(towupper(c));
        if (device == L"CON" || device == L"PRN" || device == L"AUX" || device == L"NUL" ||
            (device.size() == 4 && (device.substr(0, 3) == L"COM" || device.substr(0, 3) == L"LPT") && device[3] >= L'0' && device[3] <= L'9')) return false;
        begin = end + 1;
    }
    if (path.back() == L'\\') return false;
    if (requireServiceName) return _wcsicmp(path.c_str() + path.find_last_of(L'\\') + 1, kServiceName) == 0;
    return path.size() >= 4 && _wcsicmp(path.c_str() + path.size() - 4, L".dll") == 0;
}

// Retain handles to every component, opened without following reparse points
// and without FILE_SHARE_WRITE/DELETE. An attacker cannot replace a component
// or hold a compatible write/delete handle during validation and loading.
bool PinSource(const std::wstring& path, std::vector<Handle>& pins, HANDLE& source) {
    size_t end = 2;
    for (;;) {
        bool file = end == std::wstring::npos;
        std::wstring part = file ? path : path.substr(0, end + (end == 2 ? 1 : 0));
        Handle h(CreateFileW(part.c_str(), file ? GENERIC_READ : FILE_READ_ATTRIBUTES,
                             FILE_SHARE_READ, nullptr, OPEN_EXISTING,
                             FILE_FLAG_OPEN_REPARSE_POINT | (file ? FILE_ATTRIBUTE_NORMAL : FILE_FLAG_BACKUP_SEMANTICS), nullptr));
        if (h.value == INVALID_HANDLE_VALUE) return false;
        BY_HANDLE_FILE_INFORMATION info{};
        if (GetFileType(h.value) != FILE_TYPE_DISK || !GetFileInformationByHandle(h.value, &info)) return false;
        if ((info.dwFileAttributes & (FILE_ATTRIBUTE_REPARSE_POINT | FILE_ATTRIBUTE_DEVICE)) ||
            !!(info.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY) == file ||
            (file && info.nNumberOfLinks != 1)) { SetLastError(ERROR_ACCESS_DENIED); return false; }
        wchar_t finalName[512];
        DWORD finalLength = GetFinalPathNameByHandleW(h.value, finalName, 512, FILE_NAME_NORMALIZED | VOLUME_NAME_DOS);
        std::wstring expected = L"\\\\?\\" + part;
        if (!finalLength || finalLength >= 512 || _wcsicmp(finalName, expected.c_str())) {
            SetLastError(ERROR_ACCESS_DENIED);
            return false; // Reject drive aliases and short-name/path normalization surprises.
        }
        if (file) {
            ULONGLONG size = (static_cast<ULONGLONG>(info.nFileSizeHigh) << 32) | info.nFileSizeLow;
            if (size < sizeof(IMAGE_DOS_HEADER) || size > kMaxDll) { SetLastError(ERROR_FILE_TOO_LARGE); return false; }
            source = h.value;
        }
        pins.emplace_back(std::move(h));
        if (file) return true;
        end = path.find(L'\\', end + 1);
    }
}

bool HashMatches(HANDLE file, const std::wstring& expected) {
    BCRYPT_ALG_HANDLE algorithm = nullptr;
    BCRYPT_HASH_HANDLE hash = nullptr;
    bool ok = false;
    std::array<UCHAR, 32> digest{};
    DWORD objectSize = 0, count = 0;
    std::vector<UCHAR> object;
    if (BCryptOpenAlgorithmProvider(&algorithm, BCRYPT_SHA256_ALGORITHM, nullptr, 0) < 0) return false;
    if (BCryptGetProperty(algorithm, BCRYPT_OBJECT_LENGTH, reinterpret_cast<PUCHAR>(&objectSize), sizeof(objectSize), &count, 0) >= 0 && objectSize <= 65536) {
        object.resize(objectSize);
        if (BCryptCreateHash(algorithm, &hash, object.data(), objectSize, nullptr, 0, 0) >= 0) {
            LARGE_INTEGER zero{};
            if (SetFilePointerEx(file, zero, nullptr, FILE_BEGIN)) {
                std::array<UCHAR, 65536> chunk{};
                ok = true;
                for (;;) {
                    if (!ReadFile(file, chunk.data(), static_cast<DWORD>(chunk.size()), &count, nullptr)) { ok = false; break; }
                    if (!count) break;
                    if (BCryptHashData(hash, chunk.data(), count, 0) < 0) { ok = false; break; }
                }
                ok = ok && BCryptFinishHash(hash, digest.data(), static_cast<ULONG>(digest.size()), 0) >= 0;
            }
        }
    }
    if (hash) BCryptDestroyHash(hash);
    BCryptCloseAlgorithmProvider(algorithm, 0);
    if (!ok) return false;
    const wchar_t hex[] = L"0123456789abcdef";
    std::wstring actual;
    for (UCHAR ch : digest) { actual.push_back(hex[ch >> 4]); actual.push_back(hex[ch & 15]); }
    return actual == expected;
}

bool ReadAt(HANDLE source, LONGLONG offset, void* data, DWORD bytes) {
    LARGE_INTEGER position{};
    position.QuadPart = offset;
    DWORD read = 0;
    return SetFilePointerEx(source, position, nullptr, FILE_BEGIN) && ReadFile(source, data, bytes, &read, nullptr) && read == bytes;
}

bool MatchesMachine(HANDLE source) {
    IMAGE_DOS_HEADER dos{};
    struct Header { DWORD signature; IMAGE_FILE_HEADER file; WORD magic; } header{};
    return ReadAt(source, 0, &dos, sizeof(dos)) && dos.e_magic == IMAGE_DOS_SIGNATURE &&
        dos.e_lfanew >= static_cast<LONG>(sizeof(dos)) && dos.e_lfanew <= 1024 * 1024 &&
        ReadAt(source, dos.e_lfanew, &header, sizeof(header)) && header.signature == IMAGE_NT_SIGNATURE &&
        header.file.Machine == kMachine && header.magic == kOptionalMagic &&
        (header.file.Characteristics & IMAGE_FILE_DLL) != 0;
}
} // namespace

const char* ParseHostOptions(int argc, wchar_t** argv, int first, HostOptions& options) {
    constexpr int kMaximumPins = 8;
    if (argc - first < 4 ||
        wcscmp(argv[first], L"--service") || wcscmp(argv[first + 2], L"--sha256")) return "arguments";
    options.service = HostPin{argv[first + 1], argv[first + 3]};
    if (!DigestShape(options.service.sha256)) return "arguments";
    if (!OrdinaryPath(options.service.path)) return "path";
    int next = first + 4;
    if (next < argc && !wcscmp(argv[next], L"--in-process")) {
        if (argc - next < 5 || wcscmp(argv[next + 1], L"--bootstrap") ||
            wcscmp(argv[next + 3], L"--bootstrap-sha256")) return "arguments";
        options.inProcess = true;
        options.bootstrap = HostPin{argv[next + 2], argv[next + 4]};
        if (!DigestShape(options.bootstrap.sha256)) return "arguments";
        if (!OrdinaryPath(options.bootstrap.path, false) ||
            _wcsicmp(options.bootstrap.path.c_str() + options.bootstrap.path.find_last_of(L'\\') + 1, kBootstrapName))
            return "bootstrap-path";
        next += 5;
    }
    const int tail = argc - next;
    if (tail % 3 || tail / 3 > kMaximumPins + 1) return "arguments";
    for (int index = next; index < argc; index += 3) {
        if (!wcscmp(argv[index], L"--target")) {
            ULONGLONG pid = 0, creation = 0;
            if (options.targetPid || index + 3 != argc ||
                !PositiveDecimal(argv[index + 1], MAXDWORD, pid) ||
                !PositiveDecimal(argv[index + 2], MAXULONGLONG, creation)) return "arguments";
            options.targetPid = static_cast<DWORD>(pid);
            options.targetCreation = creation;
            continue;
        }
        if (wcscmp(argv[index], L"--pin") || options.dependencies.size() >= kMaximumPins) return "arguments";
        HostPin pin{argv[index + 1], argv[index + 2]};
        if (!DigestShape(pin.sha256)) return "arguments";
        if (!OrdinaryPath(pin.path, false)) return "pin-path";
        if (!_wcsicmp(pin.path.c_str(), options.service.path.c_str())) return "arguments";
        if (options.inProcess && !_wcsicmp(pin.path.c_str(), options.bootstrap.path.c_str())) return "arguments";
        for (const HostPin& prior : options.dependencies)
            if (!_wcsicmp(pin.path.c_str(), prior.path.c_str())) return "arguments";
        options.dependencies.emplace_back(std::move(pin));
    }
    if (options.inProcess && !options.targetPid) return "arguments";
    return nullptr;
}

bool PinGuardianImage(const std::wstring& path, std::vector<HANDLE>& handles) {
    std::vector<Handle> pins;
    HANDLE source = INVALID_HANDLE_VALUE;
    if (!PinSource(path, pins, source)) return false;
    for (Handle& pin : pins) {
        handles.push_back(pin.value);
        pin.value = INVALID_HANDLE_VALUE;
    }
    return true;
}

int wmain(int argc, wchar_t** argv) {
    SetErrorMode(SEM_FAILCRITICALERRORS | SEM_NOGPFAULTERRORBOX | SEM_NOOPENFILEERRORBOX);
    if (argc > 1 && !wcscmp(argv[1], L"--guardian")) return GuardianMain(argc, argv);
    HostOptions options;
    if (const char* stage = ParseHostOptions(argc, argv, 1, options)) return Fail(stage);
    const std::wstring& path = options.service.path;
    const std::wstring& digest = options.service.sha256;
    std::string config;
    if (ReadLine(config, kMaxConfig) != LineResult::Line || !Bootstrap(config).Valid()) return Fail("config");
    std::vector<Handle> pins;
    HANDLE source = INVALID_HANDLE_VALUE;
    if (!PinSource(path, pins, source)) return Fail("path", GetLastError());
    if (!HashMatches(source, digest)) return Fail("hash", ERROR_INVALID_DATA);
    if (!MatchesMachine(source)) return Fail("pe", ERROR_BAD_EXE_FORMAT);
    HANDLE bootstrapFile = INVALID_HANDLE_VALUE;
    if (options.inProcess) {
        if (!PinSource(options.bootstrap.path, pins, bootstrapFile)) return Fail("bootstrap-path", GetLastError());
        LARGE_INTEGER size{};
        if (!GetFileSizeEx(bootstrapFile, &size) || size.QuadPart > kBootstrapMaxBytes) return Fail("bootstrap-pe", ERROR_FILE_TOO_LARGE);
        if (!HashMatches(bootstrapFile, options.bootstrap.sha256)) return Fail("bootstrap-hash", ERROR_INVALID_DATA);
        if (!MatchesMachine(bootstrapFile)) return Fail("bootstrap-pe", ERROR_BAD_EXE_FORMAT);
    }
    for (const HostPin& pin : options.dependencies) {
        HANDLE dependency = INVALID_HANDLE_VALUE;
        if (!PinSource(pin.path, pins, dependency)) return Fail("pin-path", GetLastError());
        if (!HashMatches(dependency, pin.sha256)) return Fail("pin-hash", ERROR_INVALID_DATA);
        if (!MatchesMachine(dependency)) return Fail("pin-pe", ERROR_BAD_EXE_FORMAT);
    }
    Handle target;
    if (options.targetPid) {
        DWORD rights = PROCESS_QUERY_LIMITED_INFORMATION | SYNCHRONIZE;
        if (options.inProcess) rights |= PROCESS_CREATE_THREAD | PROCESS_DUP_HANDLE | PROCESS_QUERY_INFORMATION |
                                         PROCESS_VM_OPERATION | PROCESS_VM_WRITE | PROCESS_VM_READ;
        target.value = OpenProcess(rights, FALSE, options.targetPid);
        if (!target.value) return Fail("target-open", GetLastError());
        FILETIME creation{}, exit{}, kernel{}, user{};
        if (!GetProcessTimes(target.value, &creation, &exit, &kernel, &user))
            return Fail("target-identity", GetLastError());
        ULONGLONG actual = (static_cast<ULONGLONG>(creation.dwHighDateTime) << 32) | creation.dwLowDateTime;
        if (actual != options.targetCreation) return Fail("target-identity", ERROR_INVALID_DATA);
        DWORD exitCode = 0;
        if (!GetExitCodeProcess(target.value, &exitCode)) return Fail("target-state", GetLastError());
        if (exitCode != STILL_ACTIVE || WaitForSingleObject(target.value, 0) != WAIT_TIMEOUT)
            return Fail("target-state", ERROR_PROCESS_ABORTED);
        // External mode retains a read-only process object. Internal mode uses
        // this same incarnation for own remote bootstrap. Never Job/terminate.
    }
    if (options.inProcess) {
        if (options.targetPid == GetCurrentProcessId()) return Fail("internal-target", ERROR_INVALID_PARAMETER);
        std::vector<HANDLE> artifactHandles;
        for (const Handle& pin : pins) artifactHandles.push_back(pin.value);
        InternalResult result = StartInternal(options, target.value, bootstrapFile, artifactHandles, config);
        if (result.stage) return Fail(result.stage, result.error);
        Status("loaded");
        Status("started"); // Target service thread created, never trainer ready.
    } else {
    if (!SetDefaultDllDirectories(LOAD_LIBRARY_SEARCH_SYSTEM32)) return Fail("search", GetLastError());
    config.push_back('\0'); // Owned until process exit, including after thread return.
    HMODULE module = LoadLibraryExW(path.c_str(), nullptr, LOAD_LIBRARY_SEARCH_DLL_LOAD_DIR | LOAD_LIBRARY_SEARCH_SYSTEM32);
    if (!module) return Fail("load", GetLastError());
    Status("loaded");
    auto start = reinterpret_cast<LPTHREAD_START_ROUTINE>(GetProcAddress(module, "StartTophatServiceThread"));
    if (!start) { Fail("export", GetLastError()); ExitProcess(1); }
    HANDLE thread = CreateThread(nullptr, 0, start, config.data(), 0, nullptr);
    if (!thread) { Fail("thread", GetLastError()); ExitProcess(1); }
    CloseHandle(thread);
    Status("started"); // This confirms thread creation, never native readiness.
    }
    std::string control;
    for (;;) {
        LineResult result = ReadLine(control, 16);
        if (result == LineResult::Eof || (result == LineResult::Line && control == "stop")) ExitProcess(0);
        Fail("control", ERROR_INVALID_DATA);
        ExitProcess(1);
    }
}
