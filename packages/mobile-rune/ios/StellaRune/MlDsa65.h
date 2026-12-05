#pragma once
#include <stddef.h>
#include <stdint.h>

#define STELLA_MLDSA65_PUBLIC_KEY_BYTES 1952
#define STELLA_MLDSA65_SIGNATURE_BYTES 3309

/// 1 when `signature` is a valid pure ML-DSA-65 (FIPS 204, empty context) signature of `message`
/// under `publicKey`, else 0. mldsa-native (ios/Vendor/mldsa-native), portable C.
int StellaMlDsa65Verify(const uint8_t *signature, size_t signatureLength, const uint8_t *message, size_t messageLength,
                        const uint8_t *publicKey, size_t publicKeyLength);