// Firestorm's default key bindings (indra/newview/app_settings/key_bindings.xml),
// per mode, as "KEY MASK command", plus SPACE while sitting (brake_sitting: a
// vehicle's brake, see main.js). Gamepad, flycam and appearance-editing
// entries are left out; the mouse entries (MMB voice, LMB script trigger) are
// handled by the pointer code in main.js.

const TABLES = {
  first_person: `
    A NONE slide_left
    D NONE slide_right
    W NONE push_forward
    S NONE push_backward
    E NONE jump
    C NONE push_down
    C SHIFT toggle_down
    F NONE toggle_fly
    LEFT NONE slide_left
    RIGHT NONE slide_right
    UP NONE push_forward
    DOWN NONE push_backward
    PGUP NONE jump
    PGDN NONE push_down
    HOME NONE toggle_fly
    SPACE NONE stop_moving
    ENTER NONE start_chat
    DIVIDE NONE start_gesture`,
  third_person: `
    A NONE turn_left
    D NONE turn_right
    A SHIFT slide_left
    D SHIFT slide_right
    W NONE push_forward
    S NONE push_backward
    E NONE jump
    C NONE push_down
    C SHIFT toggle_down
    R NONE roll_left
    T NONE roll_right
    F NONE toggle_fly
    SPACE NONE stop_moving
    ENTER NONE start_chat
    DIVIDE NONE start_gesture
    LEFT NONE turn_left
    LEFT SHIFT slide_left
    RIGHT NONE turn_right
    RIGHT SHIFT slide_right
    UP NONE push_forward
    DOWN NONE push_backward
    PGUP NONE jump
    PGDN NONE push_down
    HOME NONE toggle_fly
    LEFT ALT spin_around_cw
    RIGHT ALT spin_around_ccw
    UP ALT move_forward
    DOWN ALT move_backward
    PGUP ALT spin_over
    PGDN ALT spin_under
    A ALT spin_around_cw
    D ALT spin_around_ccw
    W ALT move_forward
    S ALT move_backward
    E ALT spin_over
    C ALT spin_under
    W CTL_ALT spin_over
    S CTL_ALT spin_under
    UP CTL_ALT spin_over
    DOWN CTL_ALT spin_under
    A CTL_ALT_SHIFT pan_left
    D CTL_ALT_SHIFT pan_right
    W CTL_ALT_SHIFT pan_up
    S CTL_ALT_SHIFT pan_down
    LEFT CTL_ALT_SHIFT pan_left
    RIGHT CTL_ALT_SHIFT pan_right
    UP CTL_ALT_SHIFT pan_up
    DOWN CTL_ALT_SHIFT pan_down
    Q SHIFT roll_left
    E SHIFT roll_right
    Q CTL_SHIFT roll_reset
    E CTL_SHIFT roll_reset`,
  sitting: `
    A ALT spin_around_cw
    D ALT spin_around_ccw
    W ALT move_forward
    S ALT move_backward
    E ALT spin_over_sitting
    C ALT spin_under_sitting
    LEFT ALT spin_around_cw
    RIGHT ALT spin_around_ccw
    UP ALT move_forward
    DOWN ALT move_backward
    PGUP ALT spin_over
    PGDN ALT spin_under
    W CTL_ALT spin_over
    S CTL_ALT spin_under
    E CTL_ALT spin_over
    C CTL_ALT spin_under
    UP CTL_ALT spin_over
    DOWN CTL_ALT spin_under
    PGUP CTL_ALT spin_over
    PGDN CTL_ALT spin_under
    A NONE spin_around_cw_sitting
    D NONE spin_around_ccw_sitting
    W NONE move_forward_sitting
    S NONE move_backward_sitting
    E NONE spin_over_sitting
    C NONE spin_under_sitting
    R NONE roll_left
    T NONE roll_right
    LEFT NONE spin_around_cw_sitting
    RIGHT NONE spin_around_ccw_sitting
    UP NONE move_forward_sitting
    DOWN NONE move_backward_sitting
    PGUP NONE spin_over_sitting
    PGDN NONE spin_under_sitting
    A SHIFT slide_left
    D SHIFT slide_right
    W SHIFT move_forward_sitting
    S SHIFT move_backward_sitting
    E SHIFT spin_over_sitting
    C SHIFT spin_under_sitting
    LEFT SHIFT slide_left
    RIGHT SHIFT slide_right
    UP SHIFT move_forward_sitting
    DOWN SHIFT move_backward_sitting
    PGUP SHIFT spin_over_sitting
    PGDN SHIFT spin_under_sitting
    A CTL_ALT_SHIFT pan_left
    D CTL_ALT_SHIFT pan_right
    W CTL_ALT_SHIFT pan_up
    S CTL_ALT_SHIFT pan_down
    LEFT CTL_ALT_SHIFT pan_left
    RIGHT CTL_ALT_SHIFT pan_right
    UP CTL_ALT_SHIFT pan_up
    DOWN CTL_ALT_SHIFT pan_down
    ENTER NONE start_chat
    DIVIDE NONE start_gesture
    Q SHIFT roll_left
    E SHIFT roll_right
    Q CTL_SHIFT roll_reset
    E CTL_SHIFT roll_reset
    SPACE NONE brake_sitting`,
};

/**
 * mode -> Map("KEY MASK" -> command). Where the file binds a key twice (sitting:
 * E SHIFT), the first binding wins, as in the viewer's key scan.
 */
export const BINDINGS = Object.fromEntries(
  Object.entries(TABLES).map(([mode, text]) => {
    const m = new Map();
    for (const [k, mask, c] of text.trim().split("\n").map((l) => l.trim().split(/\s+/))) if (!m.has(`${k} ${mask}`)) m.set(`${k} ${mask}`, c);
    return [mode, m];
  }),
);

/** Commands that act once per key press; everything else acts while the key is held. */
export const ONE_SHOT = new Set(["toggle_fly", "toggle_down", "stop_moving", "start_chat", "start_gesture", "roll_reset"]);

/** KeyboardEvent.code -> the viewer's key name (physical keys, so layouts don't move WASD). */
export function keyName(code) {
  if (/^Key[A-Z]$/.test(code)) return code.slice(3);
  if (/^Digit[0-9]$/.test(code)) return code.slice(5);
  return {
    ArrowLeft: "LEFT", ArrowRight: "RIGHT", ArrowUp: "UP", ArrowDown: "DOWN",
    PageUp: "PGUP", PageDown: "PGDN", Home: "HOME", End: "END", Space: "SPACE",
    Enter: "ENTER", NumpadEnter: "ENTER", NumpadDivide: "DIVIDE", Escape: "ESCAPE", Delete: "DEL",
    Numpad4: "PAD_LEFT", Numpad6: "PAD_RIGHT", Numpad8: "PAD_UP", Numpad2: "PAD_DOWN",
    Numpad9: "PAD_PGUP", Numpad3: "PAD_PGDN", Numpad7: "PAD_HOME",
  }[code] || null;
}

/** Modifier state -> the mask names used in key_bindings.xml. */
export function maskName({ ctrlKey, altKey, shiftKey }) {
  return [ctrlKey && "CTL", altKey && "ALT", shiftKey && "SHIFT"].filter(Boolean).join("_") || "NONE";
}

// With Num Lock off the keypad keys move the avatar as their arrows do
const PAD = { PAD_LEFT: "LEFT", PAD_RIGHT: "RIGHT", PAD_UP: "UP", PAD_DOWN: "DOWN", PAD_PGUP: "PGUP", PAD_PGDN: "PGDN", PAD_HOME: "HOME" };

/**
 * The command bound to a key in a mode, or null. Keys pressed with Shift and no
 * Shift binding of their own act as without it (Shift+W still walks forward).
 */
export function commandFor(mode, key, mask) {
  const t = BINDINGS[mode];
  if (!t || !key) return null;
  key = PAD[key] || key;
  return t.get(`${key} ${mask}`) || (mask === "SHIFT" ? t.get(`${key} NONE`) : null) || null;
}
