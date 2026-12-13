// Source-owned in-target bootstrap. Never modifies process-global loader search
// policy, selects a trainer export, unloads native code or terminates the target.
#define WIN32_LEAN_AND_MEAN
#define NOMINMAX
#include <windows.h>
#include <bcrypt.h>
#include "internal.h"
#pragma comment(lib, "bcrypt.lib")

namespace {
volatile LONG entered = 0;
HANDLE serviceFile = INVALID_HANDLE_VALUE; // Retained until target exit.

bool HashService(HANDLE file, const wchar_t* expected) {
    BCRYPT_ALG_HANDLE algorithm = nullptr;
    BCRYPT_HASH_HANDLE hash = nullptr;
    BYTE object[4096], digest[32], chunk[16384];
    DWORD objectBytes = 0, count = 0;
    bool ok = false;
    if (BCryptOpenAlgorithmProvider(&algorithm, BCRYPT_SHA256_ALGORITHM, nullptr, 0) < 0) return false;
    if (BCryptGetProperty(algorithm, BCRYPT_OBJECT_LENGTH, reinterpret_cast<PUCHAR>(&objectBytes),
                          sizeof(objectBytes), &count, 0) >= 0 && objectBytes <= sizeof(object) &&
        BCryptCreateHash(algorithm, &hash, object, objectBytes, nullptr, 0, 0) >= 0) {
        ok = true;
        for (;;) {
            if (!ReadFile(file, chunk, sizeof(chunk), &count, nullptr)) { ok = false; break; }
            if (!count) break;
            if (BCryptHashData(hash, chunk, count, 0) < 0) { ok = false; break; }
        }
        ok = ok && BCryptFinishHash(hash, digest, sizeof(digest), 0) >= 0;
    }
    if (hash) BCryptDestroyHash(hash);
    BCryptCloseAlgorithmProvider(algorithm, 0);
    if (!ok) return false;
    const wchar_t hex[] = L"0123456789abcdef";
    for (DWORD index = 0; index < sizeof(digest); ++index)
        if (expected[index * 2] != hex[digest[index] >> 4] || expected[index * 2 + 1] != hex[digest[index] & 15]) return false;
    return expected[64] == L'\0';
}
DWORD Failure(InternalBootstrapBlock* block, DWORD error) {
    block->win32 = error ? error : ERROR_INVALID_DATA;
    InterlockedExchange(&block->phase, -1);
    return block->win32;
}
bool LoadedIdentity(HMODULE module) {
    wchar_t loaded[512];
    DWORD count = GetModuleFileNameW(module, loaded, 512);
    if (!count || count >= 512) return false;
    HANDLE file = CreateFileW(loaded, FILE_READ_ATTRIBUTES, FILE_SHARE_READ, nullptr, OPEN_EXISTING, 0, nullptr);
    if (file == INVALID_HANDLE_VALUE) return false;
    BY_HANDLE_FILE_INFORMATION expected{}, actual{};
    bool equal = GetFileInformationByHandle(serviceFile, &expected) && GetFileInformationByHandle(file, &actual) &&
        expected.dwVolumeSerialNumber == actual.dwVolumeSerialNumber && expected.nFileIndexHigh == actual.nFileIndexHigh &&
        expected.nFileIndexLow == actual.nFileIndexLow;
    CloseHandle(file);
    return equal;
}
} // namespace

extern "C" __declspec(dllexport) DWORD WINAPI TweakloomStartService(void* argument) {
    auto* block = static_cast<InternalBootstrapBlock*>(argument);
    // Only worker-authored own allocation is accepted by this fixed ABI.
    if (!block || block->magic != kInternalMagic || block->schema != kInternalSchema ||
        block->bytes != sizeof(*block)) return ERROR_INVALID_PARAMETER;
    if (InterlockedCompareExchange(&entered, 1, 0)) return Failure(block, ERROR_ALREADY_EXISTS);
    if (!block->jsonBytes || block->jsonBytes > 16384 || block->json[block->jsonBytes] != '\0' ||
        block->service[239] || block->sha256[64]) return Failure(block, ERROR_INVALID_DATA);
    for (DWORD index = 0; index < block->jsonBytes; ++index)
        if (!block->json[index]) return Failure(block, ERROR_INVALID_DATA);
    InterlockedExchange(&block->phase, 1);
    serviceFile = CreateFileW(block->service, GENERIC_READ, FILE_SHARE_READ, nullptr, OPEN_EXISTING,
                              FILE_FLAG_OPEN_REPARSE_POINT, nullptr);
    if (serviceFile == INVALID_HANDLE_VALUE) return Failure(block, GetLastError());
    if (!HashService(serviceFile, block->sha256)) return Failure(block, ERROR_CRC);
    HMODULE module = LoadLibraryExW(block->service, nullptr,
                                    LOAD_LIBRARY_SEARCH_DLL_LOAD_DIR | LOAD_LIBRARY_SEARCH_SYSTEM32);
    if (!module) return Failure(block, GetLastError());
    if (!LoadedIdentity(module)) return Failure(block, ERROR_INVALID_DLL);
    InterlockedExchange(&block->phase, 2);
    auto start = reinterpret_cast<LPTHREAD_START_ROUTINE>(GetProcAddress(module, "StartTophatServiceThread"));
    if (!start) return Failure(block, GetLastError());
    HMODULE owner = nullptr;
    if (!GetModuleHandleExW(GET_MODULE_HANDLE_EX_FLAG_FROM_ADDRESS | GET_MODULE_HANDLE_EX_FLAG_UNCHANGED_REFCOUNT,
                           reinterpret_cast<LPCWSTR>(start), &owner) || owner != module)
        return Failure(block, ERROR_INVALID_ADDRESS);
    HANDLE thread = CreateThread(nullptr, 0, start, block->json, 0, nullptr);
    if (!thread) return Failure(block, GetLastError());
    CloseHandle(thread);
    block->win32 = ERROR_SUCCESS;
    InterlockedExchange(&block->phase, 3);
    return ERROR_SUCCESS;
}
#ifdef _M_IX86
#pragma comment(linker, "/EXPORT:TweakloomStartService=_TweakloomStartService@4")
#endif

BOOL WINAPI DllMain(HINSTANCE, DWORD reason, void*) {
#ifdef HANG_BOOT_ATTACH
    if (reason == DLL_PROCESS_ATTACH) Sleep(INFINITE); // Authored test build only.
#else
    (void)reason;
#endif
    return TRUE;
}
