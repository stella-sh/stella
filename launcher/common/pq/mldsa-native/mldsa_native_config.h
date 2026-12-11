/*
 * mldsa-native configuration for the Stella launchers: ML-DSA-44 and ML-DSA-65 in one
 * compilation unit (stella_pq.c), portable C backend, every function static, no internal
 * randomness (callers pass the signing randomness).
 */
#ifndef MLD_CONFIG_H
#define MLD_CONFIG_H

#define MLD_CONFIG_NAMESPACE_PREFIX stella_mldsa
#define MLD_CONFIG_MULTILEVEL_BUILD
#define MLD_CONFIG_EXTERNAL_API_QUALIFIER static
#define MLD_CONFIG_INTERNAL_API_QUALIFIER static
#define MLD_CONFIG_NO_RANDOMIZED_API

#endif