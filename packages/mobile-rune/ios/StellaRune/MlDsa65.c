#define MLD_CONFIG_PARAMETER_SET 65
#define MLD_CONFIG_NAMESPACE_PREFIX stella_mldsa65
#define MLD_CONFIG_NO_KEYPAIR_API
#define MLD_CONFIG_NO_SIGN_API
#define MLD_CONFIG_NO_RANDOMIZED_API
#define MLD_CONFIG_INTERNAL_API_QUALIFIER static
#define MLD_CONFIG_FILE "../mldsa_native_config.h"
#include "../Vendor/mldsa-native/mldsa/mldsa_native.c"
#include "MlDsa65.h"

int StellaMlDsa65Verify(const uint8_t *signature, size_t signatureLength, const uint8_t *message, size_t messageLength,
                        const uint8_t *publicKey, size_t publicKeyLength) {
  if (signatureLength != STELLA_MLDSA65_SIGNATURE_BYTES || publicKeyLength != STELLA_MLDSA65_PUBLIC_KEY_BYTES) return 0;
  return stella_mldsa65_verify(signature, message, messageLength, NULL, 0, publicKey) == 0;
}