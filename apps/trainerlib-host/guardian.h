#pragma once
#include <windows.h>
#include <string>
#include <vector>

// Internal executable interfaces; no user-selected callback or child image.
struct HostPin {
    std::wstring path;
    std::wstring sha256;
};
struct HostOptions {
    HostPin service;
    bool inProcess = false;
    HostPin bootstrap;
    std::vector<HostPin> dependencies;
    DWORD targetPid = 0;
    ULONGLONG targetCreation = 0;
};
// Returns a bounded fixed failure-stage literal, or nullptr on success.
const char* ParseHostOptions(int argc, wchar_t** argv, int first, HostOptions& options);
bool PinGuardianImage(const std::wstring& path, std::vector<HANDLE>& pins);
int GuardianMain(int argc, wchar_t** argv);
