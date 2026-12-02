import { hasFields, isRecord } from './record-fields.ts';

// Each level includes the ones before it. A capture device holds no level.
export const LEVELS = ['read', 'prepare', 'act', 'you'] as const;
export type Level = (typeof LEVELS)[number];

// Only the person's session holds You. A new agent starts at Read or Prepare.
export const INITIAL_AGENT_LEVELS = ['read', 'prepare'] as const;
export const AGENT_LEVELS = [...INITIAL_AGENT_LEVELS, 'act'] as const;
export type AgentLevel = (typeof AGENT_LEVELS)[number];

export function isLevel(value: unknown): value is Level {
  return LEVELS.some((level) => level === value);
}

export function isAgentLevel(value: unknown): value is AgentLevel {
  return AGENT_LEVELS.some((level) => level === value);
}

// True when a caller holding `has` may call an operation that needs `needs`.
export function levelReaches(has: Level, needs: Level): boolean {
  return LEVELS.indexOf(has) >= LEVELS.indexOf(needs);
}

// Who did something, as the activity record keeps it.
export type Who = 'you' | 'diligent' | `agent:${string}` | `device:${string}`;

const ID = /^[a-z0-9]{1,64}$/;

export function isId(value: unknown): value is string {
  return typeof value === 'string' && ID.test(value);
}

export function isWho(value: unknown): value is Who {
  if (value === 'you' || value === 'diligent') {
    return true;
  }
  if (typeof value !== 'string') {
    return false;
  }
  const [kind, id, ...rest] = value.split(':');
  return (kind === 'agent' || kind === 'device') && rest.length === 0 && isId(id);
}

// The four doors of a capture device, each a switch. Three are for what it
// may bring in. `people_out` is reserved: it is off, and no operation reads
// through it, because a device reads nothing. Its type is the one value it
// can have, so code that would switch it on does not compile.
export const DOORS = ['texts', 'calls', 'contacts_in', 'people_out'] as const;
export type Door = (typeof DOORS)[number];
// The doors a person can switch.
export const OPEN_DOORS = ['texts', 'calls', 'contacts_in'] as const;
export type OpenDoor = (typeof OPEN_DOORS)[number];
export type Doors = Record<OpenDoor, boolean> & { people_out: false };

export function isDoors(value: unknown): value is Doors {
  return isRecord(value) && hasFields(value, DOORS) && DOORS.every((door) => typeof value[door] === 'boolean') && value.people_out === false;
}

// The caller of one request, as access identified it. `nobody` is a caller
// with no sign-in. `session` is the ID of the session row, never the session
// itself. A `device` is a capture device: anything that brings texts or calls
// in with a sign-in of its own. It has an ID, a switch and its doors, and no
// level.
export type Caller =
  | { kind: 'nobody' }
  | { kind: 'you'; session: string }
  | { kind: 'agent'; id: string; name: string; level: AgentLevel; on: boolean }
  | { kind: 'device'; id: string; on: boolean; doors: Doors };

export function isCaller(value: unknown): value is Caller {
  if (!isRecord(value)) {
    return false;
  }
  if (value.kind === 'nobody') {
    return Object.keys(value).length === 1;
  }
  if (value.kind === 'you') {
    return Object.keys(value).length === 2 && isId(value.session);
  }
  if (value.kind === 'device') {
    return Object.keys(value).length === 4 && isId(value.id) && typeof value.on === 'boolean' && isDoors(value.doors);
  }
  return (
    value.kind === 'agent' &&
    Object.keys(value).length === 5 &&
    isId(value.id) &&
    typeof value.name === 'string' &&
    value.name.length > 0 &&
    isAgentLevel(value.level) &&
    typeof value.on === 'boolean'
  );
}

// The name a caller's actions are recorded under. A caller with no sign-in
// has none.
export function whoOf(caller: Caller): Who | null {
  if (caller.kind === 'you') {
    return 'you';
  }
  if (caller.kind === 'device') {
    return `device:${caller.id}`;
  }
  return caller.kind === 'agent' ? `agent:${caller.id}` : null;
}

// The level a caller holds. A caller with no sign-in holds none, and nor does
// a device.
export function levelOf(caller: Caller): Level | null {
  if (caller.kind === 'you') {
    return 'you';
  }
  return caller.kind === 'agent' ? caller.level : null;
}
