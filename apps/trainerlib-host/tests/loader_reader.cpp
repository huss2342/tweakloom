// Pure authored mapped-PE fixtures. Never maps/patches a system image or runs
// synthetic code. Including the implementation keeps its reader private.
#include "../injector.cpp"

namespace {
struct Fixture {
    std::vector<BYTE> bytes = std::vector<BYTE>(0x4000);
    bool rejectCodeReads = true;
    Fixture() {
        auto* dos = reinterpret_cast<IMAGE_DOS_HEADER*>(bytes.data());
        dos->e_magic = IMAGE_DOS_SIGNATURE; dos->e_lfanew = 0x80;
        auto* nt = Header(); nt->Signature = IMAGE_NT_SIGNATURE;
#ifdef _WIN64
        nt->FileHeader.Machine = IMAGE_FILE_MACHINE_AMD64;
        nt->OptionalHeader.Magic = IMAGE_NT_OPTIONAL_HDR64_MAGIC;
#else
        nt->FileHeader.Machine = IMAGE_FILE_MACHINE_I386;
        nt->OptionalHeader.Magic = IMAGE_NT_OPTIONAL_HDR32_MAGIC;
#endif
        nt->FileHeader.SizeOfOptionalHeader = sizeof(IMAGE_OPTIONAL_HEADER);
        nt->FileHeader.NumberOfSections = 2; nt->OptionalHeader.SizeOfImage = static_cast<DWORD>(bytes.size());
        nt->OptionalHeader.NumberOfRvaAndSizes = IMAGE_NUMBEROF_DIRECTORY_ENTRIES;
        nt->OptionalHeader.DataDirectory[IMAGE_DIRECTORY_ENTRY_EXPORT] = {0x1000, 0x400};
        auto* section = IMAGE_FIRST_SECTION(nt);
        section[0].VirtualAddress = 0x1000; section[0].Misc.VirtualSize = 0x1000;
        section[0].Characteristics = IMAGE_SCN_MEM_READ;
        section[1].VirtualAddress = 0x2000; section[1].Misc.VirtualSize = 0x1000;
        section[1].Characteristics = IMAGE_SCN_MEM_READ | IMAGE_SCN_MEM_EXECUTE;
        auto* e = Exports(); e->NumberOfFunctions = 1; e->NumberOfNames = 1;
        e->AddressOfFunctions = 0x1100; e->AddressOfNames = 0x1120; e->AddressOfNameOrdinals = 0x1140;
        *reinterpret_cast<DWORD*>(bytes.data() + 0x1100) = 0x2000;
        *reinterpret_cast<DWORD*>(bytes.data() + 0x1120) = 0x1180;
        memcpy(bytes.data() + 0x1180, "LoadLibraryW", 13);
        memset(bytes.data() + 0x2000, 0x90, 32);
    }
    IMAGE_NT_HEADERS* Header() { return reinterpret_cast<IMAGE_NT_HEADERS*>(bytes.data() + 0x80); }
    IMAGE_EXPORT_DIRECTORY* Exports() { return reinterpret_cast<IMAGE_EXPORT_DIRECTORY*>(bytes.data() + 0x1000); }
    void Forward(const char* text) {
        *reinterpret_cast<DWORD*>(bytes.data() + 0x1100) = 0x1200;
        strcpy_s(reinterpret_cast<char*>(bytes.data() + 0x1200), 128, text);
    }
    static bool Read(void* context, DWORD rva, void* destination, size_t count) {
        auto& f = *static_cast<Fixture*>(context);
        if (rva > f.bytes.size() || count > f.bytes.size() - rva ||
            (f.rejectCodeReads && rva >= 0x2000)) return false;
        memcpy(destination, f.bytes.data() + rva, count); return true;
    }
    ImageReader Reader() { return {this, Read, static_cast<DWORD>(bytes.size())}; }
};
int count = 0;
bool Check(bool condition, const char* name) {
    ++count;
    if (!condition) { fprintf(stderr, "FAIL %s\n", name); return false; }
    return true;
}
}

int main() {
    bool ok = true;
    FixedExport e;
    Fixture f;
    ok &= Check(ReadFixedExport(f.Reader(), e) && e.rva == 0x2000 && e.forwardModule.empty(), "fixed named export");
    memset(f.bytes.data() + 0x2000, 0xcc, 32); // Data only; never executed or protected.
    FixedExport changed;
    ok &= Check(ReadFixedExport(f.Reader(), changed) && SameExport(e, changed), "different entry bytes preserved without inspection");
    *reinterpret_cast<DWORD*>(f.bytes.data() + 0x1100) = 0x4000;
    ok &= Check(!ReadFixedExport(f.Reader(), changed), "out-of-image export");
    f = Fixture(); *reinterpret_cast<DWORD*>(f.bytes.data() + 0x1100) = 0x1800;
    ok &= Check(!ReadFixedExport(f.Reader(), changed), "nonexecutable section");
    f = Fixture(); f.Header()->FileHeader.Machine ^= 1;
    ok &= Check(!ReadFixedExport(f.Reader(), changed), "wrong architecture");
    f = Fixture(); f.Header()->OptionalHeader.Magic = 0;
    ok &= Check(!ReadFixedExport(f.Reader(), changed), "wrong optional header");
    f = Fixture(); f.Exports()->NumberOfNames = 0xffffffff;
    ok &= Check(!ReadFixedExport(f.Reader(), changed), "bounded name count");
    f = Fixture(); *reinterpret_cast<WORD*>(f.bytes.data() + 0x1140) = 1;
    ok &= Check(!ReadFixedExport(f.Reader(), changed), "ordinal outside function table");
    f = Fixture(); memcpy(f.bytes.data() + 0x1180, "LoadLibraryA", 13);
    ok &= Check(!ReadFixedExport(f.Reader(), changed), "different function name");
    f = Fixture(); f.Exports()->AddressOfFunctions = 0x3fff;
    ok &= Check(!ReadFixedExport(f.Reader(), changed), "truncated function table");
    f = Fixture(); f.Forward("KERNELBASE.LoadLibraryW");
    ok &= Check(ReadFixedExport(f.Reader(), changed) && changed.forwardModule == L"kernelbase.dll", "bounded fixed-name forwarder");
    ok &= Check(!SameExport(e, changed), "export metadata identity includes forwarder");
    for (const char* bad : {"KERNELBASE.#123", "other.LoadLibraryW", "KERNELBASE.GetProcAddress", "../kernel32.LoadLibraryW"}) {
        f = Fixture(); f.Forward(bad);
        ok &= Check(!ReadFixedExport(f.Reader(), changed), "unsupported forwarder");
    }
    f = Fixture(); *reinterpret_cast<DWORD*>(f.bytes.data() + 0x1100) = 0x13f0;
    memset(f.bytes.data() + 0x13f0, 'a', 16);
    ok &= Check(!ReadFixedExport(f.Reader(), changed), "unterminated forwarder boundary");
    f = Fixture(); f.Exports()->NumberOfNames = 2;
    *reinterpret_cast<DWORD*>(f.bytes.data() + 0x1124) = 0x1180;
    ok &= Check(!ReadFixedExport(f.Reader(), changed), "duplicate fixed export name");
    MEMORY_BASIC_INFORMATION region{};
    auto* base = reinterpret_cast<void*>(static_cast<uintptr_t>(0x10000));
    auto* entry = reinterpret_cast<void*>(static_cast<uintptr_t>(0x12000));
    region.BaseAddress = entry; region.AllocationBase = base; region.RegionSize = 4096;
    region.State = MEM_COMMIT; region.Type = MEM_IMAGE; region.Protect = PAGE_EXECUTE_READ;
    ok &= Check(ExecutableImage(region, base, entry), "executable committed image entry");
    region.Type = MEM_PRIVATE;
    ok &= Check(!ExecutableImage(region, base, entry), "private executable memory rejected");
    region.Type = MEM_IMAGE; region.Protect = PAGE_READONLY;
    ok &= Check(!ExecutableImage(region, base, entry), "nonexecutable image rejected");
    region.Protect = PAGE_EXECUTE_READ | PAGE_GUARD;
    ok &= Check(!ExecutableImage(region, base, entry), "guard page rejected");
    region.Protect = PAGE_EXECUTE_READ; region.AllocationBase = entry;
    ok &= Check(!ExecutableImage(region, base, entry), "wrong allocation image rejected");
    printf("%d pure loader reader checks: %s\n", count, ok ? "PASS" : "FAIL");
    return ok ? 0 : 1;
}
