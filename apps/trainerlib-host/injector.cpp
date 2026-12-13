// Only LoadLibraryW and one own fixed bootstrap export are remote entry points.
// No executable anonymous memory, trainer ABI, remote unload or target kill.
#define WIN32_LEAN_AND_MEAN
#define NOMINMAX
#include <windows.h>
#include <tlhelp32.h>
#include <algorithm>
#include <cstdint>
#include <cstdio>
#include <cstring>
#include <string>
#include <vector>
#include "injector.h"
#include "internal.h"

namespace {
struct Scoped {
    HANDLE value;
    explicit Scoped(HANDLE h) : value(h) {}
    ~Scoped() { if (value && value != INVALID_HANDLE_VALUE) CloseHandle(value); }
    Scoped(const Scoped&) = delete;
};
const wchar_t* BaseName(const wchar_t* path) {
    const wchar_t* name = path;
    for (const wchar_t* next = path; *next; ++next) if (*next == L'\\') name = next + 1;
    return name;
}
bool Modules(DWORD pid, std::vector<MODULEENTRY32W>& result) {
    HANDLE snapshot = INVALID_HANDLE_VALUE;
    for (int attempt = 0; attempt < 4; ++attempt) {
        snapshot = CreateToolhelp32Snapshot(TH32CS_SNAPMODULE | TH32CS_SNAPMODULE32, pid);
        if (snapshot != INVALID_HANDLE_VALUE || GetLastError() != ERROR_BAD_LENGTH) break;
    }
    Scoped held(snapshot);
    if (snapshot == INVALID_HANDLE_VALUE) return false;
    MODULEENTRY32W entry{};
    entry.dwSize = sizeof(entry);
    if (!Module32FirstW(snapshot, &entry)) return false;
    do {
        if (result.size() >= 1024) { SetLastError(ERROR_TOO_MANY_MODULES); return false; }
        result.push_back(entry);
    } while (Module32NextW(snapshot, &entry));
    return GetLastError() == ERROR_NO_MORE_FILES;
}
bool SameFile(const wchar_t* a, const wchar_t* b) {
    Scoped left(CreateFileW(a, FILE_READ_ATTRIBUTES, FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
                            nullptr, OPEN_EXISTING, 0, nullptr));
    Scoped right(CreateFileW(b, FILE_READ_ATTRIBUTES, FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
                             nullptr, OPEN_EXISTING, 0, nullptr));
    BY_HANDLE_FILE_INFORMATION x{}, y{};
    return left.value != INVALID_HANDLE_VALUE && right.value != INVALID_HANDLE_VALUE &&
        GetFileInformationByHandle(left.value, &x) && GetFileInformationByHandle(right.value, &y) &&
        x.dwVolumeSerialNumber == y.dwVolumeSerialNumber && x.nFileIndexHigh == y.nFileIndexHigh &&
        x.nFileIndexLow == y.nFileIndexLow;
}
bool SameArchitecture(HANDLE target) {
    USHORT localProcess = 0, localNative = 0, remoteProcess = 0, remoteNative = 0;
    if (!IsWow64Process2(GetCurrentProcess(), &localProcess, &localNative) ||
        !IsWow64Process2(target, &remoteProcess, &remoteNative)) return false;
    return (localProcess ? localProcess : localNative) == (remoteProcess ? remoteProcess : remoteNative);
}
// Bounded mapped-image reader, shared with pure authored PE fixtures. It reads
// named export metadata, never instruction bytes or an alternative API body.
struct ImageReader {
    void* context;
    bool (*read)(void*, DWORD, void*, size_t);
    DWORD bytes;
    bool Read(DWORD rva, void* destination, size_t count) const {
        return rva <= bytes && count <= bytes - rva && read(context, rva, destination, count);
    }
};
struct MemoryImage { HANDLE process; BYTE* base; };
bool ImageMemory(void* context, DWORD rva, void* destination, size_t count) {
    auto* image = static_cast<MemoryImage*>(context);
    SIZE_T read = 0;
    return ReadProcessMemory(image->process, image->base + rva, destination, count, &read) && read == count;
}
struct FixedExport { DWORD rva = 0; std::wstring forwardModule; };
bool SameExport(const FixedExport& a, const FixedExport& b) {
    return a.rva == b.rva && a.forwardModule == b.forwardModule;
}
bool ImageText(const ImageReader& image, DWORD rva, std::string& text, DWORD limit = 256) {
    if (!rva || rva >= image.bytes) return false;
    char bytes[256];
    size_t count = (std::min)(sizeof(bytes), static_cast<size_t>((std::min)(limit, image.bytes - rva)));
    if (!count || !image.Read(rva, bytes, count)) return false;
    auto* end = static_cast<const char*>(memchr(bytes, '\0', count));
    if (!end) return false;
    text.assign(bytes, static_cast<size_t>(end - bytes));
    return true;
}
bool ReadFixedExport(const ImageReader& image, FixedExport& result) {
    result = {};
    IMAGE_DOS_HEADER dos{};
    IMAGE_NT_HEADERS nt{};
    if (image.bytes < 64 || image.bytes > 64 * 1024 * 1024 ||
        !image.Read(0, &dos, sizeof(dos)) || dos.e_magic != IMAGE_DOS_SIGNATURE || dos.e_lfanew < 64 ||
        dos.e_lfanew > 1024 * 1024 || !image.Read(static_cast<DWORD>(dos.e_lfanew), &nt, sizeof(nt)) ||
        nt.Signature != IMAGE_NT_SIGNATURE || nt.OptionalHeader.SizeOfImage != image.bytes ||
        nt.FileHeader.SizeOfOptionalHeader != sizeof(IMAGE_OPTIONAL_HEADER) ||
        !nt.FileHeader.NumberOfSections || nt.FileHeader.NumberOfSections > 32 ||
        nt.OptionalHeader.NumberOfRvaAndSizes <= IMAGE_DIRECTORY_ENTRY_EXPORT) return false;
#ifdef _WIN64
    if (nt.FileHeader.Machine != IMAGE_FILE_MACHINE_AMD64 || nt.OptionalHeader.Magic != IMAGE_NT_OPTIONAL_HDR64_MAGIC) return false;
#else
    if (nt.FileHeader.Machine != IMAGE_FILE_MACHINE_I386 || nt.OptionalHeader.Magic != IMAGE_NT_OPTIONAL_HDR32_MAGIC) return false;
#endif
    std::vector<IMAGE_SECTION_HEADER> sections(nt.FileHeader.NumberOfSections);
    DWORD sectionRva = static_cast<DWORD>(dos.e_lfanew) + offsetof(IMAGE_NT_HEADERS, OptionalHeader) + nt.FileHeader.SizeOfOptionalHeader;
    if (!image.Read(sectionRva, sections.data(), sections.size() * sizeof(IMAGE_SECTION_HEADER))) return false;
    const auto& directory = nt.OptionalHeader.DataDirectory[IMAGE_DIRECTORY_ENTRY_EXPORT];
    IMAGE_EXPORT_DIRECTORY exports{};
    if (!directory.VirtualAddress || directory.Size < sizeof(exports) || directory.VirtualAddress > image.bytes ||
        directory.Size > image.bytes - directory.VirtualAddress || !image.Read(directory.VirtualAddress, &exports, sizeof(exports)) ||
        !exports.NumberOfFunctions || exports.NumberOfFunctions > 16384 || !exports.NumberOfNames ||
        exports.NumberOfNames > 16384) return false;
    std::vector<DWORD> functions(exports.NumberOfFunctions), names(exports.NumberOfNames);
    std::vector<WORD> ordinals(exports.NumberOfNames);
    if (!image.Read(exports.AddressOfFunctions, functions.data(), functions.size() * sizeof(DWORD)) ||
        !image.Read(exports.AddressOfNames, names.data(), names.size() * sizeof(DWORD)) ||
        !image.Read(exports.AddressOfNameOrdinals, ordinals.data(), ordinals.size() * sizeof(WORD))) return false;
    bool found = false;
    for (DWORD index = 0; index < exports.NumberOfNames; ++index) {
        std::string name;
        if (!ImageText(image, names[index], name)) return false;
        if (name != "LoadLibraryW") continue;
        if (found || ordinals[index] >= functions.size()) return false;
        found = true;
        result.rva = functions[ordinals[index]];
    }
    if (!found || !result.rva || result.rva >= image.bytes) return false;
    if (result.rva >= directory.VirtualAddress && result.rva - directory.VirtualAddress < directory.Size) {
        std::string forward;
        if (!ImageText(image, result.rva, forward, directory.Size - (result.rva - directory.VirtualAddress))) return false;
        size_t split = forward.find_last_of('.');
        if (split == std::string::npos || forward.substr(split + 1) != "LoadLibraryW") return false;
        std::string module = forward.substr(0, split);
        for (char& c : module) { if (c >= 'A' && c <= 'Z') c = static_cast<char>(c - 'A' + 'a'); }
        if (module == "kernel32" || module == "kernel32.dll") result.forwardModule = L"kernel32.dll";
        else if (module == "kernelbase" || module == "kernelbase.dll") result.forwardModule = L"kernelbase.dll";
        else return false; // No paths, ordinals, arbitrary modules or functions.
        return true;
    }
    for (const auto& section : sections) {
        DWORD span = (std::max)(section.Misc.VirtualSize, section.SizeOfRawData);
        if (section.VirtualAddress <= image.bytes && span <= image.bytes - section.VirtualAddress &&
            result.rva >= section.VirtualAddress && result.rva - section.VirtualAddress < span &&
            (section.Characteristics & IMAGE_SCN_MEM_EXECUTE)) return true;
    }
    return false;
}
bool ExecutableImage(const MEMORY_BASIC_INFORMATION& region, const void* base, const void* entry) {
    DWORD access = region.Protect & 0xff;
    uintptr_t address = reinterpret_cast<uintptr_t>(entry), begin = reinterpret_cast<uintptr_t>(region.BaseAddress);
    return region.State == MEM_COMMIT && region.Type == MEM_IMAGE && region.AllocationBase == base &&
        !(region.Protect & (PAGE_GUARD | PAGE_NOACCESS)) &&
        (access == PAGE_EXECUTE || access == PAGE_EXECUTE_READ || access == PAGE_EXECUTE_READWRITE || access == PAGE_EXECUTE_WRITECOPY) &&
        address >= begin && address - begin < region.RegionSize;
}
struct LoaderResult {
    LPTHREAD_START_ROUTINE entry = nullptr;
    const char* stage = "loader-module";
    DWORD error = ERROR_MOD_NOT_FOUND;
};
LoaderResult LoaderFailure(const char* stage, DWORD error = GetLastError()) {
    return {nullptr, stage, error ? error : ERROR_INVALID_DATA};
}
LoaderResult RemoteLoader(HANDLE target, const std::vector<MODULEENTRY32W>& modules) {
    wchar_t system[512];
    DWORD systemCount = GetSystemDirectoryW(system, 512);
    if (!systemCount || systemCount >= 512) return LoaderFailure("loader-system-path");
    std::wstring moduleName = L"kernel32.dll";
    std::vector<std::wstring> visited;
    for (int depth = 0; depth < 4; ++depth) {
    if (std::find(visited.begin(), visited.end(), moduleName) != visited.end()) return LoaderFailure("loader-forwarder-loop", ERROR_INVALID_DLL);
    visited.push_back(moduleName);
    HMODULE owner = GetModuleHandleW(moduleName.c_str());
    if (!owner) return LoaderFailure("loader-owner");
    wchar_t localPath[512];
    DWORD count = GetModuleFileNameW(owner, localPath, 512);
    if (!count || count >= 512) return LoaderFailure("loader-owner-path");
    std::wstring expected = std::wstring(system) + L"\\" + moduleName;
    if (_wcsicmp(BaseName(localPath), moduleName.c_str()) || !SameFile(localPath, expected.c_str()))
        return LoaderFailure("loader-system-file", ERROR_INVALID_DLL);
    auto* dos = reinterpret_cast<const IMAGE_DOS_HEADER*>(owner);
    auto* nt = reinterpret_cast<const IMAGE_NT_HEADERS*>(reinterpret_cast<const BYTE*>(owner) + dos->e_lfanew);
    LoaderResult unmatched;
    bool forwarded = false;
    for (const auto& module : modules) {
        if (_wcsicmp(module.szModule, moduleName.c_str())) continue;
        if (!SameFile(localPath, module.szExePath)) { unmatched = LoaderFailure("loader-module-file", ERROR_INVALID_DLL); continue; }
        if (module.modBaseSize != nt->OptionalHeader.SizeOfImage) { unmatched = LoaderFailure("loader-module-size", ERROR_BAD_EXE_FORMAT); continue; }
        IMAGE_DOS_HEADER remoteDos{};
        IMAGE_NT_HEADERS remoteNt{};
        SIZE_T read = 0;
        if (!ReadProcessMemory(target, module.modBaseAddr, &remoteDos, sizeof(remoteDos), &read)) return LoaderFailure("loader-dos-read");
        if (read != sizeof(remoteDos)) return LoaderFailure("loader-dos-read", ERROR_PARTIAL_COPY);
        if (remoteDos.e_magic != IMAGE_DOS_SIGNATURE || remoteDos.e_lfanew != dos->e_lfanew)
            return LoaderFailure("loader-dos-header", ERROR_BAD_EXE_FORMAT);
        if (!ReadProcessMemory(target, module.modBaseAddr + remoteDos.e_lfanew, &remoteNt, sizeof(remoteNt), &read))
            return LoaderFailure("loader-pe-read");
        if (read != sizeof(remoteNt)) return LoaderFailure("loader-pe-read", ERROR_PARTIAL_COPY);
        if (remoteNt.Signature != nt->Signature) return LoaderFailure("loader-pe-signature", ERROR_BAD_EXE_FORMAT);
        if (remoteNt.FileHeader.Machine != nt->FileHeader.Machine) return LoaderFailure("loader-pe-machine", ERROR_BAD_EXE_FORMAT);
        if (remoteNt.FileHeader.TimeDateStamp != nt->FileHeader.TimeDateStamp) return LoaderFailure("loader-pe-timestamp", ERROR_BAD_EXE_FORMAT);
        if (remoteNt.OptionalHeader.SizeOfImage != nt->OptionalHeader.SizeOfImage) return LoaderFailure("loader-pe-size", ERROR_BAD_EXE_FORMAT);
        MemoryImage local{GetCurrentProcess(), reinterpret_cast<BYTE*>(owner)}, remote{target, module.modBaseAddr};
        FixedExport localExport, remoteExport;
        if (!ReadFixedExport({&local, ImageMemory, nt->OptionalHeader.SizeOfImage}, localExport))
            return LoaderFailure("loader-local-export", ERROR_PROC_NOT_FOUND);
        if (!ReadFixedExport({&remote, ImageMemory, module.modBaseSize}, remoteExport))
            return LoaderFailure("loader-remote-export", ERROR_PROC_NOT_FOUND);
        if (!SameExport(localExport, remoteExport)) return LoaderFailure("loader-export-identity", ERROR_INVALID_DLL);
        if (!remoteExport.forwardModule.empty()) {
            moduleName = remoteExport.forwardModule; forwarded = true; break;
        }
        BYTE* entry = module.modBaseAddr + remoteExport.rva;
        MEMORY_BASIC_INFORMATION region{};
        if (VirtualQueryEx(target, entry, &region, sizeof(region)) != sizeof(region)) return LoaderFailure("loader-memory-read");
        if (!ExecutableImage(region, module.modBaseAddr, entry)) return LoaderFailure("loader-memory-image", ERROR_INVALID_ADDRESS);
        // Call the CURRENT target's named API entry as-is, including any inline
        // interposition. Do not read/follow its instructions or seek an original.
        return {reinterpret_cast<LPTHREAD_START_ROUTINE>(entry), nullptr, ERROR_SUCCESS};
    }
    if (!forwarded) return unmatched;
    }
    return LoaderFailure("loader-forwarder-depth", ERROR_INVALID_DLL);
}
// Parse the own bootstrap's raw export directory. Never LoadLibrary it locally.
DWORD BootstrapExport(HANDLE file, DWORD& imageSize) {
    LARGE_INTEGER size{}, zero{};
    DWORD read = 0;
    if (!GetFileSizeEx(file, &size) || size.QuadPart < 64 || size.QuadPart > kBootstrapMaxBytes) return 0;
    std::vector<BYTE> data(static_cast<size_t>(size.QuadPart));
    if (!SetFilePointerEx(file, zero, nullptr, FILE_BEGIN) ||
        !ReadFile(file, data.data(), static_cast<DWORD>(data.size()), &read, nullptr) || read != data.size()) return 0;
    auto range = [&data](size_t offset, size_t bytes) { return offset <= data.size() && bytes <= data.size() - offset; };
    auto* dos = reinterpret_cast<const IMAGE_DOS_HEADER*>(data.data());
    if (dos->e_lfanew < 64 || !range(static_cast<size_t>(dos->e_lfanew), sizeof(IMAGE_NT_HEADERS))) return 0;
    auto* nt = reinterpret_cast<const IMAGE_NT_HEADERS*>(data.data() + dos->e_lfanew);
    size_t sectionOffset = static_cast<size_t>(dos->e_lfanew) + offsetof(IMAGE_NT_HEADERS, OptionalHeader) + nt->FileHeader.SizeOfOptionalHeader;
    if (!nt->FileHeader.NumberOfSections || nt->FileHeader.NumberOfSections > 32 ||
        !range(sectionOffset, nt->FileHeader.NumberOfSections * sizeof(IMAGE_SECTION_HEADER))) return 0;
    auto* sections = reinterpret_cast<const IMAGE_SECTION_HEADER*>(data.data() + sectionOffset);
    auto offset = [&, sections](DWORD rva, size_t bytes) -> size_t {
        for (WORD index = 0; index < nt->FileHeader.NumberOfSections; ++index) {
            const auto& section = sections[index];
            if (rva >= section.VirtualAddress && rva - section.VirtualAddress < section.SizeOfRawData) {
                size_t delta = rva - section.VirtualAddress;
                size_t start = static_cast<size_t>(section.PointerToRawData) + delta;
                if (bytes <= section.SizeOfRawData - delta && range(start, bytes)) return start;
            }
        }
        return 0;
    };
    const auto& directory = nt->OptionalHeader.DataDirectory[IMAGE_DIRECTORY_ENTRY_EXPORT];
    size_t exports = offset(directory.VirtualAddress, sizeof(IMAGE_EXPORT_DIRECTORY));
    if (!exports) return 0;
    auto* table = reinterpret_cast<const IMAGE_EXPORT_DIRECTORY*>(data.data() + exports);
    if (!table->NumberOfNames || table->NumberOfNames > 64 || !table->NumberOfFunctions || table->NumberOfFunctions > 64) return 0;
    size_t names = offset(table->AddressOfNames, table->NumberOfNames * 4);
    size_t ordinals = offset(table->AddressOfNameOrdinals, table->NumberOfNames * 2);
    size_t functions = offset(table->AddressOfFunctions, table->NumberOfFunctions * 4);
    if (!names || !ordinals || !functions) return 0;
    for (DWORD index = 0; index < table->NumberOfNames; ++index) {
        DWORD nameRva = 0, function = 0;
        WORD ordinal = 0;
        memcpy(&nameRva, data.data() + names + index * 4, 4);
        size_t nameOffset = offset(nameRva, sizeof("TweakloomStartService"));
        if (!nameOffset || memcmp(data.data() + nameOffset, "TweakloomStartService", sizeof("TweakloomStartService"))) continue;
        memcpy(&ordinal, data.data() + ordinals + index * 2, 2);
        if (ordinal >= table->NumberOfFunctions) return 0;
        memcpy(&function, data.data() + functions + ordinal * 4, 4);
        if (function >= nt->OptionalHeader.SizeOfImage || !offset(function, 1) ||
            (function >= directory.VirtualAddress && function - directory.VirtualAddress < directory.Size)) return 0;
        for (WORD s = 0; s < nt->FileHeader.NumberOfSections; ++s) {
            if (function >= sections[s].VirtualAddress && function - sections[s].VirtualAddress < sections[s].SizeOfRawData &&
                (sections[s].Characteristics & IMAGE_SCN_MEM_EXECUTE)) { imageSize = nt->OptionalHeader.SizeOfImage; return function; }
        }
    }
    return 0;
}
void Pending(DWORD targetPid) {
    char row[256];
    int length = snprintf(row, sizeof(row), "{\"status\":\"internal-pending\",\"pid\":%lu,\"targetPid\":%lu,\"targetResident\":true,\"remoteArgumentsRetained\":true}\n",
                          GetCurrentProcessId(), targetPid);
    DWORD written = 0;
    if (length <= 0 || length >= static_cast<int>(sizeof(row)) ||
        !WriteFile(GetStdHandle(STD_OUTPUT_HANDLE), row, static_cast<DWORD>(length), &written, nullptr) ||
        written != static_cast<DWORD>(length)) ExitProcess(1);
}
InternalResult Error(const char* stage, DWORD code = GetLastError()) { return {stage, code ? code : ERROR_INVALID_DATA}; }
bool Write(HANDLE target, void* address, const void* data, SIZE_T size) {
    SIZE_T written = 0;
    return WriteProcessMemory(target, address, data, size, &written) && written == size;
}
} // namespace

InternalResult StartInternal(const HostOptions& options, HANDLE target, HANDLE bootstrapFile,
                             const std::vector<HANDLE>& pins, const std::string& json) {
    if (!SameArchitecture(target)) return Error("internal-machine", ERROR_BAD_EXE_FORMAT);
    std::vector<MODULEENTRY32W> modules;
    if (!Modules(options.targetPid, modules)) return Error("internal-modules");
    for (const auto& module : modules)
        if (!_wcsicmp(module.szModule, kBootstrapName) || !_wcsicmp(module.szModule, BaseName(options.service.path.c_str())))
            return Error("internal-present", ERROR_ALREADY_EXISTS);
    LoaderResult loader = RemoteLoader(target, modules);
    if (!loader.entry) return Error(loader.stage, loader.error);
    DWORD imageSize = 0, entry = BootstrapExport(bootstrapFile, imageSize);
    if (!entry) return Error("bootstrap-export", ERROR_PROC_NOT_FOUND);
    std::wstring mutexName = L"Local\\TweakloomInternal1-" + std::to_wstring(options.targetPid) + L"-" + std::to_wstring(options.targetCreation);
    Scoped incarnation(CreateMutexW(nullptr, TRUE, mutexName.c_str()));
    DWORD mutexError = GetLastError();
    if (!incarnation.value) return Error("internal-fence", mutexError);
    if (mutexError == ERROR_ALREADY_EXISTS) return Error("internal-present", ERROR_ALREADY_EXISTS);
    if (pins.empty() || pins.size() > 512) return Error("internal-pins", ERROR_INVALID_DATA);
    // Publish conservative residency before ANY mutation of the target. Pins
    // and this incarnation fence remain there even if later dispatch fails.
    Pending(options.targetPid);
    HANDLE remoteHandle = nullptr;
    if (!DuplicateHandle(GetCurrentProcess(), incarnation.value, target, &remoteHandle, 0, FALSE, DUPLICATE_SAME_ACCESS))
        return Error("internal-pins");
    for (HANDLE pin : pins)
        if (!DuplicateHandle(GetCurrentProcess(), pin, target, &remoteHandle, 0, FALSE, DUPLICATE_SAME_ACCESS))
            return Error("internal-pins");

    SIZE_T pathBytes = (options.bootstrap.path.size() + 1) * sizeof(wchar_t);
    void* remotePath = VirtualAllocEx(target, nullptr, pathBytes, MEM_COMMIT | MEM_RESERVE, PAGE_READWRITE);
    if (!remotePath) return Error("internal-allocate");
    if (!Write(target, remotePath, options.bootstrap.path.c_str(), pathBytes)) {
        DWORD error = GetLastError(); VirtualFreeEx(target, remotePath, 0, MEM_RELEASE); return Error("internal-write", error);
    }
    Scoped loadThread(CreateRemoteThread(target, nullptr, 0, loader.entry, remotePath, 0, nullptr));
    if (!loadThread.value) {
        DWORD error = GetLastError(); VirtualFreeEx(target, remotePath, 0, MEM_RELEASE); return Error("internal-load-thread", error);
    }
    DWORD waited = WaitForSingleObject(loadThread.value, kInternalWaitMs);
    if (waited != WAIT_OBJECT_0) return Error("internal-load-timeout", waited == WAIT_TIMEOUT ? ERROR_TIMEOUT : GetLastError());
    // Loader returned: only its path allocation can now be reclaimed. HMODULE
    // is pointer-sized; do not interpret the truncated DWORD thread exit code.
    VirtualFreeEx(target, remotePath, 0, MEM_RELEASE);
    modules.clear();
    if (!Modules(options.targetPid, modules)) return Error("internal-modules");
    BYTE* remoteModule = nullptr;
    for (const auto& module : modules) {
        if (!_wcsicmp(module.szModule, kBootstrapName) && SameFile(module.szExePath, options.bootstrap.path.c_str()) && module.modBaseSize == imageSize) {
            if (remoteModule) return Error("internal-bootstrap", ERROR_INVALID_DATA);
            remoteModule = module.modBaseAddr;
        }
    }
    if (!remoteModule) return Error("internal-bootstrap", ERROR_MOD_NOT_FOUND);
    InternalBootstrapBlock block{};
    block.magic = kInternalMagic; block.schema = kInternalSchema; block.bytes = sizeof(block);
    block.jsonBytes = static_cast<DWORD>(json.size());
    if (options.service.path.size() >= 240 || options.service.sha256.size() != 64 || json.empty() || json.size() > 16384)
        return Error("internal-config", ERROR_INVALID_DATA);
    memcpy(block.service, options.service.path.c_str(), (options.service.path.size() + 1) * sizeof(wchar_t));
    memcpy(block.sha256, options.service.sha256.c_str(), 65 * sizeof(wchar_t));
    memcpy(block.json, json.c_str(), json.size() + 1);
    void* remoteBlock = VirtualAllocEx(target, nullptr, sizeof(block), MEM_COMMIT | MEM_RESERVE, PAGE_READWRITE);
    if (!remoteBlock) return Error("internal-allocate");
    if (!Write(target, remoteBlock, &block, sizeof(block))) {
        DWORD error = GetLastError(); VirtualFreeEx(target, remoteBlock, 0, MEM_RELEASE); return Error("internal-write", error);
    }
    Scoped startThread(CreateRemoteThread(target, nullptr, 0,
        reinterpret_cast<LPTHREAD_START_ROUTINE>(remoteModule + entry), remoteBlock, 0, nullptr));
    if (!startThread.value) {
        DWORD error = GetLastError(); VirtualFreeEx(target, remoteBlock, 0, MEM_RELEASE); return Error("internal-start-thread", error);
    }
    // Never release this block once dispatched, even if startup fails or the
    // wrapper thread exits: a service thread may retain block.json forever.
    waited = WaitForSingleObject(startThread.value, kInternalWaitMs);
    if (waited != WAIT_OBJECT_0) return Error("internal-start-timeout", waited == WAIT_TIMEOUT ? ERROR_TIMEOUT : GetLastError());
    SIZE_T read = 0;
    DWORD exitCode = ERROR_GEN_FAILURE;
    if (!GetExitCodeThread(startThread.value, &exitCode) ||
        !ReadProcessMemory(target, remoteBlock, &block, sizeof(block), &read) || read != sizeof(block)) return Error("internal-result");
    if (exitCode || block.phase != 3 || block.win32) return Error("internal-service", block.win32 ? block.win32 : exitCode);
    return {};
}
