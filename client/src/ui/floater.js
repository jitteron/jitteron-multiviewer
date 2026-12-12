// Draggable, resizable floating windows ("floaters").
let z = 20;

export class Floater {
  constructor(id, title, { width = 420, height = 520, left, top } = {}) {
    this.el = document.createElement("section");
    this.el.className = "floater";
    this.el.id = id;
    this.el.hidden = true;
    this.el.style.width = `${Math.min(width, innerWidth - 20)}px`;
    this.el.style.height = `${Math.min(height, innerHeight - 70)}px`;
    this.el.style.left = `${left ?? Math.max(10, (innerWidth - width) / 2)}px`;
    this.el.style.top = `${top ?? 60}px`;
    this.el.innerHTML = `<header class="floater-title"><h2></h2><button class="close" title="Close">×</button></header><div class="floater-body"></div>`;
    this.el.querySelector("h2").textContent = title;
    this.body = this.el.querySelector(".floater-body");
    this.el.querySelector(".close").onclick = () => this.hide();
    this.el.addEventListener("pointerdown", () => this.raise());
    const head = this.el.querySelector(".floater-title");
    head.addEventListener("pointerdown", (e) => {
      if (e.target.closest("button")) return;
      const r = this.el.getBoundingClientRect();
      const dx = e.clientX - r.left, dy = e.clientY - r.top;
      const move = (ev) => {
        this.el.style.left = `${Math.max(0, Math.min(innerWidth - 80, ev.clientX - dx))}px`;
        this.el.style.top = `${Math.max(0, Math.min(innerHeight - 40, ev.clientY - dy))}px`;
      };
      const up = () => {
        removeEventListener("pointermove", move);
        removeEventListener("pointerup", up);
      };
      addEventListener("pointermove", move);
      addEventListener("pointerup", up);
    });
    document.getElementById("hud").append(this.el);
  }
  get open() {
    return !this.el.hidden;
  }
  show() {
    this.el.hidden = false;
    this.raise();
    this.onShow?.();
  }
  hide() {
    this.el.hidden = true;
  }
  toggle() {
    this.open ? this.hide() : this.show();
  }
  raise() {
    this.el.style.zIndex = String(++z);
  }
}

/** Small popup menu at a screen position. items: [{ label, fn, disabled } | "-"] */
export function popupMenu(x, y, title, items) {
  closeMenus();
  const m = document.createElement("div");
  m.className = "menu popup";
  if (title) {
    const t = document.createElement("div");
    t.className = "title";
    t.textContent = title;
    m.append(t);
  }
  for (const it of items) {
    if (it === "-") {
      m.append(Object.assign(document.createElement("hr"), { className: "sep" }));
      continue;
    }
    const b = document.createElement("button");
    b.textContent = it.label;
    b.disabled = !!it.disabled;
    b.onclick = () => {
      closeMenus();
      it.fn();
    };
    m.append(b);
  }
  document.body.append(m);
  m.style.left = `${Math.min(x, innerWidth - m.offsetWidth - 8)}px`;
  m.style.top = `${Math.min(y, innerHeight - m.offsetHeight - 8)}px`;
  setTimeout(() => addEventListener("pointerdown", onDown), 0);
  function onDown(e) {
    if (!m.contains(e.target)) closeMenus();
  }
  m._off = () => removeEventListener("pointerdown", onDown);
  return m;
}

export function closeMenus() {
  for (const m of document.querySelectorAll(".menu.popup")) {
    m._off?.();
    m.remove();
  }
}

/** Modal prompt; resolves to the entered string or null. */
export function prompt(title, value = "", { choices } = {}) {
  return new Promise((resolve) => {
    const wrap = document.createElement("div");
    wrap.className = "modal";
    wrap.innerHTML = `<form class="card"><h3></h3><div class="field"></div><div class="row"><button type="submit" class="primary">OK</button><button type="button" class="cancel">Cancel</button></div></form>`;
    wrap.querySelector("h3").textContent = title;
    let input;
    if (choices) {
      input = document.createElement("select");
      for (const [v, label] of choices) input.append(new Option(label, v));
    } else {
      input = document.createElement("input");
      input.value = value;
    }
    wrap.querySelector(".field").append(input);
    const done = (v) => {
      wrap.remove();
      resolve(v);
    };
    wrap.querySelector("form").onsubmit = (e) => {
      e.preventDefault();
      done(input.value);
    };
    wrap.querySelector(".cancel").onclick = () => done(null);
    document.body.append(wrap);
    input.focus();
    input.select?.();
  });
}

/**
 * Ask before doing something: resolves to true for OK. In the page, not the
 * browser's confirm(), which the desktop app's WebView doesn't show (it
 * answers "no" at once there).
 */
export function confirmBox(text, { ok = "OK", danger = true } = {}) {
  return new Promise((resolve) => {
    const d = document.createElement("dialog");
    d.className = "confirm-dialog";
    d.innerHTML = `<form method="dialog" class="stack"><p></p><div class="row"><span class="grow"></span><button value="cancel" class="cancel">Cancel</button><button value="ok" class="ok"></button></div></form>`;
    d.querySelector("p").textContent = text;
    const b = d.querySelector(".ok");
    b.textContent = ok;
    b.className = danger ? "danger" : "primary";
    d.addEventListener("close", () => {
      d.remove();
      resolve(d.returnValue === "ok");
    });
    document.body.append(d);
    d.showModal();
    d.querySelector(".cancel").focus();
  });
}
