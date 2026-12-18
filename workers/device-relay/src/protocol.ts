export const PROTOCOL = "iroh-relay-v2";
export const KEY_BYTES = 32;
/** The most a client takes in one frame, after the frame type. */
export const MAX_PACKET = 64 * 1024;

export const enum Frame {
  ServerChallenge = 0,
  ClientAuth = 1,
  ServerConfirmsAuth = 2,
  ServerDeniesAuth = 3,
  ClientToRelayDatagram = 4,
  ClientToRelayDatagramBatch = 5,
  RelayToClientDatagram = 6,
  RelayToClientDatagramBatch = 7,
  EndpointGone = 8,
  Ping = 9,
  Pong = 10,
  Status = 13,
}

export const enum Health {
  Healthy = 0,
  SameEndpointIdConnected = 1,
}

/** Porter to room to porter: `[ROOM_DATA, who it is for (32), then per frame: its length (u32), the frame]`. */
export const ROOM_DATA = 0;
/** Porter to room: the key its device proved it holds. */
export const ROOM_JOIN = 1;
/** Room to porter: one frame for the device, as is. */
export const ROOM_FRAME = 2;