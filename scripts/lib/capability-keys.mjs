import { generateHybridJwsKey } from "../../packages/contracts/hybrid-jws.ts";

export const CAPABILITY_ISSUER = "stella-cloud-builder";

export const generateHybridTokenKey = () => generateHybridJwsKey();
