#pragma once
#include "guardian.h"

struct InternalResult {
    const char* stage = nullptr;
    DWORD error = ERROR_SUCCESS;
};
// All handles represent already verified ordinary files/ancestors. Target-side
// duplicates deliberately survive worker retirement until that target exits.
InternalResult StartInternal(const HostOptions& options, HANDLE target, HANDLE bootstrapFile,
                             const std::vector<HANDLE>& pins, const std::string& json);
