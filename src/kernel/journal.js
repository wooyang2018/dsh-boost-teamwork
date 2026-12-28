// Hash-chained append-only journal. The fold is deterministic: replaying the same
// journal always yields the same run state (spec §5).
import { canonical, sha256 } from './ids.js';

export function createJournal() {
  const events = [];
  return {
    events,
    append(event) {
      const prev = events.length === 0 ? 'genesis' : events[events.length - 1].hash;
      const body = { seq: events.length, ...event, prev };
      const hash = sha256(canonical(body));
      const record = { ...body, hash };
      events.push(record);
      return record;
    },
    toJSONL() {
      return events.map((e) => JSON.stringify(e)).join('\n') + (events.length ? '\n' : '');
    },
  };
}

/** Parse a JSONL journal and verify the hash chain. Returns null on tamper. */
export function parseJournal(text) {
  const lines = String(text).split('\n').filter((l) => l.trim().length > 0);
  const events = [];
  for (const line of lines) {
    let rec;
    try { rec = JSON.parse(line); } catch { return null; }
    const { hash, ...body } = rec;
    if (hash !== sha256(canonical(body))) return null;
    const expectedPrev = events.length === 0 ? 'genesis' : events[events.length - 1].hash;
    if (rec.prev !== expectedPrev) return null;
    events.push(rec);
  }
  return events;
}
