// Work only, or everything: one word in ~/.config/view-scope, "work" (the default: no file, or
// any other word) or "all". The command view-scope writes it, here and on the other desktops;
// other screens read the same file. With "work", the spaces in a folder marked personal
// (folders.js) leave every list, except the one in front. Nothing else about them changes.
import { exec, home, readTextFile, notify } from "herdr";
import { KEYS, read, write } from "../lib/store.js";

export const word = (text) => (String(text ?? "").trim() === "all" ? "all" : "work");
export const hidesPersonal = () => read(KEYS.scope, "work") !== "all";

// The host reads the file again every second, so a change made elsewhere shows at once.
// A read that began before a click, or while the click is being saved, is dropped.
let clicks = 0, saving = 0;
export async function loadScope() {
  const at = clicks;
  const text = await readTextFile(`${home()}/.config/view-scope`).catch(() => "");
  if (at === clicks && !saving) write(KEYS.scope, word(text));
}

export async function setScope(to) {
  clicks++; saving++;
  write(KEYS.scope, word(to));
  const r = await exec("sh", ["-c", '"$HOME/bin/view-scope" "$1"', "sh", word(to)], {}).catch(() => null);
  saving--;
  // 3: changed here, but another desktop did not answer.
  if (r?.code === 3) notify({ title: "Changed on this computer only", timeout: 4000 });
  else if (r?.code !== 0) notify({ title: "Could not save the work or personal setting", timeout: 4000 });
}
