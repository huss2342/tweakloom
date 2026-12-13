#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#include <cstdio>

static HWND owned = nullptr;
LRESULT CALLBACK window_proc(HWND window, UINT message, WPARAM wparam, LPARAM lparam) {
    if (message == WM_CLOSE) { DestroyWindow(window); return 0; }
    if (message == WM_DESTROY) { PostQuitMessage(0); return 0; }
    return DefWindowProcW(window, message, wparam, lparam);
}
DWORD WINAPI stop_reader(void*) {
    char value = 0; DWORD size = 0;
    while (ReadFile(GetStdHandle(STD_INPUT_HANDLE), &value, 1, &size, nullptr) && size)
        if (value == '\n') break;
    PostMessageW(owned, WM_CLOSE, 0, 0);
    return 0;
}
int wmain() {
    WNDCLASSW type{};
    type.hInstance = GetModuleHandleW(nullptr); type.lpfnWndProc = window_proc;
    type.lpszClassName = L"TweakloomOwnedInputFixture";
    if (!RegisterClassW(&type)) return 1;
    owned = CreateWindowW(type.lpszClassName, L"Owned trainer input fixture", WS_OVERLAPPEDWINDOW,
        40, 40, 320, 160, nullptr, nullptr, type.hInstance, nullptr);
    if (!owned) return 2;
    FILETIME birth{}, exit{}, kernel{}, user{};
    if (!GetProcessTimes(GetCurrentProcess(), &birth, &exit, &kernel, &user)) return 3;
    auto created = (static_cast<unsigned long long>(birth.dwHighDateTime) << 32) | birth.dwLowDateTime;
    char report[256]{};
    int length = sprintf_s(report, "{\"pid\":%lu,\"created\":\"%llu\",\"hwnd\":\"%llu\"}\n",
        GetCurrentProcessId(), created, reinterpret_cast<unsigned long long>(owned));
    DWORD done = 0;
    if (!WriteFile(GetStdHandle(STD_OUTPUT_HANDLE), report, static_cast<DWORD>(length), &done, nullptr)) return 4;
    HANDLE input = CreateThread(nullptr, 0, stop_reader, nullptr, 0, nullptr);
    if (!input) return 5;
    MSG message{};
    while (GetMessageW(&message, nullptr, 0, 0) > 0) { TranslateMessage(&message); DispatchMessageW(&message); }
    CancelSynchronousIo(input); WaitForSingleObject(input, 500); CloseHandle(input);
    return 0;
}
