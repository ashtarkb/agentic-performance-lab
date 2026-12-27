import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { containsMarker, events, loadSessions, markerFor, promptFor, verifiedCounts } from "../src/replay.mjs";

const corpus = path.join(path.dirname(fileURLToPath(import.meta.url)), "../../data/replay.json");

test("loads the shipped corpus and preserves client boundaries", () => {
  const sessions = loadSessions(corpus);
  assert.equal(sessions.length, 4);
  for (const session of sessions) {
    const boundaries = events(session);
    assert.ok(boundaries.length >= 1);
    assert.equal(boundaries[0].event.turn_index, 0);
  }
});

test("builds prompts and verifies receipts", () => {
  const session = loadSessions(corpus, "research_deep_search")[0];
  const [{ event, end }] = events(session);
  const key = "a".repeat(32);
  const prompt = promptFor(session.session_id, key, event.turn_index, event.content);
  assert.match(prompt, /^SAW_REPLAY=/);
  assert.ok(prompt.includes(event.content));
  const counts = verifiedCounts(session, event.turn_index, end);
  assert.equal(counts.calls, end - event.turn_index + 1);
  assert.ok(containsMarker({ text: markerFor(key, end) }, markerFor(key, end)));
  assert.ok(!containsMarker({ text: "no" }, markerFor(key, end)));
});
