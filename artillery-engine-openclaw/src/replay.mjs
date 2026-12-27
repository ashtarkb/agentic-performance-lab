import fs from "node:fs";

export function events(session) {
  const turns = session.turns || [];
  let entries = session.client_events || [
    { turn_index: 0, content: session.user_prompt },
  ];
  entries = [...entries].sort((a, b) => a.turn_index - b.turn_index);
  const ends = turns.map((turn, index) => (turn.tool_calls?.length ? -1 : index)).filter((i) => i >= 0);
  const expected = [0, ...ends.slice(0, -1).map((index) => index + 1)];
  if (
    turns.length === 0 ||
    ends.length === 0 ||
    ends[ends.length - 1] !== turns.length - 1 ||
    JSON.stringify(entries.map((entry) => entry.turn_index)) !== JSON.stringify(expected)
  ) {
    throw new Error("trace must close each client turn");
  }
  return entries.map((entry, index) => ({ event: entry, end: ends[index] }));
}

export function loadSessions(path, workload = "mixed") {
  const sessions = JSON.parse(fs.readFileSync(path, "utf8")).sessions;
  const ids = sessions.map((session) => session.session_id);
  if (
    ids.length === 0 ||
    new Set(ids).size !== ids.length ||
    ids.some((id) => !/^[\w.-]+$/.test(id))
  ) {
    throw new Error("expected unique replay session IDs");
  }
  for (const session of sessions) events(session);
  return sessions.filter((session) => workload === "mixed" || session.workload === workload);
}

export function mulberry32(seed) {
  let value = seed >>> 0;
  return function random() {
    value = (value + 0x6d2b79f5) >>> 0;
    let t = value;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function shuffled(sessions, seed) {
  const result = [...sessions];
  const random = mulberry32(seed);
  for (let i = result.length - 1; i > 0; i -= 1) {
    const j = Math.floor(random() * (i + 1));
    [result[i], result[j]] = [result[j], result[i]];
  }
  return result;
}

export function promptFor(sessionId, key, start, content) {
  return `SAW_REPLAY=${sessionId}:${key}:${start}\n${content}`;
}

export function markerFor(key, end) {
  return `SAW_DONE_${key}_${end}_OK`;
}

export function verifiedCounts(session, start, end) {
  const turns = session.turns.slice(start, end + 1);
  return {
    calls: end - start + 1,
    tools: turns.reduce((total, turn) => total + (turn.tool_calls?.length || 0), 0),
  };
}

export function containsMarker(result, marker) {
  return JSON.stringify(result).includes(marker);
}
