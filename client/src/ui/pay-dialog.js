// Pay L$: from one of the accounts to a resident (one of the other accounts, a friend,
// someone nearby or in an IM, or a key), or to an object that takes money, as the
// desktop viewer's Pay dialogs do. The dialog itself is the confirmation: its button
// says who gets how much.
import { PAY } from "../session/agent.js";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const QUICK = [1, 5, 10, 20, 50, 100];
const fmt = (n) => `L$${Number(n).toLocaleString("en-US")}`;

/**
 * People an account can pay without typing a key: the other accounts here, then friends,
 * people nearby and in IMs. [{ id, name, note }]
 */
export function payees(s, sessions) {
  const a = s.agent;
  const out = new Map();
  const put = (id, name, note) => {
    if (!id || id === a?.agentId || out.has(id)) return;
    out.set(id, { id, name: name || a?.nameOf?.(id) || id, note });
  };
  for (const o of sessions) if (o !== s && o.agent?.agentId) put(o.agent.agentId, o.label, "your account");
  for (const f of a?.friends?.values?.() || []) put(f.id, null, f.online ? "friend, online" : "friend");
  for (const r of a?.regions?.values?.() || []) for (const c of r.coarse || []) put(c.id, null, "nearby");
  for (const t of s.tabs?.values?.() || []) if (t.target) put(t.target, t.label, "IM");
  return [...out.values()];
}

/**
 * Open the dialog. `from` is the paying session (one of `sessions`, all online); `to` is
 * { kind: "person", id, name } or { kind: "object", id, name, region } or null (choose).
 * Resolves to true when a payment was sent.
 */
export function payDialog({ sessions, from, to = null, toast = () => {} }) {
  const online = sessions.filter((x) => x.online && x.agent);
  if (!online.length) {
    toast("Pay", "No account is online.");
    return Promise.resolve(false);
  }
  if (!online.includes(from)) from = online[0];
  return new Promise((resolve) => {
    const d = document.createElement("dialog");
    d.className = "pay-dialog";
    d.innerHTML = `<form method="dialog" class="stack">
      <h3>Pay</h3>
      <label class="field"><span>From</span><select class="pay-from"></select></label>
      <label class="field pay-to-pick"><span>To</span><input class="pay-to" list="pay-people" placeholder="A name from the list, or a key" autocomplete="off"><datalist id="pay-people"></datalist></label>
      <div class="field pay-to-fixed" hidden><span>To</span><strong class="pay-to-name"></strong></div>
      <label class="field"><span>Amount</span><span class="row pay-amount-row">L$ <input class="pay-amount" type="number" min="1" step="1" inputmode="numeric" required></span></label>
      <div class="row wrap pay-quick"></div>
      <label class="field pay-msg-field"><span>Message (optional)</span><input class="pay-msg" maxlength="127"></label>
      <p class="muted small pay-note"></p>
      <div class="row"><span class="grow"></span><button value="cancel" class="cancel" formnovalidate>Cancel</button><button value="ok" class="primary pay-ok">Pay</button></div>
    </form>`;
    const q = (sel) => d.querySelector(sel);
    const fromSel = q(".pay-from");
    for (const o of online) fromSel.append(new Option(`${o.label}${o.balance != null ? ` · ${fmt(o.balance)}` : ""}`, o.id));
    fromSel.value = from.id;
    const src = () => online.find((o) => o.id === fromSel.value) || from;
    const amount = q(".pay-amount");
    const toInput = q(".pay-to");
    const isObject = to?.kind === "object";
    if (to) {
      q(".pay-to-pick").hidden = true;
      q(".pay-to-fixed").hidden = false;
      q(".pay-to-name").textContent = isObject ? `${to.name || "Object"} (object)` : to.name || to.id;
      if (isObject) {
        q(".pay-msg-field").hidden = true;
        fromSel.disabled = true; // the object is in this account's view
      }
    }
    const fillPeople = () => {
      d._people = payees(src(), sessions);
      q("#pay-people").replaceChildren(...d._people.map((p) => new Option(p.note, p.name)));
    };
    if (!to) fillPeople();
    const target = () => {
      if (to) return { id: to.id, name: to.name || to.id };
      const v = toInput.value.trim();
      if (UUID.test(v)) return { id: v.toLowerCase(), name: src().agent?.nameOf?.(v.toLowerCase()) || v };
      const p = (d._people || []).find((x) => x.name.toLowerCase() === v.toLowerCase());
      return p ? { id: p.id, name: p.name } : null;
    };
    const quick = (values) => {
      const box = q(".pay-quick");
      box.replaceChildren(...values.map((v) => {
        const b = document.createElement("button");
        b.type = "button";
        b.textContent = fmt(v);
        b.onclick = () => {
          amount.value = v;
          update();
        };
        return b;
      }));
    };
    quick(QUICK);
    const update = () => {
      const s = src();
      const n = Math.floor(Number(amount.value));
      const t = target();
      const bal = s.balance;
      const ok = q(".pay-ok");
      let note = bal != null ? `${s.label} has ${fmt(bal)}.` : "Balance not known yet.";
      if (n > 0 && bal != null) note += n > bal ? " That is more than it has." : ` After paying: ${fmt(bal - n)}.`;
      if (!to && toInput.value.trim() && !t) note = "Pick a name from the list, or give a key (UUID).";
      q(".pay-note").textContent = note;
      ok.disabled = !(n > 0) || !t || (bal != null && n > bal);
      ok.textContent = n > 0 && t ? `Pay ${fmt(n)} to ${t.name}` : "Pay";
    };
    fromSel.onchange = () => {
      fillPeople();
      src().agent?.requestBalance?.();
      update();
    };
    amount.oninput = update;
    toInput.oninput = update;
    // an object's own amounts, as its pay buttons say
    if (isObject) {
      from.agent.requestPayPrice?.(to.region, to.id).then((p) => {
        if (!p) return;
        const btns = p.buttons.filter((v) => v > 0);
        if (btns.length) quick(btns);
        if (p.defaultPrice > 0) amount.value = p.defaultPrice;
        if (p.defaultPrice === -1) {
          // the object only takes its button amounts
          amount.readOnly = true;
          amount.title = "This object takes only the amounts on its buttons";
        }
        update();
      });
    }
    const balOff = online.map((o) => o.on?.("change", (what) => what === "place" && update()));
    from.agent?.requestBalance?.();
    d.addEventListener("close", () => {
      for (const off of balOff) off?.();
      const ok = d.returnValue === "ok";
      d.remove();
      if (!ok) return resolve(false);
      const s = src();
      const t = target();
      const n = Math.floor(Number(amount.value));
      try {
        if (isObject) s.agent.pay(to.id, n, { type: PAY.OBJECT, description: to.name || "", region: to.region });
        else s.agent.pay(t.id, n, { type: PAY.GIFT, description: q(".pay-msg").value.trim() });
      } catch (e) {
        toast("Pay", e.message);
        return resolve(false);
      }
      // the grid's answer ("You paid … L$10.") comes in nearby chat; a refusal as a toast
      const off = s.agent.on("money", (m) => {
        if (!m.type && m.success) return;
        off();
        clearTimeout(timer);
        if (!m.success) toast("Pay", m.description || "The payment did not go through.");
      });
      const timer = setTimeout(() => off(), 15000);
      resolve(true);
    });
    document.body.append(d);
    d.showModal();
    update();
    (to ? amount : toInput).focus();
  });
}
