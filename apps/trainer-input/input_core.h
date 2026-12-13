#pragma once
#include <array>
#include <atomic>
#include <cstdint>
#include <string>
#include <utility>
#include <vector>

namespace trainer_input {
constexpr size_t OUTPUT_LIMIT = 2 * 1024 * 1024;
constexpr size_t RECORD_LIMIT = 224;
struct ActionRecord { const std::string* text = nullptr; bool focused = false; bool ready = false; };
template<size_t Capacity> class ActionQueue {
    std::array<ActionRecord, Capacity> entries_{};
    std::atomic<uint64_t> head_{0}, tail_{0};
public:
    bool push(ActionRecord item) {
        uint64_t head = head_.load(std::memory_order_relaxed);
        if (head - tail_.load(std::memory_order_acquire) == Capacity) return false;
        entries_[static_cast<size_t>(head % Capacity)] = item;
        head_.store(head + 1, std::memory_order_release); return true;
    }
    bool pop(ActionRecord& item) {
        uint64_t tail = tail_.load(std::memory_order_relaxed);
        if (tail == head_.load(std::memory_order_acquire)) return false;
        item = entries_[static_cast<size_t>(tail % Capacity)];
        tail_.store(tail + 1, std::memory_order_release); return true;
    }
    size_t pending() const {
        uint64_t tail = tail_.load(std::memory_order_acquire);
        return static_cast<size_t>(head_.load(std::memory_order_acquire) - tail);
    }
};
class OutputBudget {
    size_t reserved_ = 0;
public:
    bool accepts(size_t size) const { return size <= OUTPUT_LIMIT - reserved_; }
    bool reserve(size_t size) { if (!accepts(size)) return false; reserved_ += size; return true; }
    size_t reserved() const { return reserved_; }
};
struct InvalidInput {};
inline void require(bool value) { if (!value) throw InvalidInput{}; }
inline uint64_t decimal(const std::wstring& text, uint64_t maximum) {
    require(!text.empty() && text.size() <= 20 && (text.size() == 1 || text.front() != L'0'));
    uint64_t value = 0;
    for (wchar_t c : text) {
        require(c >= L'0' && c <= L'9');
        uint64_t digit = static_cast<uint64_t>(c - L'0');
        require(digit <= maximum && value <= (maximum - digit) / 10);
        value = value * 10 + digit;
    }
    return value;
}
inline bool allowed_key(unsigned key) {
    if ((key >= 0x30 && key <= 0x39) || (key >= 0x41 && key <= 0x5a) ||
        (key >= 0x60 && key <= 0x69) || (key >= 0x70 && key <= 0x87)) return true;
    switch (key) {
    case 0x08: case 0x09: case 0x0d: case 0x1b: case 0x20:
    case 0x21: case 0x22: case 0x23: case 0x24: case 0x25:
    case 0x26: case 0x27: case 0x28: case 0x2d: case 0x2e: return true;
    default: return false;
    }
}
inline bool safe_chord(unsigned mask, unsigned key) {
    if (mask > 15 || !allowed_key(key)) return false;
    if ((mask & 8) && !(key >= 0x7c && key <= 0x87)) return false;
    if ((mask & 2) && (key == 0x09 || key == 0x1b || key == 0x20 || key == 0x73)) return false;
    if ((mask & 1) && key == 0x1b) return false;
    if ((mask & 3) == 3 && key == 0x2e) return false;
    return true;
}
struct Binding {
    std::string id;
    unsigned modifiers = 0;
    unsigned key = 0;
    std::string record;
};
inline Binding binding(const std::wstring& name, unsigned modifiers, unsigned key) {
    require(!name.empty() && name.size() <= 160 && safe_chord(modifiers, key));
    std::string id;
    for (wchar_t c : name) {
        require((c >= L'A' && c <= L'Z') || (c >= L'a' && c <= L'z') ||
            (c >= L'0' && c <= L'9') || c == L':' || c == L'_' || c == L'-');
        id.push_back(static_cast<char>(c));
    }
    return {id, modifiers, key, "{\"controlId\":\"" + id + "\",\"kind\":\"shortcut\"}\n"};
}
inline void validate_bindings(const std::vector<Binding>& items) {
    require(items.size() <= 128);
    for (size_t i = 0; i < items.size(); ++i) {
        const auto& a = items[i];
        auto checked = binding(std::wstring(a.id.begin(), a.id.end()), a.modifiers, a.key);
        require(checked.record == a.record);
        for (size_t j = 0; j < i; ++j)
            require(a.modifiers != items[j].modifiers || a.key != items[j].key);
    }
}
struct Config {
    uint32_t pid = 0;
    uint64_t created = 0;
    std::vector<Binding> bindings;
};
inline Config parse(const std::vector<std::wstring>& args) {
    require(args.size() <= 516);
    Config config;
    bool have_pid = false, have_created = false;
    for (size_t i = 0; i < args.size(); ++i) {
        const auto& key = args[i];
        if (key == L"--target") {
            require(!have_pid && i + 1 < args.size()); have_pid = true;
            config.pid = static_cast<uint32_t>(decimal(args[++i], UINT32_MAX)); require(config.pid != 0);
        } else if (key == L"--created") {
            require(!have_created && i + 1 < args.size()); have_created = true;
            config.created = decimal(args[++i], UINT64_MAX); require(config.created != 0);
        } else if (key == L"--bind") {
            require(i + 3 < args.size() && config.bindings.size() < 128);
            std::wstring id = args[++i];
            unsigned modifiers = static_cast<unsigned>(decimal(args[++i], 15));
            unsigned vk = static_cast<unsigned>(decimal(args[++i], 255));
            config.bindings.push_back(binding(id, modifiers, vk));
        } else throw InvalidInput{};
    }
    require(have_pid && have_created);
    validate_bindings(config.bindings);
    return config;
}
struct Event {
    unsigned key;
    bool down;
    bool up;
    bool injected;
};
class Decision {
    std::vector<Binding> bindings_;
    std::vector<unsigned> keys_;
    std::array<bool, 256> held_{}; // Repeat state for bound keys, never a key history.
    bool synchronize_ = true;
public:
    explicit Decision(std::vector<Binding> items) : bindings_(std::move(items)) {
        validate_bindings(bindings_);
        std::array<bool, 256> seen{};
        for (const auto& item : bindings_) if (!seen[item.key]) { keys_.push_back(item.key); seen[item.key] = true; }
    }
    template<class Gate, class Source, class Physical, class Modifiers, class Emit>
    void dispatch(Gate&& gate, Source&& source, Physical&& physical, Modifiers&& modifiers, Emit&& emit) {
        if (!gate()) { synchronize_ = true; return; }
        if (bindings_.empty()) return;
        const Event event = source(); // Deliberately lazy: no event fields read before the gate.
        if (event.injected || (!event.down && !event.up)) return;
        bool bound = false;
        for (unsigned key : keys_) if (key == event.key) { bound = true; break; }
        if (!bound) return;
        if (synchronize_) {
            for (unsigned key : keys_) held_[key] = physical(key);
            synchronize_ = false;
        }
        if (event.up) { held_[event.key] = false; return; }
        if (held_[event.key]) return;
        held_[event.key] = true;
        unsigned mask = modifiers();
        for (const auto& item : bindings_) if (item.key == event.key && item.modifiers == mask) {
            if (gate()) emit(item);
            else synchronize_ = true;
            return;
        }
    }
};
} // namespace trainer_input
