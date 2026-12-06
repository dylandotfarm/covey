/**
 * The rules a composer keeps for a message on its way out (#335, #336).
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { afterSend, sendUnsure, unsentLine } from "./outbox.js";

test("a send that failed says why, and that the message is still in the composer", () => {
  assert.equal(unsentLine("not connected"), "Not sent: not connected. Your message is still here.");
  assert.equal(unsentLine("thread not found."), "Not sent: thread not found. Your message is still here.");
});

test("a send whose answer did not come is not called unsent, because the daemon may have it", () => {
  assert.ok(sendUnsure("disconnected"));
  assert.ok(sendUnsure("command timed out"));
  assert.ok(!sendUnsure("not connected"));
  assert.equal(unsentLine("disconnected"), "Not confirmed: disconnected. Your message is still here.");
});

test("an empty reason still makes a sentence", () => {
  assert.equal(unsentLine(""), "Not sent: no answer. Your message is still here.");
});

test("a confirmed send takes the sent text out of the draft and keeps what was typed after it", () => {
  assert.equal(afterSend("hello", "hello"), "");
  assert.equal(afterSend("hello\nand more", "hello"), "and more");
});

test("a confirmed send leaves the draft alone when the reader changed the sent part", () => {
  assert.equal(afterSend("hallo", "hello"), "hallo");
  assert.equal(afterSend("", "hello"), "");
});
