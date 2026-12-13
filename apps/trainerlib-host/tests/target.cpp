// Authored read-only identity fixture: waits for stdin EOF, never a game.
#define WIN32_LEAN_AND_MEAN
#include <windows.h>

int wmain(int argc, wchar_t** argv) {
    char byte;
    DWORD count;
    while (ReadFile(GetStdHandle(STD_INPUT_HANDLE), &byte, 1, &count, nullptr) && count) {}
    return argc == 2 && !lstrcmpW(argv[1], L"exit259") ? 259 : 0;
}
