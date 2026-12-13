#pragma once
#ifndef WIN32_LEAN_AND_MEAN
#define WIN32_LEAN_AND_MEAN
#endif
#ifndef NOMINMAX
#define NOMINMAX
#endif
#include <windows.h>
#include <intrin.h>
#include "input_core.h"

namespace trainer_input {
enum ExitCode { OK = 0, INVALID = 2, ADMISSION = 3, TARGET_EXIT = 4, OUTPUT_FULL = 5, OUTPUT_FAILED = 6, RUNTIME = 7, CLEANUP = 8 };
[[noreturn]] inline void hard_exit(unsigned code) {
    TerminateProcess(GetCurrentProcess(), code);
    __fastfail(7);
}
struct Handle {
    HANDLE value = nullptr;
    Handle() = default;
    explicit Handle(HANDLE h) : value(h) {}
    Handle(const Handle&) = delete;
    Handle& operator=(const Handle&) = delete;
    ~Handle() { if (valid()) CloseHandle(value); }
    bool valid() const { return value && value != INVALID_HANDLE_VALUE; }
};
struct ChannelFailure {};
class Channels {
    Handle stop_{CreateEventW(nullptr, TRUE, FALSE, nullptr)};
    Handle wake_{CreateEventW(nullptr, FALSE, FALSE, nullptr)};
    Handle complete_{CreateEventW(nullptr, TRUE, FALSE, nullptr)};
    Handle writer_, reader_;
    HANDLE input_, output_;
    bool (*focused_)(void*);
    void* context_;
    ActionQueue<64> queue_;
    OutputBudget budget_;
    std::atomic<int> reason_{-1};
    std::atomic<bool> ready_sent_{false};
    bool finished_ = false;
    static bool retire(HANDLE thread) {
        ULONGLONG deadline = GetTickCount64() + 500;
        do {
            // An operation can enter ReadFile/WriteFile just after an earlier
            // cancellation found no pending I/O. Keep canceling until retirement.
            CancelSynchronousIo(thread);
            DWORD result = WaitForSingleObject(thread, 10);
            if (result == WAIT_OBJECT_0) return true;
            if (result != WAIT_TIMEOUT) return false;
        } while (GetTickCount64() < deadline);
        return false;
    }
    static DWORD WINAPI writer(void* pointer) { return static_cast<Channels*>(pointer)->write_loop(); }
    static DWORD WINAPI reader(void* pointer) { return static_cast<Channels*>(pointer)->read_loop(); }
    DWORD read_loop() {
        constexpr char command[] = "stop\n";
        size_t offset = 0;
        while (!stopping()) {
            char value = 0; DWORD size = 0;
            if (!ReadFile(input_, &value, 1, &size, nullptr) || !size) { request(OK); return 0; }
            if (value != command[offset]) { request(INVALID); return 0; }
            if (++offset == sizeof(command) - 1) { request(OK); return 0; }
        }
        return 0;
    }
    DWORD write_loop() {
        while (!stopping()) {
            ActionRecord item;
            while (!stopping() && queue_.pop(item)) {
                if (item.focused && (!focused_ || !focused_(context_))) continue;
                const std::string& text = *item.text;
                if (stopping()) break;
                DWORD size = 0;
                // One bounded record per write. A partial record fails closed;
                // it is never concatenated with a later action after a focus change.
                if (!WriteFile(output_, text.data(), static_cast<DWORD>(text.size()), &size, nullptr) || size != text.size()) {
                    if (!stopping()) request(OUTPUT_FAILED);
                    return 0;
                }
                if (item.ready) ready_sent_.store(true, std::memory_order_release);
            }
            HANDLE wait[] = {stop_.value, wake_.value};
            if (WaitForMultipleObjects(2, wait, FALSE, INFINITE) == WAIT_FAILED) { request(RUNTIME); return 0; }
        }
        return 0;
    }
public:
    Channels(HANDLE input, HANDLE output, bool (*focused)(void*), void* context)
        : input_(input), output_(output), focused_(focused), context_(context) {
        if (!stop_.valid() || !wake_.valid() || !complete_.valid()) throw ChannelFailure{};
    }
    ~Channels() { if (!finished_ && !finish()) hard_exit(CLEANUP); }
    bool start(bool with_reader = true) {
        writer_.value = CreateThread(nullptr, 0, writer, this, 0, nullptr);
        if (!writer_.valid()) { request(RUNTIME); return false; }
        if (with_reader) {
            reader_.value = CreateThread(nullptr, 0, reader, this, 0, nullptr);
            if (!reader_.valid()) { request(RUNTIME); return false; }
        }
        return true;
    }
    bool stopping() const { return reason_.load(std::memory_order_acquire) >= 0; }
    int reason() const { int code = reason_.load(std::memory_order_acquire); return code >= 0 ? code : RUNTIME; }
    void request(int code) {
        int expected = -1;
        reason_.compare_exchange_strong(expected, code, std::memory_order_release, std::memory_order_relaxed);
        SetEvent(stop_.value); SetEvent(wake_.value);
    }
    bool publish(const std::string& text, bool focused, bool ready = false) {
        if (stopping()) return false;
        if (text.empty() || text.size() > RECORD_LIMIT || !budget_.accepts(text.size()) ||
            !queue_.push({&text, focused, ready})) { request(OUTPUT_FULL); return false; }
        budget_.reserve(text.size()); SetEvent(wake_.value); return true;
    }
    size_t pending() const { return queue_.pending(); }
    size_t reserved() const { return budget_.reserved(); }
    bool ready() const { return ready_sent_.load(std::memory_order_acquire); }
    HANDLE stop_event() const { return stop_.value; }
    HANDLE complete_event() const { return complete_.value; }
    bool finish() {
        if (finished_) return true;
        request(reason());
        if (reader_.valid()) CancelSynchronousIo(reader_.value);
        if (writer_.valid()) CancelSynchronousIo(writer_.value);
        bool reader_done = !reader_.valid() || retire(reader_.value);
        bool writer_done = !writer_.valid() || retire(writer_.value);
        if (!reader_done || !writer_done) return false;
        finished_ = true; SetEvent(complete_.value); return true;
    }
};
} // namespace trainer_input
