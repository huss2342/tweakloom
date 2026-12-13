#define WIN32_LEAN_AND_MEAN
#define NOMINMAX
#include "guardian.h"
#include <algorithm>
#include <array>
#include <atomic>
#include <cstdio>
#include <map>
#include <intrin.h>

namespace {
constexpr DWORD kInputLimit = 32768;
constexpr DWORD kOutputLimit = 65536 - 512; // Reserve two bounded guardian records.
constexpr DWORD kGraceMs = 2000;
constexpr DWORD kRetirementMs = 2000;
constexpr DWORD kDrainMs = 500;

[[noreturn]] void Finish(DWORD code) {
    // Guardian contains only owned pumps/system libraries. Skip DLL detach to
    // avoid a pending-I/O thread's loader/CRT lock delaying Job-handle closure.
    TerminateProcess(GetCurrentProcess(), code);
    __fastfail(FAST_FAIL_FATAL_APP_EXIT);
}

// All pump state and buffers remain allocated until ExitProcess. No pending
// synchronous I/O can outlive a stack buffer or an independently freed context.
struct Guardian {
    HANDLE job = nullptr;
    HANDLE worker = nullptr;
    HANDLE workerThread = nullptr;
    HANDLE childInput = nullptr;
    HANDLE childOutput = nullptr;
    HANDLE childError = nullptr;
    HANDLE dataReady = nullptr;
    HANDLE inputEof = nullptr;
    HANDLE failure = nullptr;
    HANDLE startGate = nullptr;
    std::array<HANDLE, 4> pumps{};
    std::array<char, kInputLimit> input{};
    std::atomic<DWORD> published{0};
    std::atomic<bool> eof{false};
    std::atomic<DWORD> outputBytes{0};
    std::atomic<bool> failed{false};
    std::atomic<DWORD> failureCode{ERROR_BROKEN_PIPE};
    std::atomic<const char*> failureStage{"guardian-pipe"};
    std::vector<HANDLE> imagePins;
};

void SignalFailure(Guardian* state, const char* stage, DWORD error) {
    bool expected = false;
    if (!state->failed.compare_exchange_strong(expected, true)) return;
    state->failureCode.store(error);
    state->failureStage.store(stage);
    SetEvent(state->failure);
    // Enforce the limit even if the supervisor concurrently observes exit/EOF.
    if (state->job) TerminateJobObject(state->job, error ? error : 1);
}

bool WriteAll(HANDLE destination, const char* bytes, DWORD count) {
    while (count) {
        DWORD written = 0;
        if (!WriteFile(destination, bytes, count, &written, nullptr) || !written) return false;
        bytes += written;
        count -= written;
    }
    return true;
}

struct FailureRecord { const char* stage; DWORD error; };
DWORD WINAPI WriteFailure(void* parameter) {
    const auto* record = static_cast<FailureRecord*>(parameter);
    char line[256];
    int count = snprintf(line, sizeof(line),
        "{\"status\":\"start-failed\",\"stage\":\"%s\",\"win32\":%lu,\"pid\":%lu}\n",
        record->stage, record->error, GetCurrentProcessId());
    if (count > 0 && count < static_cast<int>(sizeof(line)))
        WriteAll(GetStdHandle(STD_OUTPUT_HANDLE), line, static_cast<DWORD>(count));
    return 0;
}

void BoundedFailureRecord(const char* stage, DWORD error) {
    auto* record = new FailureRecord{stage, error};
    HANDLE writer = CreateThread(nullptr, 0, WriteFailure, record, 0, nullptr);
    if (writer) {
        WaitForSingleObject(writer, 100);
        CancelSynchronousIo(writer);
        CloseHandle(writer);
    }
    // record intentionally survives even when the output pipe remains blocked.
}

[[noreturn]] void Abort(Guardian* state, const char* stage, DWORD error) {
    if (state && state->job) TerminateJobObject(state->job, error ? error : 1);
    // If Job assignment failed, this is still the exact suspended child we
    // created, never a PID lookup or a foreign process.
    if (state && state->worker) {
        TerminateProcess(state->worker, error ? error : 1);
        WaitForSingleObject(state->worker, kRetirementMs);
    }
    BoundedFailureRecord(stage, error);
    Finish(1); // OS closes non-inherited Job and all pending pump handles.
}

DWORD WINAPI ReadParent(void* context) {
    auto* state = static_cast<Guardian*>(context);
    DWORD used = 0;
    for (;;) {
        char excess;
        DWORD received = 0;
        DWORD remaining = kInputLimit - used;
        bool ok = ReadFile(GetStdHandle(STD_INPUT_HANDLE), remaining ? state->input.data() + used : &excess,
                           std::min<DWORD>(remaining ? remaining : 1, 4096), &received, nullptr) != FALSE;
        if (!ok || !received) {
            if (!ok && GetLastError() != ERROR_BROKEN_PIPE) {
                SignalFailure(state, "guardian-input", GetLastError());
                return 0;
            }
            state->eof.store(true, std::memory_order_release);
            SetEvent(state->dataReady);
            SetEvent(state->inputEof);
            return 0;
        }
        if (!remaining) {
            SignalFailure(state, "guardian-input-limit", ERROR_BUFFER_OVERFLOW);
            return 0;
        }
        used += received;
        state->published.store(used, std::memory_order_release);
        SetEvent(state->dataReady);
    }
}

DWORD WINAPI WriteWorker(void* context) {
    auto* state = static_cast<Guardian*>(context);
    DWORD sent = 0;
    for (;;) {
        DWORD available = state->published.load(std::memory_order_acquire);
        if (sent < available) {
            if (!WriteAll(state->childInput, state->input.data() + sent, available - sent)) {
                SignalFailure(state, "guardian-input-pipe", GetLastError());
                return 0;
            }
            sent = available;
            continue;
        }
        if (state->eof.load(std::memory_order_acquire)) {
            // Reader may have published final bytes immediately before EOF.
            if (sent != state->published.load(std::memory_order_acquire)) continue;
            CloseHandle(state->childInput);
            return 0;
        }
        WaitForSingleObject(state->dataReady, INFINITE);
    }
}

struct OutputPump {
    Guardian* state;
    HANDLE source;
    HANDLE destination;
    char prefix[256]{};
    DWORD prefixLength = 0;
};

DWORD WINAPI ForwardOutput(void* context) {
    auto* pump = static_cast<OutputPump*>(context);
    Guardian* state = pump->state;
    WaitForSingleObject(state->startGate, INFINITE);
    if (pump->prefixLength && !WriteAll(pump->destination, pump->prefix, pump->prefixLength)) {
        SignalFailure(state, "guardian-output", GetLastError());
        return 0;
    }
    std::array<char, 4096> bytes{};
    for (;;) {
        DWORD count = 0;
        if (!ReadFile(pump->source, bytes.data(), static_cast<DWORD>(bytes.size()), &count, nullptr)) {
            if (GetLastError() != ERROR_BROKEN_PIPE) SignalFailure(state, "guardian-output", GetLastError());
            return 0;
        }
        if (!count) return 0;
        DWORD previous = state->outputBytes.fetch_add(count);
        if (previous > kOutputLimit || count > kOutputLimit - previous) {
            SignalFailure(state, "guardian-output-limit", ERROR_BUFFER_OVERFLOW);
            return 0;
        }
        if (!WriteAll(pump->destination, bytes.data(), count)) {
            SignalFailure(state, "guardian-output", GetLastError());
            return 0;
        }
    }
}

bool Pipe(HANDLE& read, HANDLE& write, bool childReads) {
    SECURITY_ATTRIBUTES attributes{sizeof(SECURITY_ATTRIBUTES), nullptr, TRUE};
    if (!CreatePipe(&read, &write, &attributes, 65536)) return false;
    return SetHandleInformation(childReads ? write : read, HANDLE_FLAG_INHERIT, 0) != FALSE;
}

struct EnvironmentLess {
    bool operator()(const std::wstring& left, const std::wstring& right) const {
        return _wcsicmp(left.c_str(), right.c_str()) < 0;
    }
};

std::wstring ChildEnvironment() {
    std::map<std::wstring, std::wstring, EnvironmentLess> values;
    wchar_t windows[MAX_PATH];
    UINT size = GetWindowsDirectoryW(windows, MAX_PATH);
    if (!size || size >= MAX_PATH) return {};
    values[L"SystemRoot"] = windows;
    values[L"WINDIR"] = windows;
    for (const wchar_t* name : {L"TEMP", L"TMP", L"LOCALAPPDATA", L"APPDATA", L"USERPROFILE", L"ProgramData",
                                L"ProgramFiles", L"ProgramFiles(x86)", L"CommonProgramFiles", L"CommonProgramFiles(x86)",
                                L"PROCESSOR_ARCHITECTURE", L"NUMBER_OF_PROCESSORS"}) {
        DWORD length = GetEnvironmentVariableW(name, nullptr, 0);
        if (!length) continue;
        if (length > 32768) return {};
        std::vector<wchar_t> value(length);
        DWORD actual = GetEnvironmentVariableW(name, value.data(), length);
        if (!actual || actual >= length) return {};
        values[name] = value.data();
    }
    std::wstring block;
    for (const auto& entry : values) {
        block += entry.first + L"=" + entry.second;
        block.push_back(L'\0');
    }
    block.push_back(L'\0');
    return block;
}
} // namespace

int GuardianMain(int argc, wchar_t** argv) {
    auto* state = new Guardian;
    HostOptions options;
    if (ParseHostOptions(argc, argv, 2, options)) Abort(state, "guardian-arguments", ERROR_INVALID_PARAMETER);
    const std::wstring& service = options.service.path;
    const std::wstring& digest = options.service.sha256;
    wchar_t image[512];
    DWORD imageLength = GetModuleFileNameW(nullptr, image, 512);
    if (!imageLength || imageLength >= 512 || !PinGuardianImage(image, state->imagePins))
        Abort(state, "guardian-image", ERROR_ACCESS_DENIED);

    state->job = CreateJobObjectW(nullptr, nullptr);
    if (!state->job) Abort(state, "guardian-job", GetLastError());
    JOBOBJECT_EXTENDED_LIMIT_INFORMATION limits{};
    limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE | JOB_OBJECT_LIMIT_ACTIVE_PROCESS;
    limits.BasicLimitInformation.ActiveProcessLimit = 1;
    if (!SetInformationJobObject(state->job, JobObjectExtendedLimitInformation, &limits, sizeof(limits)))
        Abort(state, "guardian-job-limits", GetLastError());

    HANDLE inputRead = nullptr, outputWrite = nullptr, errorWrite = nullptr;
    if (!Pipe(inputRead, state->childInput, true) || !Pipe(state->childOutput, outputWrite, false) ||
        !Pipe(state->childError, errorWrite, false)) Abort(state, "guardian-pipes", GetLastError());
    std::array<HANDLE, 3> inherited{inputRead, outputWrite, errorWrite};
    SIZE_T attributeBytes = 0;
    InitializeProcThreadAttributeList(nullptr, 2, 0, &attributeBytes);
    if (!attributeBytes || attributeBytes > 65536) Abort(state, "guardian-attributes", ERROR_INVALID_DATA);
    std::vector<BYTE> attributes(attributeBytes);
    auto* attributeList = reinterpret_cast<LPPROC_THREAD_ATTRIBUTE_LIST>(attributes.data());
    if (!InitializeProcThreadAttributeList(attributeList, 2, 0, &attributeBytes))
        Abort(state, "guardian-attributes", GetLastError());
    DWORD childPolicy = PROCESS_CREATION_CHILD_PROCESS_RESTRICTED;
    if (!UpdateProcThreadAttribute(attributeList, 0, PROC_THREAD_ATTRIBUTE_HANDLE_LIST,
                                   inherited.data(), sizeof(inherited), nullptr, nullptr) ||
        !UpdateProcThreadAttribute(attributeList, 0, PROC_THREAD_ATTRIBUTE_CHILD_PROCESS_POLICY,
                                   &childPolicy, sizeof(childPolicy), nullptr, nullptr))
        Abort(state, "guardian-attributes", GetLastError());
    STARTUPINFOEXW startup{};
    startup.StartupInfo.cb = sizeof(startup);
    startup.StartupInfo.dwFlags = STARTF_USESTDHANDLES;
    startup.StartupInfo.hStdInput = inputRead;
    startup.StartupInfo.hStdOutput = outputWrite;
    startup.StartupInfo.hStdError = errorWrite;
    startup.lpAttributeList = attributeList;
    std::wstring command = L"\"" + std::wstring(image) + L"\" --service \"" + service + L"\" --sha256 " + digest;
    if (options.inProcess)
        command += L" --in-process --bootstrap \"" + options.bootstrap.path + L"\" --bootstrap-sha256 " + options.bootstrap.sha256;
    for (const HostPin& pin : options.dependencies)
        command += L" --pin \"" + pin.path + L"\" " + pin.sha256;
    if (options.targetPid)
        command += L" --target " + std::to_wstring(options.targetPid) + L" " + std::to_wstring(options.targetCreation);
    std::wstring environment = ChildEnvironment();
    if (environment.empty()) Abort(state, "guardian-environment", ERROR_INVALID_DATA);
    PROCESS_INFORMATION process{};
    if (!CreateProcessW(image, command.data(), nullptr, nullptr, TRUE,
                        CREATE_SUSPENDED | DETACHED_PROCESS | EXTENDED_STARTUPINFO_PRESENT | CREATE_UNICODE_ENVIRONMENT,
                        environment.data(), nullptr, &startup.StartupInfo, &process))
        Abort(state, "guardian-create", GetLastError());
    state->worker = process.hProcess;
    state->workerThread = process.hThread;
    DeleteProcThreadAttributeList(attributeList);
    CloseHandle(inputRead);
    CloseHandle(outputWrite);
    CloseHandle(errorWrite);
    if (!AssignProcessToJobObject(state->job, state->worker)) Abort(state, "guardian-assign", GetLastError());
    state->dataReady = CreateEventW(nullptr, FALSE, FALSE, nullptr);
    state->inputEof = CreateEventW(nullptr, TRUE, FALSE, nullptr);
    state->failure = CreateEventW(nullptr, TRUE, FALSE, nullptr);
    state->startGate = CreateEventW(nullptr, TRUE, FALSE, nullptr);
    if (!state->dataReady || !state->inputEof || !state->failure || !state->startGate)
        Abort(state, "guardian-events", GetLastError());
    auto* output = new OutputPump{state, state->childOutput, GetStdHandle(STD_OUTPUT_HANDLE)};
    int prefix = snprintf(output->prefix, sizeof(output->prefix),
        "{\"status\":\"guarded\",\"pid\":%lu,\"workerPid\":%lu}\n", GetCurrentProcessId(), process.dwProcessId);
    if (prefix <= 0 || prefix >= static_cast<int>(sizeof(output->prefix))) Abort(state, "guardian-record", ERROR_INVALID_DATA);
    output->prefixLength = static_cast<DWORD>(prefix);
    auto* error = new OutputPump{state, state->childError, GetStdHandle(STD_ERROR_HANDLE)};
    state->pumps[0] = CreateThread(nullptr, 0, ReadParent, state, 0, nullptr);
    state->pumps[1] = CreateThread(nullptr, 0, WriteWorker, state, 0, nullptr);
    state->pumps[2] = CreateThread(nullptr, 0, ForwardOutput, output, 0, nullptr);
    state->pumps[3] = CreateThread(nullptr, 0, ForwardOutput, error, 0, nullptr);
    for (HANDLE pump : state->pumps) if (!pump) Abort(state, "guardian-pump", GetLastError());
    if (ResumeThread(state->workerThread) == static_cast<DWORD>(-1)) Abort(state, "guardian-resume", GetLastError());
    SetEvent(state->startGate);

    HANDLE events[]{state->worker, state->failure, state->inputEof};
    DWORD event = WaitForMultipleObjects(3, events, FALSE, INFINITE);
    bool forced = false;
    if (event == WAIT_OBJECT_0 + 1)
        Abort(state, state->failureStage.load(), state->failureCode.load());
    if (event == WAIT_OBJECT_0 + 2) {
        if (WaitForSingleObject(state->worker, kGraceMs) != WAIT_OBJECT_0) {
            forced = true;
            TerminateJobObject(state->job, ERROR_TIMEOUT);
            if (WaitForSingleObject(state->worker, kRetirementMs) != WAIT_OBJECT_0)
                Abort(state, "guardian-retirement", ERROR_TIMEOUT);
        }
    } else if (event != WAIT_OBJECT_0) Abort(state, "guardian-wait", GetLastError());
    DWORD exitCode = 1;
    GetExitCodeProcess(state->worker, &exitCode);
    HANDLE outputs[]{state->pumps[2], state->pumps[3]};
    WaitForMultipleObjects(2, outputs, TRUE, kDrainMs);
    if (WaitForSingleObject(state->failure, 0) == WAIT_OBJECT_0)
        Abort(state, state->failureStage.load(), state->failureCode.load());
    for (HANDLE pump : state->pumps) CancelSynchronousIo(pump);
    if (forced) BoundedFailureRecord("guardian-timeout", ERROR_TIMEOUT);
    Finish(forced ? 1 : exitCode);
}
