// Authored test harness: outer Job admits this launcher + guardian only.
// The guardian must fail closed when its own suspended worker cannot start.
#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#include <string>

int wmain(int argc, wchar_t** argv) {
    if (argc != 7) return 90;
    HANDLE job = CreateJobObjectW(nullptr, nullptr);
    if (!job) return 91;
    JOBOBJECT_EXTENDED_LIMIT_INFORMATION limits{};
    limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_ACTIVE_PROCESS | JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
    limits.BasicLimitInformation.ActiveProcessLimit = 2;
    if (!SetInformationJobObject(job, JobObjectExtendedLimitInformation, &limits, sizeof(limits)) ||
        !AssignProcessToJobObject(job, GetCurrentProcess())) return 92;
    std::wstring command;
    for (int i = 1; i < argc; ++i) {
        if (i > 1) command += L" ";
        command += L"\"" + std::wstring(argv[i]) + L"\"";
    }
    STARTUPINFOW startup{};
    startup.cb = sizeof(startup);
    startup.dwFlags = STARTF_USESTDHANDLES;
    startup.hStdInput = GetStdHandle(STD_INPUT_HANDLE);
    startup.hStdOutput = GetStdHandle(STD_OUTPUT_HANDLE);
    startup.hStdError = GetStdHandle(STD_ERROR_HANDLE);
    PROCESS_INFORMATION process{};
    if (!CreateProcessW(argv[1], command.data(), nullptr, nullptr, TRUE, DETACHED_PROCESS, nullptr, nullptr, &startup, &process)) return 93;
    CloseHandle(process.hThread);
    if (WaitForSingleObject(process.hProcess, 6000) != WAIT_OBJECT_0) return 94;
    DWORD exitCode = 95;
    GetExitCodeProcess(process.hProcess, &exitCode);
    CloseHandle(process.hProcess);
    // Closing job while this launcher is itself a member would terminate it;
    // ExitProcess preserves the guardian status and closes every handle.
    ExitProcess(exitCode);
}
