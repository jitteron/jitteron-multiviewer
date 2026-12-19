// Mini-map: terrain shaded by height, water, parcel borders, avatars (coarse locations) and you.
import { parcelBorders } from "../world/parcels.js";
export class Minimap {
  constructor(canvas, agent, onClick) {
    this.canvas = canvas;
    this.ctx = canvas.getContext("2d");
    this.agent = agent;
    this.dirty = true;
    this.terrain = null;
    this.terrainKey = "";
    this.last = 0;
    canvas.addEventListener("dblclick", (e) => {
      const r = canvas.getBoundingClientRect();
      const size = agent.region?.size || 256;
      const x = ((e.clientX - r.left) / r.width) * size;
      const y = (1 - (e.clientY - r.top) / r.height) * size;
      onClick?.(x, y);
    });
  }

  buildTerrain() {
    const r = this.agent.region;
    if (!r) return;
    const hm = r.heightmap;
    const s = hm.size;
    const img = new ImageData(s, s);
    const water = r.waterHeight;
    for (let y = 0; y < s; y++) {
      for (let x = 0; x < s; x++) {
        const h = hm.h[y * s + x];
        const o = ((s - 1 - y) * s + x) * 4;
        // simple slope shading
        const hx = hm.h[y * s + Math.min(s - 1, x + 1)] - h;
        const hy = hm.h[Math.min(s - 1, y + 1) * s + x] - h;
        const shade = Math.max(0.55, Math.min(1.25, 1 + (hx - hy) * 0.15));
        let c;
        if (h < water) {
          const d = Math.min(1, (water - h) / 15);
          c = [30 - 15 * d, 80 - 40 * d, 130 - 40 * d];
        } else {
          const t = Math.min(1, (h - water) / 60);
          c = [70 + 90 * t, 110 + 40 * t, 55 + 80 * t];
        }
        img.data[o] = c[0] * shade;
        img.data[o + 1] = c[1] * shade;
        img.data[o + 2] = c[2] * shade;
        img.data[o + 3] = 255;
      }
    }
    if (!this.terrain || this.terrain.width !== s) {
      this.terrain = document.createElement("canvas");
      this.terrain.width = this.terrain.height = s;
    }
    this.terrain.getContext("2d").putImageData(img, 0, 0);
  }

  draw() {
    const now = performance.now();
    if (now - this.last < 250) return;
    this.last = now;
    const r = this.agent.region;
    if (!r) return;
    const key = `${r.handle}:${r.heightmap.version}:${r.waterHeight}`;
    if (key !== this.terrainKey) {
      this.terrainKey = key;
      this.buildTerrain();
    }
    const ctx = this.ctx;
    const W = this.canvas.width, H = this.canvas.height;
    const size = r.size || 256;
    ctx.clearRect(0, 0, W, H);
    if (this.terrain) ctx.drawImage(this.terrain, 0, 0, W, H);
    const toX = (x) => (x / size) * W;
    const toY = (y) => H - (y / size) * H;
    // parcel borders
    const lines = parcelBorders(r);
    if (lines.length) {
      ctx.beginPath();
      for (let i = 0; i < lines.length; i += 4) {
        ctx.moveTo(Math.round(toX(lines[i])) + 0.5, Math.round(toY(lines[i + 1])) + 0.5);
        ctx.lineTo(Math.round(toX(lines[i + 2])) + 0.5, Math.round(toY(lines[i + 3])) + 0.5);
      }
      ctx.lineWidth = 1;
      ctx.strokeStyle = "rgba(255,214,102,0.7)";
      ctx.stroke();
    }
    // other avatars
    ctx.fillStyle = "#4ade80";
    ctx.strokeStyle = "rgba(0,0,0,0.6)";
    for (const c of r.coarse) {
      if (c.id === this.agent.agentId) continue;
      ctx.beginPath();
      ctx.arc(toX(c.x), toY(c.y), 3.2, 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();
    }
    // you
    const p = this.agent.position || [128, 128, 0];
    const x = toX(p[0]), y = toY(p[1]);
    const a = -this.agent.bodyYaw;
    ctx.save();
    ctx.translate(x, y);
    ctx.rotate(a);
    ctx.fillStyle = "#facc15";
    ctx.beginPath();
    ctx.moveTo(8, 0);
    ctx.lineTo(-5, 5);
    ctx.lineTo(-2, 0);
    ctx.lineTo(-5, -5);
    ctx.closePath();
    ctx.fill();
    ctx.stroke();
    ctx.restore();
    // north marker
    ctx.fillStyle = "rgba(255,255,255,0.8)";
    ctx.font = "bold 11px system-ui";
    ctx.fillText("N", W / 2 - 4, 12);
  }
}
