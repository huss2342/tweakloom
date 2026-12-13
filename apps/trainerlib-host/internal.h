#pragma once
#include <windows.h>
#include <cstddef>

constexpr DWORD kInternalMagic = 0x544c4931; // TLI1
constexpr DWORD kInternalSchema = 1;
constexpr DWORD kInternalWaitMs = 3000;
constexpr DWORD kBootstrapMaxBytes = 1024 * 1024;
#ifdef _WIN64
constexpr wchar_t kBootstrapName[] = L"tweakloom-trainerlib-bootstrap-x64.dll";
#else
constexpr wchar_t kBootstrapName[] = L"tweakloom-trainerlib-bootstrap-x86.dll";
#endif

// No pointers, architecture-sized integers, handles or caller-selected export.
// Remote bytes remain allocated until target exit after invocation begins.
struct InternalBootstrapBlock {
    DWORD magic;
    DWORD schema;
    DWORD bytes;
    DWORD jsonBytes;
    volatile LONG phase;
    DWORD win32;
    wchar_t service[240];
    wchar_t sha256[65];
    char json[16385];
};
static_assert(sizeof(wchar_t) == 2, "Windows UTF16 ABI required");
static_assert(sizeof(InternalBootstrapBlock) == 17020, "Fixed cross-build ABI");
static_assert(offsetof(InternalBootstrapBlock, phase) == 16, "Phase ABI");
