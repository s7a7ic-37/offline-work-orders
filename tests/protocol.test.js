import assert from "node:assert/strict";
import { test } from "node:test";
import { editFrom, revisionsFrom, sameEdit } from "../server/protocol.js";

const edit = { key: "00000000-0000-4000-8000-000000000001", id: "WO-104", status: "Complete", note: "Seal fitted", base: 0 };

test("accepts only bounded edits to known sample orders", () => {
  assert.deepEqual(editFrom({ ...edit, unexpected: "ignored" }), edit);
  assert.ok(editFrom({ ...edit, note: "x".repeat(280), base: 200 }));
  for (const invalid of [null, { key: 1 }, { id: "WO-999" }, { base: -1 }, { base: 201 }, { base: 1.5 }, { status: "Closed" }, { note: "x".repeat(281) }]) {
    assert.equal(editFrom(invalid === null ? null : { ...edit, ...invalid }), null);
  }
});

test("an existing idempotency key must describe the same edit", () => {
  assert.ok(sameEdit({ ...edit }, edit));
  for (const change of [{base: 1}, {id: "WO-107"}, {note: "Different note"}, {status: "Assigned"}]) {
    assert.equal(sameEdit(edit, { ...edit, ...change }), false);
  }
});

test("retirement requires one bounded revision for each sample job", () => {
  assert.deepEqual(revisionsFrom([0, 200, 1]), [0, 200, 1]);
  for (const value of [null, [], [0, 1], [0, 0, 0, 0], [0, 0, -1], [201, 0, 1], [0, 1.5, 1], [0, "1", 1]]) {
    assert.equal(revisionsFrom(value), null);
  }
});
