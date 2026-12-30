/** The version of the engine's surface whose records this module reads, and no other. */
export const engineVersionRead = 15;

/** The records a binding drains (`weivel/wire_engine.h`); kinds are never reused, and 4 is none. */
export const RecordKind = {
  Answered: 1,
  Serve: 2,
  Release: 3,
  Mirror: 5,
  Withdrawn: 6,
  LetGo: 7,
  Ended: 8,
  ProviderIdle: 9,
  Deadline: 10,
  Log: 11,
  Outgoing: 12,
  Connected: 13,
  Resume: 14,
  Listed: 15,
  CancelsRan: 16,
} as const;

/** weivel_standard_wire_engine_outcome. */
export const EngineOutcome = { Done: 0, None: 1, Space: 2, Ended: 3, Refused: 4, Malformed: 5, OutOfMemory: 6, Pause: 7, NoEndpoint: 8, NotTrusted: 9 } as const;

/** weivel_standard_wire_engine_mirror_outcome. */
export const MirrorOutcome = { Active: 1, Refused: 2 } as const;

/** weivel_standard_wire_engine_why. */
export const EndedWhy = { Host: 1, Handshake: 2, Protocol: 3, Deadline: 4, Bound: 5, Memory: 6, Closed: 7, Version: 8 } as const;
export type EndedWhy = (typeof EndedWhy)[keyof typeof EndedWhy];

const knownWhys: ReadonlySet<number> = new Set(Object.values(EndedWhy));

/** The reason an ENDED record gives, one this binding does not know being a fault of the protocol, as the header asks. */
export function endedWhyOf(given: number): EndedWhy {
  return knownWhys.has(given) ? (given as EndedWhy) : EndedWhy.Protocol;
}

/** weivel_standard_wire_engine_level. */
export const LogLevel = { Info: 1, Warning: 2 } as const;

const textDecoder = new TextDecoder();

/** Reads one record's fields in order, where it lies in the drained area. */
export class RecordReader {
  readonly bytes: Uint8Array;
  readonly #view: DataView;
  at: number;
  readonly end: number;

  constructor(bytes: Uint8Array, view: DataView, at: number, end: number) {
    this.bytes = bytes;
    this.#view = view;
    this.at = at;
    this.end = end;
  }

  u32(): number {
    const value = this.#view.getUint32(this.at, true);
    this.at += 4;
    return value;
  }

  /** A `u64` id, which the engine counts from 1 and never takes past 2^53. */
  id(): number {
    const value = Number(this.#view.getBigUint64(this.at, true));
    this.at += 8;
    return value;
  }

  i64(): number {
    const value = Number(this.#view.getBigInt64(this.at, true));
    this.at += 8;
    return value;
  }

  text(): string {
    const length = this.u32();
    const text = textDecoder.decode(this.bytes.subarray(this.at, this.at + length));
    this.at += length;
    return text;
  }

  raw(length: number): Uint8Array {
    const bytes = this.bytes.slice(this.at, this.at + length);
    this.at += length;
    return bytes;
  }
}
