import { test } from "node:test";
import assert from "node:assert/strict";
import { commandFor, keyName, maskName, BINDINGS } from "../client/src/ui/keymap.js";

const k = (code, mods = {}) => [keyName(code), maskName({ ctrlKey: false, altKey: false, shiftKey: false, ...mods })];

test("keymap: third person walks, turns and strafes as in Firestorm", () => {
  assert.equal(commandFor("third_person", ...k("KeyW")), "push_forward");
  assert.equal(commandFor("third_person", ...k("KeyA")), "turn_left");
  assert.equal(commandFor("third_person", ...k("KeyA", { shiftKey: true })), "slide_left");
  assert.equal(commandFor("third_person", ...k("ArrowRight", { shiftKey: true })), "slide_right");
  assert.equal(commandFor("third_person", ...k("KeyW", { shiftKey: true })), "push_forward", "Shift without its own binding falls back");
  assert.equal(commandFor("third_person", ...k("Space")), "stop_moving", "Space stops; it doesn't jump");
  assert.equal(commandFor("third_person", ...k("KeyE")), "jump");
  assert.equal(commandFor("third_person", ...k("KeyE", { shiftKey: true })), "roll_right");
  assert.equal(commandFor("third_person", ...k("KeyC", { shiftKey: true })), "toggle_down");
  assert.equal(commandFor("third_person", ...k("Home")), "toggle_fly");
  assert.equal(commandFor("third_person", ...k("NumpadDivide")), "start_gesture");
});

test("keymap: Alt and Ctrl+Alt keys move the camera", () => {
  assert.equal(commandFor("third_person", ...k("KeyA", { altKey: true })), "spin_around_cw");
  assert.equal(commandFor("third_person", ...k("KeyW", { altKey: true })), "move_forward");
  assert.equal(commandFor("third_person", ...k("KeyW", { altKey: true, ctrlKey: true })), "spin_over");
  assert.equal(commandFor("third_person", ...k("KeyD", { altKey: true, ctrlKey: true, shiftKey: true })), "pan_right");
  assert.equal(commandFor("third_person", ...k("KeyW", { ctrlKey: true })), null, "Ctrl+W is a menu shortcut, not movement");
});

test("keymap: mouselook strafes on A / D, sitting moves the camera", () => {
  assert.equal(commandFor("first_person", ...k("KeyA")), "slide_left");
  assert.equal(commandFor("first_person", ...k("ArrowLeft")), "slide_left");
  assert.equal(commandFor("sitting", ...k("KeyW")), "move_forward_sitting");
  assert.equal(commandFor("sitting", ...k("KeyA")), "spin_around_cw_sitting");
  assert.equal(commandFor("sitting", ...k("KeyF")), null, "no flying from a seat");
  assert.equal(commandFor("third_person", ...k("Numpad8")), "push_forward", "keypad arrows");
});

test("keymap: the tables are complete", () => {
  assert.equal(BINDINGS.third_person.size, 52);
  assert.equal(BINDINGS.first_person.size, 18);
  assert.equal(BINDINGS.sitting.size, 60, "E SHIFT appears twice; the first wins");
  assert.equal(commandFor("sitting", ...k("Space")), "brake_sitting", "Space brakes a vehicle");
  assert.equal(commandFor("sitting", "E", "SHIFT"), "spin_over_sitting");
});
