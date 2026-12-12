// Notecard and script windows: read through the legacy asset transfer, edit,
// and save through the upload capabilities (scripts report compile errors).
import { Floater } from "./floater.js";
import { decodeNotecard } from "../session/transfer.js";
import { ASSET } from "../session/inventory.js";

const PERM_MODIFY = 0x4000;
let count = 0;

export function openAssetEditor({ agent, item, toast }) {
  const isScript = item.type === ASSET.LSL_TEXT;
  const canEdit = !!(item.ownerMask & PERM_MODIFY) && !item.library;
  const f = new Floater(`asset-${++count}`, `${isScript ? "Script" : "Notecard"}: ${item.name}`, { width: 520, height: 480, left: 80 + (count % 6) * 24, top: 70 + (count % 6) * 24 });
  f.body.innerHTML = `
    <textarea class="asset-text" spellcheck="${!isScript}" readonly placeholder="Loading…"></textarea>
    <div class="asset-errors small" hidden></div>
    <div class="row small asset-bar">
      <span class="asset-status muted">Loading…</span>
      ${isScript ? `<label class="check"><input type="checkbox" class="mono" checked /> Mono</label>` : ""}
      <button class="save primary" disabled>Save</button>
    </div>`;
  const text = f.body.querySelector(".asset-text");
  const status = f.body.querySelector(".asset-status");
  const save = f.body.querySelector(".save");
  const errors = f.body.querySelector(".asset-errors");
  f.el.querySelector(".close").addEventListener("click", () => setTimeout(() => f.el.remove(), 0));
  f.show();

  let original = "";
  agent.transfers
    .fetchItemAsset(item)
    .then((bytes) => {
      original = isScript ? new TextDecoder().decode(bytes).replace(/\0+$/, "") : decodeNotecard(bytes);
      text.value = original;
      text.readOnly = !canEdit;
      status.textContent = canEdit ? "" : "Read only (no modify permission)";
    })
    .catch((e) => {
      text.placeholder = "";
      status.textContent = e.message;
    });

  text.addEventListener("input", () => {
    save.disabled = !canEdit || text.value === original;
    status.textContent = text.value === original ? "" : "Unsaved changes";
  });
  // tabs indent in scripts instead of leaving the field
  text.addEventListener("keydown", (e) => {
    if (e.key === "Tab" && isScript && !text.readOnly) {
      e.preventDefault();
      const s = text.selectionStart;
      text.setRangeText("    ", s, text.selectionEnd, "end");
      text.dispatchEvent(new Event("input"));
    }
  });
  save.onclick = async () => {
    save.disabled = true;
    status.textContent = "Saving…";
    errors.hidden = true;
    try {
      if (isScript) {
        const r = await agent.transfers.saveScript(item, text.value, f.body.querySelector(".mono").checked);
        if (r.compiled === false) {
          errors.hidden = false;
          errors.textContent = (r.errors || ["Compile failed"]).join("\n");
          status.textContent = "Saved, but it did not compile";
        } else status.textContent = "Saved and compiled";
      } else {
        await agent.transfers.saveNotecard(item, text.value);
        status.textContent = "Saved";
      }
      original = text.value;
      agent.inventory.fetch(item.parent, true).catch(() => {});
    } catch (e) {
      status.textContent = e.message;
      toast?.("Save failed", e.message);
      save.disabled = false;
    }
  };
  return f;
}
