#include "input_core.h"
#include "input_io.h"

namespace trainer_input {
class Target {
    Handle process_;
    uint32_t pid_;
    uint64_t created_;
public:
    Target(uint32_t pid, uint64_t created) : process_(OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION | SYNCHRONIZE, FALSE, pid)), pid_(pid), created_(created) {
        if (!process_.valid() || !live()) throw ExitCode::ADMISSION;
    }
    bool live() const {
        if (WaitForSingleObject(process_.value, 0) != WAIT_TIMEOUT) return false;
        FILETIME birth{}, exit{}, kernel{}, user{};
        if (!GetProcessTimes(process_.value, &birth, &exit, &kernel, &user)) return false;
        uint64_t observed = (static_cast<uint64_t>(birth.dwHighDateTime) << 32) | birth.dwLowDateTime;
        return observed == created_;
    }
    bool foreground() const {
        if (!live()) return false;
        HWND window = GetForegroundWindow();
        DWORD foreground_pid = 0;
        if (!window || !GetWindowThreadProcessId(window, &foreground_pid)) return false;
        return foreground_pid == pid_;
    }
    HANDLE handle() const { return process_.value; }
};
struct Runtime {
    Target& target;
    Decision decision;
    std::string ready;
    Channels channels;
    static bool foreground(void* pointer) { return static_cast<Runtime*>(pointer)->target.foreground(); }
    Runtime(Target& selected, Config config)
        : target(selected), decision(std::move(config.bindings)),
          ready("{\"status\":\"ready\",\"pid\":" + std::to_string(config.pid) + "}\n"),
          channels(GetStdHandle(STD_INPUT_HANDLE), GetStdHandle(STD_OUTPUT_HANDLE), foreground, this) {}
    bool gate() {
        if (!target.live()) { channels.request(TARGET_EXIT); return false; }
        return !channels.stopping() && channels.ready() && target.foreground();
    }
};
static Runtime* active = nullptr; // Callback runs only on the installing pump thread.
LRESULT CALLBACK keyboard(int code, WPARAM wparam, LPARAM lparam) {
    if (code == HC_ACTION && active) {
        Runtime& runtime = *active;
        try {
            runtime.decision.dispatch([&] { return runtime.gate(); }, [&] {
                // This is the first read of event kind/key/flags, after target+focus proof.
                const auto* event = reinterpret_cast<const KBDLLHOOKSTRUCT*>(lparam);
                return Event{event->vkCode, wparam == WM_KEYDOWN || wparam == WM_SYSKEYDOWN,
                    wparam == WM_KEYUP || wparam == WM_SYSKEYUP, (event->flags & LLKHF_INJECTED) != 0};
            }, [](unsigned vk) { return (GetAsyncKeyState(static_cast<int>(vk)) & 0x8000) != 0; }, [] {
                unsigned mask = 0;
                if (GetAsyncKeyState(VK_CONTROL) & 0x8000) mask |= 1;
                if (GetAsyncKeyState(VK_MENU) & 0x8000) mask |= 2;
                if (GetAsyncKeyState(VK_SHIFT) & 0x8000) mask |= 4;
                if ((GetAsyncKeyState(VK_LWIN) | GetAsyncKeyState(VK_RWIN)) & 0x8000) mask |= 8;
                return mask;
            }, [&](const Binding& item) { runtime.channels.publish(item.record, true); });
        } catch (...) { runtime.channels.request(RUNTIME); }
    }
    return CallNextHookEx(nullptr, code, wparam, lparam); // Never consumes another application's key.
}
DWORD WINAPI monitor(void* pointer) {
    auto& runtime = *static_cast<Runtime*>(pointer);
    HANDLE wait[] = {runtime.channels.stop_event(), runtime.target.handle()};
    DWORD state = WaitForMultipleObjects(2, wait, FALSE, INFINITE);
    if (state == WAIT_OBJECT_0 + 1) runtime.channels.request(TARGET_EXIT);
    else if (state != WAIT_OBJECT_0) runtime.channels.request(RUNTIME);
    if (WaitForSingleObject(runtime.channels.complete_event(), 1500) != WAIT_OBJECT_0) hard_exit(CLEANUP);
    return 0;
}
int run(Config config) {
    if (GetFileType(GetStdHandle(STD_INPUT_HANDLE)) != FILE_TYPE_PIPE ||
        GetFileType(GetStdHandle(STD_OUTPUT_HANDLE)) != FILE_TYPE_PIPE) return INVALID;
    Target target(config.pid, config.created);
    Runtime runtime(target, std::move(config));
    if (!runtime.channels.start()) { if (!runtime.channels.finish()) hard_exit(CLEANUP); return RUNTIME; }
    Handle guardian(CreateThread(nullptr, 0, monitor, &runtime, 0, nullptr));
    if (!guardian.valid()) {
        runtime.channels.request(RUNTIME);
        if (!runtime.channels.finish()) hard_exit(CLEANUP);
        return RUNTIME;
    }
    MSG message{};
    PeekMessageW(&message, nullptr, WM_USER, WM_USER, PM_NOREMOVE);
    active = &runtime;
    HHOOK hook = SetWindowsHookExW(WH_KEYBOARD_LL, keyboard, GetModuleHandleW(nullptr), 0);
    if (!hook) runtime.channels.request(RUNTIME);
    else if (!target.live()) runtime.channels.request(TARGET_EXIT);
    else if (!runtime.channels.stopping()) runtime.channels.publish(runtime.ready, false, true);
    while (!runtime.channels.stopping()) {
        HANDLE wait[] = {runtime.channels.stop_event(), target.handle()};
        DWORD state = MsgWaitForMultipleObjects(2, wait, FALSE, INFINITE, QS_ALLINPUT);
        if (state == WAIT_OBJECT_0) break;
        if (state == WAIT_OBJECT_0 + 1) { runtime.channels.request(TARGET_EXIT); break; }
        if (state != WAIT_OBJECT_0 + 2) { runtime.channels.request(RUNTIME); break; }
        while (PeekMessageW(&message, nullptr, 0, 0, PM_REMOVE)) {
            if (message.message == WM_QUIT) { runtime.channels.request(OK); break; }
            DispatchMessageW(&message);
        }
    }
    bool unhooked = !hook || UnhookWindowsHookEx(hook);
    active = nullptr;
    if (!runtime.channels.finish()) hard_exit(CLEANUP);
    if (WaitForSingleObject(guardian.value, 500) != WAIT_OBJECT_0) hard_exit(CLEANUP);
    return unhooked ? runtime.channels.reason() : CLEANUP;
}
} // namespace trainer_input
int wmain(int argc, wchar_t** argv) {
    SetErrorMode(SEM_FAILCRITICALERRORS | SEM_NOGPFAULTERRORBOX | SEM_NOOPENFILEERRORBOX);
    try {
        if (argc > 517) return trainer_input::INVALID;
        std::vector<std::wstring> args;
        for (int i = 1; i < argc; ++i) args.emplace_back(argv[i]);
        return trainer_input::run(trainer_input::parse(args));
    } catch (const trainer_input::InvalidInput&) { return trainer_input::INVALID; }
      catch (trainer_input::ExitCode code) { return code; }
      catch (...) { return trainer_input::RUNTIME; }
}
