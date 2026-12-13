// Authored I/O-only fixture. No hook, key data, original target or trainer code.
#include "../input_io.h"
#include <cstdio>
using namespace trainer_input;
static bool allow(void*) { return true; }
int main() {
    Channels channels(GetStdHandle(STD_INPUT_HANDLE), GetStdHandle(STD_OUTPUT_HANDLE), allow, nullptr);
    const std::string record = "{\"controlId\":\"" + std::string(160, 'x') + "\",\"kind\":\"shortcut\"}\n";
    if (!channels.start(false)) return RUNTIME;
    while (!channels.stopping()) {
        if (channels.pending() >= 32) { Sleep(1); continue; }
        channels.publish(record, true);
    }
    if (!channels.finish()) hard_exit(CLEANUP);
    char report[128]{};
    int size = sprintf_s(report, "{\"reserved\":%llu,\"reason\":%d}\n",
        static_cast<unsigned long long>(channels.reserved()), channels.reason());
    DWORD done = 0;
    WriteFile(GetStdHandle(STD_ERROR_HANDLE), report, static_cast<DWORD>(size), &done, nullptr);
    return channels.reason();
}
