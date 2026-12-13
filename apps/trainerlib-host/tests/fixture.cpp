#define WIN32_LEAN_AND_MEAN
#include <windows.h>

static wchar_t modulePath[1024];

static void Marker(const wchar_t* variable, const void* bytes, DWORD size) {
    wchar_t path[1024];
    lstrcpyW(path, modulePath);
    wchar_t* slash = path;
    for (wchar_t* p = path; *p; ++p) if (*p == L'\\') slash = p + 1;
    lstrcpyW(slash, variable);
    HANDLE file = CreateFileW(path, GENERIC_WRITE, FILE_SHARE_READ, nullptr, CREATE_NEW, FILE_ATTRIBUTE_NORMAL, nullptr);
    if (file == INVALID_HANDLE_VALUE) return;
    DWORD written;
    WriteFile(file, bytes, size, &written, nullptr);
    CloseHandle(file);
}

#ifndef MISSING_EXPORT
extern "C" __declspec(dllexport) DWORD WINAPI StartTophatServiceThread(void* config) {
    const char* bytes = static_cast<const char*>(config);
    DWORD processId = GetCurrentProcessId();
    Marker(L"process.marker", &processId, sizeof(processId));
    DWORD length = 0;
    while (length <= 16384 && bytes[length]) ++length;
#ifdef DENY_CHILD
    wchar_t child[1024];
    lstrcpyW(child, modulePath);
    wchar_t* slash = child;
    for (wchar_t* p = child; *p; ++p) if (*p == L'\\') slash = p + 1;
    lstrcpyW(slash, L"fixture-child.exe");
    STARTUPINFOW startup{};
    startup.cb = sizeof(startup);
    PROCESS_INFORMATION process{};
    BOOL created = CreateProcessW(child, nullptr, nullptr, nullptr, FALSE, CREATE_NO_WINDOW, nullptr, nullptr, &startup, &process);
    DWORD error = created ? 0 : GetLastError();
    if (created) { CloseHandle(process.hThread); CloseHandle(process.hProcess); }
    Marker(L"child-creation.marker", &error, sizeof(error));
#endif
    DWORD secret = GetEnvironmentVariableW(L"TWEAKLOOM_FAKE_SECRET", nullptr, 0);
    Marker(L"environment.marker", &secret, sizeof(secret));
    if (length <= 16384) Marker(L"config.marker", bytes, length + 1);
#ifdef DELAYED_READ
    wchar_t release[1024];
    lstrcpyW(release, modulePath);
    wchar_t* releaseName = release;
    for (wchar_t* p = release; *p; ++p) if (*p == L'\\') releaseName = p + 1;
    lstrcpyW(releaseName, L"release.marker");
    for (int attempt = 0; attempt < 3000 && GetFileAttributesW(release) == INVALID_FILE_ATTRIBUTES; ++attempt) Sleep(10);
    Marker(L"late-config.marker", bytes, length + 1); // Borrowed pointer, after worker exit.
    lstrcpyW(releaseName, L"dependencies\\delayed-dependency.dll");
    HMODULE dependency = LoadLibraryExW(release, nullptr, LOAD_LIBRARY_SEARCH_DLL_LOAD_DIR | LOAD_LIBRARY_SEARCH_SYSTEM32);
    DWORD dependencyError = dependency ? 0 : GetLastError();
    Marker(L"late-dependency-result.marker", &dependencyError, sizeof(dependencyError));
#endif
#ifdef OUTPUT_FLOOD
    char chunk[4096];
    for (char& c : chunk) c = 'x';
    for (int i = 0; i < 256; ++i) {
        DWORD written;
        if (!WriteFile(GetStdHandle(i % 2 ? STD_ERROR_HANDLE : STD_OUTPUT_HANDLE), chunk, sizeof(chunk), &written, nullptr)) break;
    }
#endif
    return 0;
}
#ifdef _M_IX86
#pragma comment(linker, "/EXPORT:StartTophatServiceThread=_StartTophatServiceThread@4")
#endif
#endif

BOOL WINAPI DllMain(HINSTANCE module, DWORD reason, void*) {
    if (reason == DLL_PROCESS_ATTACH) {
        GetModuleFileNameW(module, modulePath, 1000);
        Marker(L"loaded.marker", "loaded", 6);
#ifdef HANG_ATTACH
        Sleep(INFINITE);
#endif
    }
#ifdef HANG_DETACH
    if (reason == DLL_PROCESS_DETACH) Sleep(INFINITE);
#endif
#ifdef REFUSE_LOAD
    if (reason == DLL_PROCESS_ATTACH) return FALSE;
#endif
    return TRUE;
}
