import type {
  SavedValueDevice,
  SavedValueDeviceKind,
  SavedValueHead,
  SavedValueRecord,
  SavedValueSeal,
} from "../saved-values.js";
import type {
  SavedValuesJoin,
  SavedValuesMember,
  SavedValuesRosterEntry,
  SavedValuesRosterPin,
} from "../saved-values-trust.js";

export const SAVED_VALUES_HYBRID_CAPABILITY = 1 as const;
/** The cloud checks a write's `basis` (savedValueSealBasis) against the devices it holds now. */
export const SAVED_VALUES_FENCE_CAPABILITY = 1 as const;
/** A Start over puts the sealed copies it takes off the list aside, and a device let in again gets its own back. */
export const SAVED_VALUES_KEPT_CAPABILITY = 1 as const;
/** The reason on the CONFLICT a write gets when it was sealed for devices that have since changed. */
export const SAVED_VALUES_STALE_RECIPIENTS = "stale_recipients" as const;
/** The reason on the CONFLICT a first Start over gets while a listed device seen lately can let this one in. */
export const SAVED_VALUES_STILL_ELSEWHERE = "still_elsewhere" as const;

export type SavedValuesState = {
  devices: SavedValueDevice[];
  records: SavedValueHead[];
  roster: SavedValuesRosterEntry[];
  joins: SavedValuesJoin[];
  hybrid?: typeof SAVED_VALUES_HYBRID_CAPABILITY;
  fence?: typeof SAVED_VALUES_FENCE_CAPABILITY;
  kept?: typeof SAVED_VALUES_KEPT_CAPABILITY;
};

export type SavedValueCalls = {
  "savedValues.putDevice": {
    args: { deviceId: string; kind: SavedValueDeviceKind; publicKey: string; hybridPublicKey?: string; name?: string };
    result: SavedValueDevice;
  };
  "savedValues.removeDevice": {
    args: { deviceId: string };
    result: { removed: boolean };
  };
  "savedValues.get": {
    args: { ids: string[] };
    result: { records: SavedValueRecord[] };
  };
  "savedValues.put": {
    args: {
      id: string;
      updatedAt: number;
      updatedBy: string;
      deleted?: true;
      deleteSig?: string;
      deleteHsig?: string;
      sealed?: Record<string, SavedValueSeal>;
      basis?: string;
    };
    result: { accepted: boolean; head: SavedValueHead };
  };
  "savedValues.rosterAppend": {
    args: { entry: SavedValuesRosterEntry };
    result: { seq: number };
  };
  "savedValues.rosterReset": {
    args: { entry: SavedValuesRosterEntry };
    result: { seq: number };
  };
  "savedValues.joinStart": {
    args: { joinId: string; device: SavedValuesMember; commit: string };
    result: SavedValuesJoin;
  };
  "savedValues.joinAnswer": {
    args: { joinId: string; by: string; listedNonce: string; pin: SavedValuesRosterPin };
    result: SavedValuesJoin;
  };
  "savedValues.joinReveal": {
    args: { joinId: string; joinerNonce: string };
    result: SavedValuesJoin;
  };
  "savedValues.joinDecide": {
    args: { joinId: string; by: string; state: "allowed" | "declined" };
    result: SavedValuesJoin;
  };
  "savedValues.joinCancel": {
    args: { joinId: string };
    result: { canceled: boolean };
  };
};

export type SavedValueViews = {
  "savedValues.state": { args: Record<string, never>; result: SavedValuesState };
};
