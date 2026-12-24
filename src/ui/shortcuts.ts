// Roadmap #20: keyboard shortcuts. Pure dispatch logic (testable);
// app.ts owns the actions. Shortcuts never fire while typing in a
// field, and Space/Enter keep their native meaning on buttons.

export type ShortcutAction =
  | { kind: "toggle-play" }
  | { kind: "seek"; deltaSec: number }
  | { kind: "loop-a" }
  | { kind: "loop-b" }
  | { kind: "mute-selected" }
  | { kind: "solo-stem"; index: number }
  | { kind: "pitch-selected"; delta: number }
  | { kind: "help" }
  | { kind: "close-help" };

export interface ShortcutEventLike {
  key: string;
  shiftKey?: boolean;
  ctrlKey?: boolean;
  metaKey?: boolean;
  altKey?: boolean;
  target?: unknown;
}

interface TargetLike {
  tagName?: string;
  isContentEditable?: boolean;
  type?: string;
}

/** True when the keystroke belongs to a field/control, not us. */
export function isEditableTarget(target: unknown): boolean {
  const node = target as TargetLike | null;
  if (!node || typeof node !== "object") return false;
  if (node.isContentEditable) return true;
  const tag = (node.tagName ?? "").toUpperCase();
  return tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT";
}

function isButtonTarget(target: unknown): boolean {
  const node = target as TargetLike | null;
  return !!node && typeof node === "object" &&
    (node.tagName ?? "").toUpperCase() === "BUTTON";
}

export function resolveShortcut(event: ShortcutEventLike): ShortcutAction | null {
  if (event.ctrlKey || event.metaKey || event.altKey) return null;
  if (isEditableTarget(event.target)) return null;
  const key = event.key;
  switch (key) {
    case " ":
    case "Spacebar":
      // Space on a focused button activates it natively.
      return isButtonTarget(event.target) ? null : { kind: "toggle-play" };
    case "ArrowLeft":
      return { kind: "seek", deltaSec: event.shiftKey ? -15 : -5 };
    case "ArrowRight":
      return { kind: "seek", deltaSec: event.shiftKey ? 15 : 5 };
    case "[":
      return { kind: "loop-a" };
    case "]":
      return { kind: "loop-b" };
    case "m":
    case "M":
      return { kind: "mute-selected" };
    case "+":
    case "=":
      return { kind: "pitch-selected", delta: 1 };
    case "-":
    case "_":
      return { kind: "pitch-selected", delta: -1 };
    case "?":
      return { kind: "help" };
    case "Escape":
      return { kind: "close-help" };
    default:
      if (/^[1-9]$/.test(key)) {
        return { kind: "solo-stem", index: Number(key) - 1 };
      }
      return null;
  }
}

export const SHORTCUT_HELP: { keys: string; action: string }[] = [
  { keys: "Space", action: "Play / pause" },
  { keys: "← / →", action: "Seek −5s / +5s (Shift: 15s)" },
  { keys: "[ / ]", action: "Set loop start A / end B at the playhead" },
  { keys: "1–9", action: "Solo stem 1–9 (also selects it)" },
  { keys: "M", action: "Mute / unmute the selected stem" },
  { keys: "+ / −", action: "Pitch selected stem ±1 semitone" },
  { keys: "?", action: "This help" },
  { keys: "Esc", action: "Close help" },
];

/** MIDI: Web MIDI needs a secure context + permission prompt and is
 *  absent in the Android WebView the APK runs in, so controller
 *  mapping is documented, not half-wired. Feature-detect only. */
export function midiAvailable(nav: { requestMIDIAccess?: unknown } | undefined): boolean {
  return typeof nav?.requestMIDIAccess === "function";
}
