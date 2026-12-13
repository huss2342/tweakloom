// Self-authored delayed-load marker; no target fields or unknown entry points.
#define WIN32_LEAN_AND_MEAN
#include <windows.h>

BOOL WINAPI DllMain(HINSTANCE module, DWORD reason, void*) {
    if (reason == DLL_PROCESS_ATTACH) {
        wchar_t path[1024];
        if (!GetModuleFileNameW(module, path, 1000)) return FALSE;
        wchar_t* name = path;
        for (wchar_t* p = path; *p; ++p) if (*p == L'\\') name = p + 1;
        lstrcpyW(name, L"dependency-loaded.marker");
        HANDLE file = CreateFileW(path, GENERIC_WRITE, FILE_SHARE_READ, nullptr, CREATE_NEW, FILE_ATTRIBUTE_NORMAL, nullptr);
        if (file != INVALID_HANDLE_VALUE) {
            DWORD written = 0;
            WriteFile(file, "admitted", 8, &written, nullptr);
            CloseHandle(file);
        }
    }
    return TRUE;
}
