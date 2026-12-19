// World map: terrain tiles from the grid's map server (OpenSimulator layout,
// <map-server-url>map-<z>-<x>-<y>-objects.jpg), region names from
// MapBlockRequest, you and the people around you. Drag to pan, scroll to
// zoom, double-click a spot to teleport there. Zoomed in, the regions we are
// connected to show their parcels: borders and names (world/parcels.js).
import { parcelBorders, parcelAt } from "../world/parcels.js";

const SEA = "#1e3452";
const MIN_PX = 8, MAX_PX = 2048; // pixels per region
const PARCEL_PX = 96; // parcel borders from this zoom on
const PARCEL_NAMES_PX = 192; // and their names from this one

export class WorldMap {
  /**
   * @param {object} o
   * @param {HTMLCanvasElement} o.canvas
   * @param {HTMLElement} [o.status] line under the map for the hovered spot
   * @param {object} o.agent
   * @param {(name: string, x: number, y: number) => void} o.onTeleport
   */
  constructor({ canvas, status, agent, onTeleport }) {
    Object.assign(this, { canvas, status, agent, onTeleport });
    this.ctx = canvas.getContext("2d");
    this.px = 128; // pixels per region
    this.cx = null; // map centre, global metres
    this.cy = null;
    this.blocks = new Map(); // "x,y" -> { name }
    this.tiles = new Map(); // url -> { img, ok }
    this.requested = new Set(); // map block areas asked for
    this.visible = false;
    const offMap = agent.on("map-blocks", (list) => {
      for (const b of list) this.blocks.set(`${b.x},${b.y}`, { name: b.name });
      this.draw();
    });
    const offParcels = agent.on("parcels", () => this.draw());
    this.offBlocks = () => {
      offMap();
      offParcels();
    };
    this.bindInput();
  }

  /** The grid's map tile server, from the login response ("" when it has none). */
  get tileBase() {
    const u = String(this.agent.login?.["map-server-url"] || "").trim();
    return u ? (u.endsWith("/") ? u : `${u}/`) : "";
  }

  /** Global metres of our avatar. */
  me() {
    const r = this.agent.region, p = this.agent.position;
    if (!r || !p) return null;
    return [r.originX + p[0], r.originY + p[1]];
  }

  show() {
    this.visible = true;
    const me = this.me();
    if (this.cx === null && me) [this.cx, this.cy] = me;
    this.resize();
    this.draw();
    clearInterval(this.timer);
    this.timer = setInterval(() => this.visible && this.draw(), 1000); // people move
  }

  hide() {
    this.visible = false;
    clearInterval(this.timer);
  }

  /** Centre on our avatar. */
  recentre() {
    const me = this.me();
    if (me) [this.cx, this.cy] = me;
    this.draw();
  }

  resize() {
    const r = this.canvas.getBoundingClientRect();
    const dpr = Math.min(2, devicePixelRatio || 1);
    const w = Math.max(1, Math.round(r.width * dpr)), h = Math.max(1, Math.round(r.height * dpr));
    if (this.canvas.width !== w || this.canvas.height !== h) {
      this.canvas.width = w;
      this.canvas.height = h;
    }
    this.dpr = dpr;
  }

  // screen (CSS pixels) <-> global metres
  toGlobal(sx, sy) {
    const r = this.canvas.getBoundingClientRect();
    return [this.cx + ((sx - r.width / 2) / this.px) * 256, this.cy - ((sy - r.height / 2) / this.px) * 256];
  }

  bindInput() {
    const c = this.canvas;
    let drag = null;
    c.addEventListener("pointerdown", (e) => {
      drag = { x: e.clientX, y: e.clientY, cx: this.cx, cy: this.cy };
      c.setPointerCapture(e.pointerId);
    });
    c.addEventListener("pointermove", (e) => {
      const r = c.getBoundingClientRect();
      if (drag) {
        this.cx = drag.cx - ((e.clientX - drag.x) / this.px) * 256;
        this.cy = drag.cy + ((e.clientY - drag.y) / this.px) * 256;
        this.draw();
      }
      this.hover(e.clientX - r.left, e.clientY - r.top);
    });
    c.addEventListener("pointerup", () => (drag = null));
    c.addEventListener("pointercancel", () => (drag = null));
    c.addEventListener("wheel", (e) => {
      e.preventDefault();
      const r = c.getBoundingClientRect();
      const sx = e.clientX - r.left, sy = e.clientY - r.top;
      const [gx, gy] = this.toGlobal(sx, sy);
      this.px = Math.max(MIN_PX, Math.min(MAX_PX, this.px * (e.deltaY < 0 ? 1.25 : 0.8)));
      // keep the point under the cursor in place
      this.cx = gx - ((sx - r.width / 2) / this.px) * 256;
      this.cy = gy + ((sy - r.height / 2) / this.px) * 256;
      this.draw();
    }, { passive: false });
    c.addEventListener("dblclick", (e) => {
      const r = c.getBoundingClientRect();
      const [gx, gy] = this.toGlobal(e.clientX - r.left, e.clientY - r.top);
      const rx = Math.floor(gx / 256), ry = Math.floor(gy / 256);
      const b = this.blocks.get(`${rx},${ry}`);
      if (!b) return this.setStatus("No region there.");
      this.onTeleport(b.name, Math.round(gx - rx * 256), Math.round(gy - ry * 256));
    });
  }

  setStatus(text) {
    if (this.status) this.status.textContent = text;
  }

  hover(sx, sy) {
    const [gx, gy] = this.toGlobal(sx, sy);
    const rx = Math.floor(gx / 256), ry = Math.floor(gy / 256);
    const b = this.blocks.get(`${rx},${ry}`);
    const parcel = this.hideParcels ? null : parcelAt(this.regionAt(rx, ry), gx - rx * 256, gy - ry * 256);
    this.setStatus(b ? `${b.name} (${Math.floor(gx - rx * 256)}, ${Math.floor(gy - ry * 256)})${parcel?.name ? ` · ${parcel.name}` : ""} · double-click to teleport` : "");
  }

  /** Parcel names are places: hidden with the location (RLV @showloc). */
  get hideParcels() {
    return !!this.agent.rlv?.hideLocation?.();
  }

  /** The region we are connected to at these grid coordinates, if any. */
  regionAt(rx, ry) {
    for (const r of this.agent.regions?.values?.() || []) if (r.originX === rx * 256 && r.originY === ry * 256) return r;
    return null;
  }

  /** Parcel borders and names of the regions we are connected to. */
  drawParcels(ctx, sx, sy, px, W, H) {
    if (px < PARCEL_PX || this.hideParcels) return;
    // our own region's parcels are asked for when the map shows them (the borders come by themselves)
    this.agent.scanParcels?.(this.agent.region, { maxAgeMs: 600_000 });
    const k = px / 256; // pixels a metre
    for (const r of this.agent.regions?.values?.() || []) {
      const left = sx(r.originX), bottom = sy(r.originY);
      if (left > W || left + px < 0 || bottom < 0 || bottom - px > H) continue;
      const lines = parcelBorders(r);
      if (lines.length) {
        ctx.beginPath();
        for (let i = 0; i < lines.length; i += 4) {
          ctx.moveTo(Math.round(left + lines[i] * k) + 0.5, Math.round(bottom - lines[i + 1] * k) + 0.5);
          ctx.lineTo(Math.round(left + lines[i + 2] * k) + 0.5, Math.round(bottom - lines[i + 3] * k) + 0.5);
        }
        ctx.lineWidth = 3;
        ctx.strokeStyle = "rgba(0,0,0,0.45)";
        ctx.stroke();
        ctx.lineWidth = 1;
        ctx.strokeStyle = "rgba(255,214,102,0.95)";
        ctx.stroke();
      }
      if (px < PARCEL_NAMES_PX) continue;
      ctx.save();
      ctx.font = "11px system-ui, sans-serif";
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      for (const p of r.parcels?.values() || []) {
        if (!p.label || !p.cells || !p.name) continue;
        // as much of the name as the parcel is wide
        const room = Math.max(0, ((p.max?.[0] ?? 256) - (p.min?.[0] ?? 0)) * k - 6);
        let name = p.name.trim();
        if (ctx.measureText(name).width > room) {
          while (name.length > 3 && ctx.measureText(name + "…").width > room) name = name.slice(0, -1);
          if (name.length <= 3) continue;
          name = name.trimEnd() + "…";
        }
        const x = left + p.label[0] * k, y = bottom - p.label[1] * k;
        ctx.lineWidth = 3;
        ctx.strokeStyle = "rgba(0,0,0,0.75)";
        ctx.strokeText(name, x, y);
        ctx.fillStyle = "#ffe9a8";
        ctx.fillText(name, x, y);
      }
      ctx.restore();
    }
  }

  /** Ask the simulator for the regions in view (each 16x16-region block once). */
  requestBlocks(x0, y0, x1, y1) {
    const circuit = this.agent.region?.circuit;
    if (!circuit) return;
    for (let bx = Math.floor(x0 / 16); bx <= Math.floor(x1 / 16); bx++) {
      for (let by = Math.floor(y0 / 16); by <= Math.floor(y1 / 16); by++) {
        const key = `${bx},${by}`;
        if (this.requested.has(key)) continue;
        this.requested.add(key);
        circuit.send("MapBlockRequest", {
          AgentData: { AgentID: this.agent.agentId, SessionID: this.agent.sessionId, Flags: 0, EstateID: 0, Godlike: false },
          PositionData: { MinX: Math.max(0, bx * 16), MaxX: Math.min(65535, bx * 16 + 15), MinY: Math.max(0, by * 16), MaxY: Math.min(65535, by * 16 + 15) },
        }, true);
      }
    }
  }

  tile(url) {
    let t = this.tiles.get(url);
    if (!t) {
      if (this.tiles.size > 600) this.tiles.clear();
      const img = new Image();
      t = { img, ok: false };
      img.onload = () => {
        t.ok = true;
        this.draw();
      };
      img.src = url;
      this.tiles.set(url, t);
    }
    return t;
  }

  draw() {
    // the panel's × hides it without telling us
    if (!this.visible || this.canvas.offsetParent === null) return;
    if (this.cx === null) {
      const me = this.me();
      if (!me) return;
      [this.cx, this.cy] = me;
    }
    this.resize();
    const ctx = this.ctx, dpr = this.dpr;
    const W = this.canvas.width / dpr, H = this.canvas.height / dpr;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.fillStyle = SEA;
    ctx.fillRect(0, 0, W, H);
    const px = this.px;
    const sx = (gx) => W / 2 + ((gx - this.cx) / 256) * px; // global metres -> screen
    const sy = (gy) => H / 2 - ((gy - this.cy) / 256) * px;
    const x0 = Math.floor((this.cx - (W / 2 / px) * 256) / 256), x1 = Math.floor((this.cx + (W / 2 / px) * 256) / 256);
    const y0 = Math.floor((this.cy - (H / 2 / px) * 256) / 256), y1 = Math.floor((this.cy + (H / 2 / px) * 256) / 256);
    this.requestBlocks(x0, y0, x1, y1);

    // terrain tiles: the zoom level whose tiles come out about 256 pixels wide
    const base = this.tileBase;
    if (base) {
      const z = Math.max(1, Math.min(8, 1 + Math.round(Math.log2(256 / px))));
      const span = 1 << (z - 1);
      for (let tx = Math.floor(x0 / span) * span; tx <= x1; tx += span) {
        for (let ty = Math.floor(y0 / span) * span; ty <= y1; ty += span) {
          if (tx < 0 || ty < 0) continue;
          const t = this.tile(`${base}map-${z}-${tx}-${ty}-objects.jpg`);
          if (t.ok) ctx.drawImage(t.img, sx(tx * 256), sy((ty + span) * 256), span * px, span * px);
        }
      }
    }

    // region outlines and names
    ctx.lineWidth = 1;
    ctx.strokeStyle = "rgba(255,255,255,0.18)";
    ctx.font = "12px system-ui, sans-serif";
    ctx.textBaseline = "top";
    for (const [key, b] of this.blocks) {
      const [rx, ry] = key.split(",").map(Number);
      if (rx < x0 - 1 || rx > x1 + 1 || ry < y0 - 1 || ry > y1 + 1) continue;
      const left = sx(rx * 256), top = sy((ry + 1) * 256);
      if (px >= 24) ctx.strokeRect(Math.round(left) + 0.5, Math.round(top) + 0.5, px, px);
      if (px >= 56) {
        ctx.fillStyle = "rgba(0,0,0,0.55)";
        ctx.fillText(b.name, left + 5, top + 5);
        ctx.fillStyle = "#fff";
        ctx.fillText(b.name, left + 4, top + 4);
      }
    }

    this.drawParcels(ctx, sx, sy, px, W, H);

    // people: coarse locations in the regions we're connected to
    for (const r of this.agent.regions?.values?.() || []) {
      for (const c of r.coarse || []) {
        if (!c.id || c.id === this.agent.agentId) continue;
        ctx.fillStyle = "#4ade80";
        ctx.beginPath();
        ctx.arc(sx(r.originX + c.x), sy(r.originY + c.y), 3.5, 0, Math.PI * 2);
        ctx.fill();
      }
    }
    // you
    const me = this.me();
    if (me) {
      ctx.fillStyle = "#facc15";
      ctx.strokeStyle = "#000";
      ctx.lineWidth = 1.5;
      ctx.beginPath();
      ctx.arc(sx(me[0]), sy(me[1]), 5, 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();
    }
    if (!base) {
      ctx.fillStyle = "rgba(255,255,255,0.7)";
      ctx.fillText("This grid has no map tiles.", 8, H - 20);
    }
  }
}
