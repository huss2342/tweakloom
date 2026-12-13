#include "../input_core.h"
#include <cassert>
#include <iostream>
#include <limits>
#include <thread>

using namespace trainer_input;

template<class F> void invalid(F run) {
    bool rejected = false;
    try { run(); } catch (const InvalidInput&) { rejected = true; }
    assert(rejected);
}

int main() {
    assert(decimal(L"123", 1000) == 123);
    assert(decimal(L"18446744073709551615", UINT64_MAX) == UINT64_MAX);
    for (auto text : {L"", L"+1", L"-1", L" 1", L"1 ", L"0x10", L"18446744073709551616"})
        invalid([&] { decimal(text, UINT64_MAX); });
    for (unsigned key : {0x30u, 0x39u, 0x41u, 0x5au, 0x60u, 0x69u, 0x70u, 0x87u, 0x20u, 0x2eu})
        assert(allowed_key(key));
    for (unsigned key : {0u, 0x10u, 0x11u, 0x12u, 0x5bu, 0x5cu, 0x6au, 0x88u, 255u, 256u})
        assert(!allowed_key(key));
    for (auto id : {L"", L"white space", L"quote\"", L"back\\slash", L"\n", L"\u00e9"})
        invalid([&] { binding(id, 0, 0x61); });
    invalid([] { binding(std::wstring(161, L'a'), 0, 0x61); });
    invalid([] { binding(L"x", 16, 0x61); });
    invalid([] { binding(L"x", 2, 0x73); }); // Alt+F4
    invalid([] { binding(L"x", 3, 0x2e); }); // Ctrl+Alt+Delete
    invalid([] { binding(L"x", 8, 0x4c); }); // Win+L
    assert(binding(L"own:title:stable_id-1", 0, 0x61).id == "own:title:stable_id-1");
    assert(binding(L"high-fn", 8, 0x7c).modifiers == 8); // Super+F13
    validate_bindings({binding(L"alias", 0, 0x61), binding(L"alias", 0, 0x62)});
    invalid([] { validate_bindings({binding(L"same", 0, 0x61), binding(L"same", 0, 0x61)}); });
    invalid([] { validate_bindings({binding(L"a", 0, 0x61), binding(L"b", 0, 0x61)}); });
    std::vector<Binding> too_many;
    for (unsigned i = 0; i < 129; ++i) {
        auto item = binding(L"x", 0, 0x61);
        item.id += std::to_string(i); item.key = i; too_many.push_back(item);
    }
    invalid([&] { validate_bindings(too_many); });

    Decision decision({binding(L"bare", 0, 0x61), binding(L"ctrl", 1, 0x61)});
    bool foreground = false, physical = false;
    unsigned modifiers = 0;
    int event_reads = 0, physical_reads = 0, modifier_reads = 0, gate_reads = 0;
    std::vector<std::string> emitted;
    Event event{0x61, true, false, false};
    auto gate = [&] { ++gate_reads; return foreground; };
    auto source = [&] { ++event_reads; return event; };
    auto down = [&](unsigned) { ++physical_reads; return physical; };
    auto mods = [&] { ++modifier_reads; return modifiers; };
    auto emit = [&](const Binding& item) { emitted.push_back(item.id); };
    auto tick = [&] { decision.dispatch(gate, source, down, mods, emit); };
    tick();
    assert(gate_reads == 1 && event_reads == 0 && physical_reads == 0 && modifier_reads == 0 && emitted.empty());
    foreground = true; event.injected = true; tick();
    assert(event_reads == 1 && physical_reads == 0 && emitted.empty());
    event.injected = false; tick(); tick(); tick();
    assert(emitted == std::vector<std::string>{"bare"});
    // Injected keyup cannot rearm physical autorepeat.
    event = {0x61, false, true, true}; tick();
    event = {0x61, true, false, false}; tick(); assert(emitted.size() == 1);
    event = {0x61, false, true, false}; tick();
    modifiers = 1; event = {0x61, true, false, false}; tick();
    assert(emitted == (std::vector<std::string>{"bare", "ctrl"}));
    modifiers = 0; tick(); assert(emitted.size() == 2);
    event = {0x61, false, true, false}; tick();
    modifiers = 2; event = {0x61, true, false, false}; tick(); assert(emitted.size() == 2);
    event = {0x61, false, true, false}; tick();
    modifiers = 0;
    // Key held while focus was elsewhere remains suppressed until real keyup.
    foreground = false; event = {0x61, true, false, false}; tick();
    foreground = true; physical = true; tick(); assert(emitted.size() == 2);
    event = {0x61, false, true, false}; tick(); physical = false;
    event = {0x61, true, false, false}; tick(); assert(emitted.back() == "bare" && emitted.size() == 3);
    event = {0x61, false, true, false}; tick();
    // Focus is checked again before publishing an action.
    int gates = 0;
    event = {0x61, true, false, false};
    decision.dispatch([&] { return ++gates == 1; }, source, down, mods, emit);
    assert(emitted.size() == 3 && gates == 2);
    // JSON is precomputed from validated IDs; no raw key fields escape.
    assert(binding(L"ref:one:id", 0, 0x61).record == "{\"controlId\":\"ref:one:id\",\"kind\":\"shortcut\"}\n");
    OutputBudget budget;
    assert(budget.reserve(OUTPUT_LIMIT) && budget.reserved() == OUTPUT_LIMIT);
    assert(!budget.reserve(1) && !budget.reserve(SIZE_MAX));
    ActionQueue<64> queue;
    std::string record = "known-control";
    for (int i = 0; i < 64; ++i) assert(queue.push({&record, true, false}));
    assert(!queue.push({&record, true, false}));
    ActionRecord item;
    for (int i = 0; i < 64; ++i) assert(queue.pop(item) && item.text == &record);
    assert(!queue.pop(item));
    std::string other_record = "other-known-control";
    std::thread producer([&] {
        for (int i = 0; i < 100000; ++i)
            while (!queue.push({i % 2 ? &record : &other_record, i % 3 == 0, i % 5 == 0})) std::this_thread::yield();
    });
    for (int i = 0; i < 100000; ++i) {
        while (!queue.pop(item)) std::this_thread::yield();
        assert(item.text == (i % 2 ? &record : &other_record) && item.focused == (i % 3 == 0) && item.ready == (i % 5 == 0));
    }
    producer.join();
    std::cout << "compiled decision/admission assertions passed\n";
}
