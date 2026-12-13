#define WIN32_LEAN_AND_MEAN
#include <windows.h>

int wmain() {
    wchar_t path[1024];
    if (!GetModuleFileNameW(nullptr, path, 1000)) return 1;
    wchar_t* slash = path;
    for (wchar_t* p = path; *p; ++p) if (*p == L'\\') slash = p + 1;
    lstrcpyW(slash, L"spawned.marker");
    HANDLE file = CreateFileW(path, GENERIC_WRITE, FILE_SHARE_READ, nullptr, CREATE_NEW, FILE_ATTRIBUTE_NORMAL, nullptr);
    if (file == INVALID_HANDLE_VALUE) return 1;
    CloseHandle(file);
    return 0;
}
