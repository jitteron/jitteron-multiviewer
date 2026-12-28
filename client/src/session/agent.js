// The agent session: login, simulator circuits, capabilities, event queues,
// and the message handlers that keep the world model current. UI and renderer
// subscribe to events emitted here.
import { parseTemplate } from "../net/template.js";
import { MessageCodec, bytesToString, stringToBytes } from "../net/codec.js";
import { UdpTransport, NativeUdpTransport } from "../net/transport.js";
import { Circuit } from "../net/circuit.js";
import { CapsClient, NativeCapsClient, EventQueue } from "../net/caps.js";
import { IS_TAURI, nativeFetch, nativeLogin } from "../net/platform.js";
import { uuidXor, NULL_UUID, uuidFromBytes } from "../net/uuid.js";
import { Region, handleToGrid, gridToHandle } from "../world/region.js";
import { decodeLayer, LAYER_LAND, LAYER_LAND_LARGE } from "../world/terrain.js";
import { parseObjectUpdateBlock, parseCompressedObject, parseTerseUpdate, parseTextureEntry, PCODE_AVATAR, attachmentPointFromState } from "../world/objects.js";
import { BAKES } from "../avatar/formats.js";
import { GLTF_OVERRIDE_METHOD, parseOverrideMessage } from "../render/gltf-materials.js";
import { CELLS, CELL, parcelState, applyOverlay, recordParcel, overlayPieces } from "../world/parcels.js";
import { Inventory } from "./inventory.js";
import { AOEngine, ANIM } from "./ao.js";
import { Directory } from "./directory.js";
import { Groups, toPowers, splitNotice, parseNoticeBucket } from "./groups.js";
import { Transfers } from "./transfer.js";
import { Builder, parseObjectProperties } from "./build.js";
import { Experiences } from "./experiences.js";
import { Rlv, RLV_POINTS } from "./rlv.js";
import { VIEWER_CHANNEL, VIEWER_VERSION } from "../net/platform.js";
import { LLSD } from "../net/llsd.js";

/** The sequence id of our own questions about parcels (the desktop viewer's ids are -10000 to -50000). */
const PARCEL_SCAN_SEQ = -61000;

/** Hover height goes this far up and down, in metres (the grid's own limit). */
export const MAX_HOVER = 2;

export const CONTROL = {
  AT_POS: 0x1,
  AT_NEG: 0x2,
  LEFT_POS: 0x4,
  LEFT_NEG: 0x8,
  UP_POS: 0x10,
  UP_NEG: 0x20,
  // turning: scripts see these as CONTROL_ROT_LEFT / CONTROL_ROT_RIGHT
  YAW_POS: 0x100,
  YAW_NEG: 0x200,
  FAST_AT: 0x400,
  FLY: 0x2000,
  STOP: 0x4000,
  STAND_UP: 0x10000,
  SIT_ON_GROUND: 0x20000,
  MOUSELOOK: 0x40000,
  TURN_LEFT: 0x2000000,
  TURN_RIGHT: 0x4000000,
  AWAY: 0x8000000,
  LBUTTON_DOWN: 0x10000000,
  LBUTTON_UP: 0x20000000,
  ML_LBUTTON_DOWN: 0x40000000,
  ML_LBUTTON_UP: 0x80000000,
};

export const IM = {
  MESSAGE: 0,
  MESSAGE_BOX: 1,
  GROUP_INVITE: 3,
  SESSION_GROUP_START: 15,
  GROUP_NOTICE: 32,
  GROUP_NOTICE_REQUESTED: 37,
  GROUP_INVITATION_ACCEPT: 35,
  GROUP_INVITATION_DECLINE: 36,
  INVENTORY_OFFERED: 4,
  INVENTORY_ACCEPTED: 5,
  INVENTORY_DECLINED: 6,
  TASK_INVENTORY_OFFERED: 9,
  TASK_INVENTORY_ACCEPTED: 10,
  TASK_INVENTORY_DECLINED: 11,
  SESSION_SEND: 17,
  SESSION_LEAVE: 18,
  FROM_OBJECT: 19,
  FROM_TASK: 20,
  LURE_USER: 22,
  LURE_ACCEPTED: 23,
  LURE_DECLINED: 24,
  GODLIKE_LURE_USER: 25,
  REQUEST_TELEPORT: 26,
  GOTO_URL: 28,
  FROM_TASK_AS_ALERT: 31,
  FRIENDSHIP_OFFERED: 38,
  FRIENDSHIP_ACCEPTED: 39,
  TYPING_START: 41,
  TYPING_STOP: 42,
};
// IMs whose sender name is an avatar's own (FROM_OBJECT/FROM_TASK carry an object's name)
const NAME_DIALOGS = new Set([IM.MESSAGE, IM.SESSION_SEND, IM.LURE_USER, IM.REQUEST_TELEPORT, IM.FRIENDSHIP_OFFERED, IM.INVENTORY_OFFERED, IM.TYPING_START, IM.TYPING_STOP]);

class Emitter {
  constructor() {
    this.l = new Map();
  }
  on(ev, fn) {
    if (!this.l.has(ev)) this.l.set(ev, new Set());
    this.l.get(ev).add(fn);
    return () => this.l.get(ev)?.delete(fn);
  }
  emit(ev, ...args) {
    for (const fn of this.l.get(ev) || []) {
      try {
        fn(...args);
      } catch (e) {
        console.error(`listener ${ev}`, e);
      }
    }
  }
}

let templatePromise = null;
function loadTemplate() {
  if (!templatePromise) {
    templatePromise = fetch("/message_template.msg").then((r) => {
      if (!r.ok) throw new Error("message template unavailable on server");
      return r.text();
    }).then(parseTemplate);
  }
  return templatePromise;
}

function bytesToHandle(b) {
  if (typeof b === "bigint") return b;
  if (typeof b === "number") return BigInt(b);
  if (b instanceof Uint8Array && b.length >= 8) {
    let h = 0n;
    for (let i = 0; i < 8; i++) h = (h << 8n) | BigInt(b[i]);
    return h;
  }
  return 0n;
}
function bytesToIp(b) {
  if (typeof b === "string") return b;
  if (b instanceof Uint8Array && b.length >= 4) return `${b[0]}.${b[1]}.${b[2]}.${b[3]}`;
  return "0.0.0.0";
}
/** SurfaceInfo for ObjectGrab / GrabUpdate / DeGrab from a pick's surface (llDetectedTouch*). */
export function surfaceInfo(obj, face = 0, surface = null) {
  const s = surface || {};
  const v3 = (a) => (a ? [a[0], a[1], a[2] ?? 0] : [0, 0, 0]);
  return [{ UVCoord: v3(s.uv), STCoord: v3(s.st), FaceIndex: face, Position: s.position || obj.position || [0, 0, 0], Normal: s.normal || [0, 0, 1], Binormal: s.binormal || [1, 0, 0] }];
}
function sameSound(a, b) {
  if (!a || !b) return !a === !b;
  return a.soundId === b.soundId && a.gain === b.gain && a.flags === b.flags && a.radius === b.radius;
}
/** A string field from UDP (bytes) or the event queue (string). */
function str(v) {
  if (v == null) return "";
  if (typeof v === "string") return v;
  if (v instanceof Uint8Array) return bytesToString(v);
  return String(v);
}
function unquote(s) {
  return String(s || "").replace(/^"|"$/g, "");
}

// Connection health (Agent.checkConnection)
const PING_EVERY_MS = 5000;
const STALL_MS = 15_000; // no packet for this long: shown as "no answer"
const LOST_MS = 60_000; // …and this long: disconnected (and retried)

/** Money transaction types (lltransactiontypes.h) the viewer sends. */
export const PAY = { GIFT: 5001, OBJECT: 5008 };
/** Object update flag: a script in it takes money (money() event). */
export const FLAGS_TAKES_MONEY = 0x200;

export class Agent extends Emitter {
  constructor() {
    super();
    this.codec = null;
    this.transport = null;
    this.caps = null;
    this.login = null;
    this.agentId = null;
    this.sessionId = null;
    this.circuitCode = 0;
    this.firstName = "";
    this.lastName = "";
    this.regions = new Map(); // handle(string) -> Region
    this.region = null; // the region the agent is in
    this.position = [128, 128, 30];
    this.velocity = [0, 0, 0];
    this.bodyYaw = 0;
    this.headPitch = 0;
    this.controls = 0;
    // per control bit: how many scripts took it (kept from the avatar / passed on), from ScriptControlChange
    this.controlsTaken = new Array(32).fill(0);
    this.controlsPassedOn = new Array(32).fill(0);
    this.alwaysRun = false; // Ctrl+R
    this.running = false; // tap-tap-hold run
    this.flying = false;
    this.sitting = false;
    this.mouselook = false;
    this.camera = { center: [128, 128, 30], at: [1, 0, 0], left: [0, 1, 0], up: [0, 0, 1] };
    this.drawDistance = 128;
    this.names = new Map(); // uuid -> name
    this.appearances = new Map(); // avatar uuid -> { bakes, version, hover }
    this.hoverHeight = null; // metres, as chosen here; null = never chosen: whatever the grid has
    this.animations = new Map(); // avatar uuid -> [anim ids]
    this.friends = new Map(); // uuid -> { id, online, rights }
    this.status = "offline";
    this.updateTimer = null;
    this.teleporting = false;
    this.pendingNameReq = new Set();
    this.nameReqTimer = null;
    this.rlvEnabled = false; // set before signIn: RLV (RestrainedLove API) for this session
    this.rlv = null;
    // { id, name, title } as the grid reports it (AgentDataUpdate). The viewer never
    // changes the active group by itself: only activateGroup does, when it is chosen.
    this.activeGroup = null;
    this.groups = []; // the account's groups, from AgentGroupDataUpdate (see parseGroupList)
    this.sitTarget = null; // seat uuid while sitting on an object
    this.sitFrom = null; // where we stood before sitting (@standtp)
    this.viewerName = `${VIEWER_CHANNEL} ${VIEWER_VERSION}`;
  }

  log(msg) {
    console.log(`[agent] ${msg}`);
    this.emit("log", msg);
  }

  get fullName() {
    return this.lastName && this.lastName !== "Resident" ? `${this.firstName} ${this.lastName}` : this.firstName;
  }

  // -------------------------------------------------------------------------
  // Login
  // -------------------------------------------------------------------------
  async signIn(opts) {
    this.status = "connecting";
    this.gridName = opts.loginUri || opts.grid || ""; // where we logged in
    this.emit("status", "Contacting login server…");
    const deviceId = getDeviceId();
    let data;
    if (IS_TAURI) {
      // desktop app: straight to the grid's login server
      try {
        data = await nativeLogin({ ...opts, deviceId, platform: navigator.userAgent.slice(0, 120) });
      } catch (e) {
        data = { login: "false", reason: "network", message: e.message };
      }
    } else {
      const res = await fetch("/api/login", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ...opts, deviceId, platform: navigator.userAgent.slice(0, 120) }),
      });
      data = await res.json();
    }
    if (String(data.login) !== "true") {
      this.status = "offline";
      const err = new Error(data.message || data.reason || "Login failed");
      err.login = data;
      throw err;
    }
    this.login = data;
    this.agentId = data.agent_id;
    this.sessionId = data.session_id;
    this.secureSessionId = data.secure_session_id;
    this.circuitCode = Number(data.circuit_code) >>> 0;
    this.firstName = unquote(data.first_name);
    this.lastName = unquote(data.last_name);
    this.names.set(this.agentId, this.fullName);
    for (const b of data["buddy-list"] || []) this.friends.set(b.buddy_id, { id: b.buddy_id, online: false, rightsGiven: b.buddy_rights_given, rightsHas: b.buddy_rights_has });
    this.inventorySkeleton = data["inventory-skeleton"] || [];
    this.mfaHash = data.mfa_hash;
    // per-account prices (texture_upload_cost, animation_upload_cost, …): what the grid charges this account
    const benefits = Array.isArray(data.account_level_benefits) ? data.account_level_benefits[0] : data.account_level_benefits;
    this.benefits = benefits && typeof benefits === "object" ? benefits : null;
    this.appearanceService = data.agent_appearance_service || "";
    this.inventory = new Inventory(this);
    this.ao = new AOEngine(this);
    this.inventory.init(data);
    this.directory = new Directory(this);
    this.groupMgr = new Groups(this);
    this.transfers = new Transfers(this);
    this.builder = new Builder(this);
    this.experiences = new Experiences(this);
    this.rlv = this.rlvEnabled ? new Rlv(this) : null;

    this.emit("status", "Loading protocol template…");
    const tpl = await loadTemplate();
    this.codec = new MessageCodec(tpl);
    if (IS_TAURI) {
      const { invoke, Channel } = await import("@tauri-apps/api/core");
      this.caps = new NativeCapsClient(nativeFetch);
      this.transport = new NativeUdpTransport(invoke, Channel);
    } else {
      this.caps = new CapsClient(data.relayToken);
      this.transport = new UdpTransport(data.relayToken);
    }
    this.transport.onclose = () => {
      if (this.status === "online") this.disconnected(IS_TAURI ? "Network connection closed" : "Connection to relay lost");
    };
    this.emit("status", IS_TAURI ? "Opening connection…" : "Connecting to relay…");
    await this.transport.connect();
    return data;
  }

  /** Open the circuit to the login region. Call after UI/renderer listeners are attached. */
  enterWorld() {
    const data = this.login;
    const handle = gridToHandle(Number(data.region_x), Number(data.region_y));
    const region = this.connectRegion(handle, data.sim_ip, Number(data.sim_port), data.seed_capability, true);
    this.setAgentRegion(region);
    try {
      const look = JSON.parse(String(data.look_at || "[1,0,0]").replace(/r/g, ""));
      this.bodyYaw = Math.atan2(look[1], look[0]);
    } catch {}
    this.status = "online";
    this.emit("login", data);
    this.startUpdates();
    if (this.friends.size) this.requestNames([...this.friends.keys()]);
  }

  connectRegion(handle, ip, port, seedCap, isMain) {
    const key = String(handle);
    let region = this.regions.get(key);
    if (region && region.circuit && !region.circuit.closed) {
      if (seedCap && !region.seedCap) this.setupCaps(region, seedCap);
      return region;
    }
    region = new Region(handle);
    region.ip = ip;
    region.port = port;
    region.isMain = isMain;
    this.regions.set(key, region);
    region.circuit = new Circuit({
      transport: this.transport,
      codec: this.codec,
      ip,
      port,
      code: this.circuitCode,
      onMessage: (pkt) => this.handleMessage(region, pkt),
      onLog: (m) => this.log(m),
    });
    region.circuit.send("UseCircuitCode", { CircuitCode: { Code: this.circuitCode, SessionID: this.sessionId, ID: this.agentId } }, true);
    if (isMain) this.completeMovement(region);
    if (seedCap) this.setupCaps(region, seedCap);
    this.emit("region-added", region);
    return region;
  }

  completeMovement(region) {
    const c = region.circuit;
    c.send("CompleteAgentMovement", { AgentData: { AgentID: this.agentId, SessionID: this.sessionId, CircuitCode: this.circuitCode } }, true);
    this.sendThrottle(region);
    c.send("AgentHeightWidth", {
      AgentData: { AgentID: this.agentId, SessionID: this.sessionId, CircuitCode: this.circuitCode },
      HeightWidthBlock: { GenCounter: 0, Height: Math.round(innerHeight), Width: Math.round(innerWidth) },
    }, true);
  }

  /**
   * Bandwidth the simulators may use for us. Headless sessions (no graphics)
   * ask for less: they still need object updates, but few textures.
   */
  setLowBandwidth(on) {
    if (this.lowBandwidth === !!on) return;
    this.lowBandwidth = !!on;
    for (const r of this.regions.values()) if (r.circuit && !r.circuit.closed) this.sendThrottle(r);
  }

  sendThrottle(region) {
    // bits per second: resend, land, wind, cloud, task, texture, asset
    const kbps = this.lowBandwidth ? [50, 60, 0, 0, 200, 30, 60] : [150, 170, 34, 34, 446, 446, 220];
    this.throttleGen = (this.throttleGen || 0) + 1;
    const buf = new Uint8Array(28);
    const dv = new DataView(buf.buffer);
    kbps.forEach((v, i) => dv.setFloat32(i * 4, v * 1000, true));
    region.circuit.send("AgentThrottle", {
      AgentData: { AgentID: this.agentId, SessionID: this.sessionId, CircuitCode: this.circuitCode },
      Throttle: { GenCounter: this.throttleGen, Throttles: buf },
    }, true);
  }

  async setupCaps(region, seedCap) {
    region.seedCap = seedCap;
    try {
      region.caps = await this.caps.resolveSeed(seedCap);
    } catch (e) {
      this.log(`seed capability failed for ${region.name || region.handle}: ${e.message}`);
      return;
    }
    this.emit("caps", region);
    // Firestorm AO: read #Firestorm/#AO once inventory can be fetched
    if (region === this.region && this.ao && !this.ao.loaded && region.caps.FetchInventoryDescendents2) this.ao.load().catch((e) => this.log(`AO: ${e.message}`));
    if (region.caps.EventQueueGet) {
      region.eq = new EventQueue(this.caps, region.caps.EventQueueGet, (msg, body) => this.handleEvent(region, msg, body), (m) => this.log(m));
      region.eq.start();
    }
    if (region === this.region) this.afterMainCaps(region);
  }

  async afterMainCaps(region) {
    this.resendHoverHeight();
    // Wear the rest of the outfit's attachments (the simulator restores only some)
    if (!this.outfitAttached && region.caps.FetchInventoryDescendents2 && this.inventory.cof) {
      this.outfitAttached = true;
      this.inventory
        .attachOutfitAtLogin()
        .then((l) => l.length && this.log(`attached from outfit: ${l.map((it) => it.name).join(", ")}`))
        .catch((e) => this.log(`outfit attachments: ${e.message}`));
    }
    // Ask for a fresh appearance bake from the current outfit (server-side baking)
    const cof = this.inventorySkeleton.find((f) => Number(f.type_default) === 46);
    if (region.caps.UpdateAvatarAppearance && cof && !this.appearanceSent) {
      this.appearanceSent = true;
      try {
        await this.caps.llsd(region.caps.UpdateAvatarAppearance, { cof_version: Number(cof.version) || 0 });
      } catch (e) {
        this.log(`appearance update: ${e.message}`);
      }
    }
  }

  setAgentRegion(region) {
    this.region = region;
    region.isMain = true;
    this.emit("region-changed", region);
    this.resendHoverHeight(); // a neighbour we walked into has its capabilities already
  }

  // -------------------------------------------------------------------------
  // Hover height (Firestorm's "Hover Height": the avatar a little up or down)
  // -------------------------------------------------------------------------
  /** The hover height in force: the one chosen here, else what the grid says our avatar has. */
  get currentHover() {
    return this.hoverHeight ?? this.appearances.get(this.agentId)?.hover ?? 0;
  }

  get canHover() {
    return !!this.region?.caps?.AgentPreferences;
  }

  /** Set it for our own view only (while the slider moves); sendHoverHeight() shows it to everyone. */
  setHoverHeight(z) {
    z = Math.round(Math.max(-MAX_HOVER, Math.min(MAX_HOVER, Number(z) || 0)) * 100) / 100;
    this.hoverHeight = z;
    this.emit("hover-height", z);
    return z;
  }

  /** Tell the simulator, one request at a time, so the last height chosen is the one that stays. */
  sendHoverHeight() {
    const send = async () => {
      const region = this.region;
      const cap = region?.caps?.AgentPreferences;
      if (!cap) throw new Error("this region doesn't support hover height");
      const z = this.hoverHeight;
      if (z === null || (region === this.hoverSent?.region && z === this.hoverSent.z)) return;
      await this.caps.llsd(cap, { hover_height: LLSD.real(z) });
      this.hoverSent = { region, z };
    };
    const p = (this.hoverQueue || Promise.resolve()).then(send);
    this.hoverQueue = p.catch(() => {});
    return p;
  }

  /** Every region has to be told again. */
  resendHoverHeight() {
    if (this.hoverHeight !== null && this.canHover) this.sendHoverHeight().catch((e) => this.log(`hover height: ${e.message}`));
  }

  // -------------------------------------------------------------------------
  // Message handling (UDP)
  // -------------------------------------------------------------------------
  handleMessage(region, pkt) {
    const b = pkt.blocks;
    switch (pkt.name) {
      case "RegionHandshake": {
        const ri = b.RegionInfo[0];
        region.name = bytesToString(ri.SimName);
        region.flags = ri.RegionFlags;
        region.access = ri.SimAccess;
        region.waterHeight = ri.WaterHeight;
        region.ownerId = ri.SimOwner;
        region.terrain = {
          detail: [ri.TerrainDetail0, ri.TerrainDetail1, ri.TerrainDetail2, ri.TerrainDetail3],
          startHeight: [ri.TerrainStartHeight00, ri.TerrainStartHeight01, ri.TerrainStartHeight10, ri.TerrainStartHeight11],
          heightRange: [ri.TerrainHeightRange00, ri.TerrainHeightRange01, ri.TerrainHeightRange10, ri.TerrainHeightRange11],
        };
        region.id = b.RegionInfo2?.[0]?.RegionID;
        region.circuit.send("RegionHandshakeReply", { AgentData: { AgentID: this.agentId, SessionID: this.sessionId }, RegionInfo: { Flags: 0x5 } }, true);
        region.handshakeDone = true;
        this.log(`handshake with ${region.name}`);
        this.emit("region-info", region);
        break;
      }
      case "AgentMovementComplete": {
        const d = b.Data[0];
        this.position = d.Position;
        const look = d.LookAt;
        // after a border crossing keep the heading we're steering with; only
        // logins and teleports set it from the simulator
        if (look && (look[0] || look[1]) && !this.crossing) this.bodyYaw = Math.atan2(look[1], look[0]);
        this.crossing = false;
        const handle = d.RegionHandle;
        if (BigInt(handle) !== region.handle) this.log("movement complete for unexpected region");
        this.teleporting = false;
        this.emit("arrived", region);
        this.sendAgentUpdate(true);
        this.requestAgentParcel(region);
        break;
      }
      // ---- sounds ----
      case "SoundTrigger": {
        const s = b.SoundData[0];
        const r = this.regions.get(String(bytesToHandle(s.Handle))) || region;
        this.emit("sound-trigger", { region: r, handle: bytesToHandle(s.Handle), soundId: s.SoundID, objectId: s.ObjectID, ownerId: s.OwnerID, position: s.Position, gain: s.Gain });
        break;
      }
      case "AttachedSound": {
        const d = b.DataBlock[0];
        this.emit("sound-attached", { region, objectId: d.ObjectID, ownerId: d.OwnerID, soundId: d.SoundID, gain: d.Gain, flags: d.Flags });
        break;
      }
      case "AttachedSoundGainChange": {
        const d = b.DataBlock[0];
        this.emit("sound-gain", { region, objectId: d.ObjectID, gain: d.Gain });
        break;
      }
      case "PreloadSound":
        for (const d of b.DataBlock) this.emit("sound-preload", d.SoundID);
        break;
      // ---- land media ----
      case "ParcelProperties":
        this.applyParcelProperties(region, b);
        break;
      case "ParcelOverlay": {
        // where the region's parcel borders run; sent by the simulator itself
        const d = b.ParcelData?.[0];
        if (d) {
          applyOverlay(region, Number(d.SequenceID), d.Data);
          this.emit("parcels", region);
        }
        break;
      }
      case "ParcelMediaUpdate": {
        const d = b.DataBlock[0];
        const x = b.DataBlockExtended?.[0];
        const p = this.parcel || (this.parcel = {});
        Object.assign(p, { mediaUrl: str(d.MediaURL), mediaId: d.MediaID, mediaAutoScale: d.MediaAutoScale });
        if (x) Object.assign(p, { mediaType: str(x.MediaType), mediaDesc: str(x.MediaDesc), mediaWidth: x.MediaWidth, mediaHeight: x.MediaHeight, mediaLoop: !!x.MediaLoop });
        this.emit("parcel-media", p);
        break;
      }
      case "ParcelMediaCommandMessage": {
        const c = b.CommandBlock[0];
        this.emit("parcel-media-command", { flags: c.Flags, command: c.Command, time: c.Time });
        break;
      }
      case "LayerData": {
        const type = b.LayerID[0].Type;
        if (type !== LAYER_LAND && type !== LAYER_LAND_LARGE) break;
        try {
          const layer = decodeLayer(b.LayerData[0].Data, type);
          region.heightmap.applyPatches(layer);
          this.emit("terrain", region, layer);
        } catch (e) {
          this.log(`terrain decode: ${e.message}`);
        }
        break;
      }
      case "ObjectUpdate":
        for (const ob of b.ObjectData) {
          try {
            this.applyObject(region, parseObjectUpdateBlock(ob));
          } catch (e) {
            console.warn("ObjectUpdate", e);
          }
        }
        break;
      case "ObjectUpdateCompressed":
        for (const ob of b.ObjectData) {
          try {
            const o = parseCompressedObject(ob.Data);
            o.flags = ob.UpdateFlags;
            this.applyObject(region, o);
          } catch (e) {
            console.warn("ObjectUpdateCompressed", e);
          }
        }
        break;
      case "GenericStreamingMessage": {
        // glTF material overrides (per face), sent for objects in view
        if (b.MethodData?.[0]?.Method !== GLTF_OVERRIDE_METHOD) break;
        try {
          const { localId, faces } = parseOverrideMessage(b.DataBlock[0].Data);
          if (Number.isFinite(localId)) this.applyGltfOverride(region, localId, faces);
        } catch (e) {
          this.log(`material override: ${e.message}`);
        }
        break;
      }
      case "ObjectUpdateCached": {
        // We keep no object cache: ask for everything in full.
        const ids = b.ObjectData.map((o) => ({ CacheMissType: 0, ID: o.ID }));
        for (let i = 0; i < ids.length; i += 200) {
          region.circuit.send("RequestMultipleObjects", { AgentData: { AgentID: this.agentId, SessionID: this.sessionId }, ObjectData: ids.slice(i, i + 200) }, true);
        }
        break;
      }
      case "ImprovedTerseObjectUpdate":
        for (const ob of b.ObjectData) {
          try {
            const t = parseTerseUpdate(ob.Data, ob.TextureEntry);
            const o = region.objects.get(t.localId);
            if (!o) {
              region.circuit.send("RequestMultipleObjects", { AgentData: { AgentID: this.agentId, SessionID: this.sessionId }, ObjectData: [{ CacheMissType: 0, ID: t.localId }] });
              continue;
            }
            Object.assign(o, { position: t.position, velocity: t.velocity, acceleration: t.acceleration, rotation: t.rotation, angularVelocity: t.angularVelocity, collisionPlane: t.collisionPlane ?? o.collisionPlane });
            if (t.textureEntry) o.textureEntry = t.textureEntry;
            o.updatedAt = performance.now();
            if (o.fullId === this.agentId) this.updateSelf(region, o);
            this.emit("object-moved", region, o, !!t.textureEntry);
          } catch (e) {
            console.warn("terse", e);
          }
        }
        break;
      case "KillObject":
        for (const k of b.ObjectData) {
          const gone = region.objects.get(k.ID);
          if (this.rlv && gone && gone.parentId && gone.parentId === this.selfLocalId && gone.pcode !== PCODE_AVATAR && region === this.region) {
            this.rlv.event(`detached legally ${RLV_POINTS.get(attachmentPointFromState(gone.state || 0)) || "unknown"}`);
          }
          const removed = region.remove(k.ID);
          for (const r of removed) this.emit("object-removed", region, r);
        }
        break;
      case "CoarseLocationUpdate": {
        const locs = b.Location;
        const ids = b.AgentData;
        region.coarse = locs.map((l, i) => ({ id: ids[i]?.AgentID, x: l.X, y: l.Y, z: l.Z * 4 }));
        this.emit("coarse", region);
        break;
      }
      case "ChatFromSimulator": {
        const c = b.ChatData[0];
        const msg = {
          from: bytesToString(c.FromName),
          sourceId: c.SourceID,
          ownerId: c.OwnerID,
          sourceType: c.SourceType,
          chatType: c.ChatType,
          audible: c.Audible,
          position: c.Position,
          text: bytesToString(c.Message),
          region,
        };
        if (msg.chatType === 4 || msg.chatType === 5) {
          this.emit("typing", msg.sourceId, msg.chatType === 4);
          break;
        }
        if (msg.chatType === 7) break; // debug channel / start-stop animation
        if (msg.sourceType === 1) this.names.set(msg.sourceId, msg.from);
        // RLV commands: llOwnerSay("@...") from our own objects, never shown
        if (this.rlv && msg.chatType === 8 && msg.sourceType === 2 && msg.text.startsWith("@") && (!msg.ownerId || msg.ownerId === NULL_UUID || msg.ownerId === this.agentId)) {
          this.rlv.handleOwnerSay(msg.sourceId, msg.from, msg.text);
          break;
        }
        if (this.rlv) this.rlv.filterIncomingChat(msg);
        this.emit("chat", msg);
        break;
      }
      case "ImprovedInstantMessage":
        this.handleIM(b);
        break;
      case "AgentDataUpdate": {
        const d = b.AgentData[0];
        this.activeGroup = { id: d.ActiveGroupID, name: bytesToString(d.GroupName), title: bytesToString(d.GroupTitle) };
        this.emit("active-group", this.activeGroup);
        break;
      }
      case "SimulatorViewerTimeMessage": {
        const t = b.TimeInfo[0];
        this.emit("sun", t.SunDirection, t.SunPhase);
        break;
      }
      case "AlertMessage":
        this.emit("alert", bytesToString(b.AlertData[0].Message));
        break;
      case "AgentAlertMessage":
        this.emit("alert", bytesToString(b.AlertData[0].Message), b.AlertData[0].Modal);
        break;
      case "TeleportStart":
        this.teleporting = true;
        this.emit("teleport", { state: "start" });
        break;
      case "TeleportProgress":
        this.emit("teleport", { state: "progress", message: bytesToString(b.Info[0].Message) });
        break;
      case "TeleportFailed":
        this.teleporting = false;
        this.emit("teleport", { state: "failed", message: bytesToString(b.Info[0].Reason) });
        break;
      case "TeleportLocal": {
        const i = b.Info[0];
        this.position = i.Position;
        if (i.LookAt) this.bodyYaw = Math.atan2(i.LookAt[1], i.LookAt[0]);
        this.teleporting = false;
        this.emit("teleport", { state: "done", local: true });
        this.sendAgentUpdate(true);
        break;
      }
      case "TeleportFinish":
        this.teleportFinish(bytesToHandle(b.Info[0].RegionHandle), b.Info[0].SimIP, b.Info[0].SimPort, bytesToString(b.Info[0].SeedCapability));
        break;
      case "EnableSimulator": {
        const s = b.SimulatorInfo[0];
        this.connectRegion(BigInt(s.Handle), s.IP, s.Port, null, false);
        break;
      }
      case "DisableSimulator":
        if (region !== this.region) this.dropRegion(region);
        break;
      case "MapBlockReply":
        this.emit("map-blocks", b.Data.map((d) => ({ x: d.X, y: d.Y, name: bytesToString(d.Name), access: d.Access, agents: d.Agents, mapImage: d.MapImageID, water: d.WaterHeight })));
        break;
      case "UUIDNameReply":
        for (const n of b.UUIDNameBlock) {
          const first = bytesToString(n.FirstName), last = bytesToString(n.LastName);
          this.names.set(n.ID, last && last !== "Resident" ? `${first} ${last}` : first);
        }
        this.emit("names", b.UUIDNameBlock.map((n) => n.ID));
        break;
      case "OnlineNotification":
      case "OfflineNotification":
        for (const a of b.AgentBlock) {
          const f = this.friends.get(a.AgentID) || { id: a.AgentID };
          f.online = pkt.name === "OnlineNotification";
          this.friends.set(a.AgentID, f);
        }
        this.emit("friends");
        break;
      case "ObjectPropertiesFamily": {
        const d = b.ObjectData[0];
        const p = { id: d.ObjectID, owner: d.OwnerID, group: d.GroupID, name: bytesToString(d.Name), description: bytesToString(d.Description), salePrice: d.SalePrice, saleType: d.SaleType };
        this.emit("object-family", p);
        // asked for by a search (session/near-search.js): not something to tell the user about
        if (!this.quietProps?.delete(p.id)) this.emit("object-properties", p);
        break;
      }
      case "ScriptDialog": {
        const d = b.Data[0];
        this.emit("script-dialog", {
          region,
          objectId: d.ObjectID,
          ownerId: b.OwnerData?.[0]?.OwnerID || null,
          objectName: bytesToString(d.ObjectName),
          owner: `${bytesToString(d.FirstName)} ${bytesToString(d.LastName)}`.trim(),
          message: bytesToString(d.Message),
          channel: d.ChatChannel,
          buttons: b.Buttons.map((x) => bytesToString(x.ButtonLabel)),
        });
        break;
      }
      case "LoadURL": {
        const d = b.Data[0];
        this.emit("load-url", { objectId: d.ObjectID, objectName: bytesToString(d.ObjectName), message: bytesToString(d.Message), url: bytesToString(d.URL) });
        break;
      }
      // llRequestPermissions / llRequestExperiencePermissions: the script waits for ScriptAnswerYes
      case "ScriptQuestion": {
        const d = b.Data[0];
        const xp = b.Experience?.[0]?.ExperienceID;
        this.emit("script-question", {
          region,
          taskId: d.TaskID,
          itemId: d.ItemID,
          objectName: bytesToString(d.ObjectName),
          owner: bytesToString(d.ObjectOwner),
          questions: d.Questions,
          experienceId: xp && xp !== NULL_UUID ? xp : null,
        });
        break;
      }
      // llMapDestination: a place a script points at
      case "ScriptTeleportRequest": {
        const d = b.Data[0];
        this.emit("script-teleport", { objectName: bytesToString(d.ObjectName), regionName: bytesToString(d.SimName), position: d.SimPosition, lookAt: d.LookAt });
        break;
      }
      case "MoneyBalanceReply": {
        const d = b.MoneyData[0];
        const t = b.TransactionInfo?.[0];
        this.emit("balance", d.MoneyBalance);
        // a payment made or received: what the grid says about it ("You paid Bob L$10.")
        this.emit("money", {
          success: !!d.TransactionSuccess, balance: d.MoneyBalance, description: bytesToString(d.Description || new Uint8Array(0)),
          type: t?.TransactionType || 0, sourceId: t?.SourceID || null, destId: t?.DestID || null, amount: t?.Amount || 0,
        });
        break;
      }
      case "PayPriceReply": {
        const d = b.ObjectData[0];
        this.emit("pay-price", d.ObjectID, { defaultPrice: d.DefaultPayPrice, buttons: (b.ButtonData || []).map((x) => x.PayButton) });
        break;
      }
      case "HealthMessage":
        this.emit("health", b.HealthData[0].Health);
        break;
      case "SimStats": {
        const stats = {};
        for (const s of b.Stat) stats[s.StatID] = s.StatValue;
        region.stats = stats;
        this.emit("simstats", region, stats);
        break;
      }
      case "ScriptControlChange":
        for (const d of b.Data) {
          const counts = d.PassToAgent ? this.controlsPassedOn : this.controlsTaken;
          for (let bit = 0; bit < 32; bit++) {
            if ((d.Controls >>> bit) & 1) counts[bit] = Math.max(0, counts[bit] + (d.TakeControls ? 1 : -1));
          }
        }
        this.emit("controls-taken");
        break;
      case "KickUser":
        this.disconnected(bytesToString(b.UserInfo[0].Reason) || "Kicked by simulator");
        break;
      case "LogoutReply":
        this.emit("logged-out");
        break;
      case "TransferInfo":
      case "TransferPacket":
      case "RequestXfer":
      case "SendXferPacket":
      case "ConfirmXferPacket":
      case "AbortXfer":
      case "AssetUploadComplete":
      case "ReplyTaskInventory":
        this.transfers?.handleMessage(pkt.name, b, region);
        break;
      case "EconomyData":
        this.economy = b.Info[0];
        this.emit("economy", this.economy);
        break;
      case "ObjectProperties":
        for (const d of b.ObjectData) this.emit("object-properties-full", parseObjectProperties(d), region);
        break;
      case "BulkUpdateInventory":
      case "UpdateCreateInventoryItem":
      case "RemoveInventoryItem":
        this.inventory?.handleMessage(pkt.name, b);
        break;
      case "DirPeopleReply":
      case "DirGroupsReply":
      case "DirEventsReply":
      case "DirPlacesReply":
      case "DirClassifiedReply":
      case "DirLandReply":
      case "AvatarPickerReply":
      case "ParcelInfoReply":
      case "EventInfoReply":
      case "ClassifiedInfoReply":
      case "AvatarPropertiesReply":
      case "AvatarInterestsReply":
      case "AvatarGroupsReply":
      case "AvatarPicksReply":
      case "AvatarClassifiedReply":
      case "AvatarNotesReply":
      case "PickInfoReply":
      case "GroupProfileReply":
        this.emit("directory", pkt.name, b);
        if (pkt.name === "GroupProfileReply") this.emit("group", pkt.name, b);
        break;
      case "GroupMembersReply":
      case "GroupRoleDataReply":
      case "GroupRoleMembersReply":
      case "GroupTitlesReply":
      case "GroupNoticesListReply":
      case "JoinGroupReply":
      case "LeaveGroupReply":
      case "EjectGroupMemberReply":
      case "CreateGroupReply":
        this.emit("group", pkt.name, b);
        break;
      case "AgentGroupDataUpdate": // the old UDP form; grids send it over the event queue now
        this.setGroups(parseGroupList(b));
        break;
      case "AgentDropGroup": {
        const id = b.AgentData[0].GroupID;
        this.setGroups(this.groups.filter((g) => g.id !== id));
        if (this.activeGroup?.id === id) this.activeGroup = null;
        this.emit("group-dropped", id);
        break;
      }
      case "AvatarAnimation": {
        const id = b.Sender[0].ID;
        const anims = b.AnimationList.map((a) => a.AnimID);
        if (id === this.agentId && this.ao) {
          // the animation overrider sees our own motion changes before they are drawn
          const sources = new Map(anims.map((a, i) => [a, b.AnimationSourceList?.[i]?.ObjectID]));
          this.ao.handleSelfAnimations(anims, sources);
        }
        if (id === this.agentId) {
          // sitting on the ground shows only as its animation (the desktop viewer does the same)
          this.groundSitting = anims.includes(ANIM.SIT_GROUND_CONSTRAINED);
          this.sitting = this.groundSitting || !!this.onSeat;
        }
        this.animations.set(id, anims);
        this.emit("avatar-animation", id, anims);
        break;
      }
      case "AvatarAppearance": {
        const id = b.Sender[0].ID;
        const te = parseTextureEntry(b.ObjectData[0].TextureEntry, 45);
        const bakes = {};
        for (const { slot, name } of BAKES) bakes[name] = te.faces[slot]?.textureId;
        // -1 = not in the message; the renderer can also read it from visual param 11000
        const version = b.AppearanceData?.length ? b.AppearanceData[0].AppearanceVersion : -1;
        const hover = b.AppearanceHover?.[0]?.HoverHeight?.[2] ?? 0;
        const app = { bakes, version, hover, params: b.VisualParam.map((v) => v.ParamValue) };
        this.appearances.set(id, app);
        this.emit("avatar-appearance", id, app);
        break;
      }
      default:
        break;
    }
  }

  /** A glTF override message replaces every override of the object (faces it doesn't list have none). */
  applyGltfOverride(region, localId, faces) {
    const o = region.objects.get(localId);
    if (!o) {
      // the object hasn't arrived yet: keep the overrides for it
      region.pendingGltf ??= new Map();
      region.pendingGltf.set(localId, faces);
      if (region.pendingGltf.size > 5000) region.pendingGltf.delete(region.pendingGltf.keys().next().value);
      return;
    }
    o.gltfOverrides = faces;
    o.gltfOverrideVersion = (o.gltfOverrideVersion || 0) + 1;
    this.emit("object-moved", region, o, true);
  }

  applyObject(region, o) {
    o.updatedAt = performance.now();
    const prevSound = region.objects.get(o.localId)?.sound;
    const { obj, isNew } = region.upsert(o);
    // the object's attached sound (llLoopSound, llPlaySound), when it changed
    if ("sound" in o && (isNew ? o.sound : !sameSound(prevSound, o.sound))) this.emit("object-sound", region, obj, isNew);
    const pending = region.pendingGltf?.get(obj.localId);
    if (pending) {
      region.pendingGltf.delete(obj.localId);
      obj.gltfOverrides = pending;
      obj.gltfOverrideVersion = (obj.gltfOverrideVersion || 0) + 1;
    }
    // our own attachments arriving (RLV: "/attached legally <point>")
    if (isNew && this.rlv && obj.parentId && obj.parentId === this.selfLocalId && obj.pcode !== PCODE_AVATAR) {
      this.rlv.event(`attached legally ${RLV_POINTS.get(attachmentPointFromState(obj.state || 0)) || "unknown"}`);
    }
    if (obj.pcode === PCODE_AVATAR) {
      const nv = obj.nameValues || {};
      if (nv.FirstName) {
        const name = nv.LastName && nv.LastName !== "Resident" ? `${nv.FirstName} ${nv.LastName}` : nv.FirstName;
        this.names.set(obj.fullId, name);
        obj.name = name;
        obj.title = nv.Title || "";
      }
      if (obj.fullId === this.agentId) {
        this.selfLocalId = obj.localId;
        this.updateSelf(region, obj);
      }
    }
    this.emit(isNew ? "object-added" : "object-updated", region, obj);
  }

  updateSelf(region, o) {
    if (region !== this.region) return;
    const seat = o.parentId ? region.objects.get(o.parentId)?.fullId || null : null;
    if (seat !== this.sitTarget) {
      if (this.sitTarget) this.rlv?.event(`unsat object legally ${this.sitTarget}`);
      if (seat) this.rlv?.event(`sat object legally ${seat}`);
      this.sitTarget = seat;
    }
    this.onSeat = !!o.parentId;
    if (!o.parentId) {
      this.position = o.position;
      this.sitting = !!this.groundSitting; // a ground sit has no seat object
    } else {
      // sitting: position is relative to the seat
      const seat = region.objects.get(o.parentId);
      this.sitting = true;
      if (seat) {
        const r = rotateVec(seat.rotation, o.position);
        this.position = [seat.position[0] + r[0], seat.position[1] + r[1], seat.position[2] + r[2]];
      }
    }
    this.velocity = o.velocity || [0, 0, 0];
    if (this.ao && this.position) this.ao.checkBelowWater(this.position[2] < (region.waterHeight ?? 20));
    this.emit("self-moved", this.position);
  }

  // -------------------------------------------------------------------------
  // Event queue (capabilities)
  // -------------------------------------------------------------------------
  handleEvent(region, message, body) {
    switch (message) {
      case "TeleportFinish": {
        const i = body.Info[0];
        this.teleportFinish(bytesToHandle(i.RegionHandle), bytesToIp(i.SimIP), Number(i.SimPort), i.SeedCapability);
        break;
      }
      case "TeleportFailed": {
        this.teleporting = false;
        const reason = body.Info?.[0]?.Reason || body.AlertInfo?.[0]?.Message || "Teleport failed";
        this.emit("teleport", { state: "failed", message: reason });
        break;
      }
      case "EnableSimulator": {
        for (const s of body.SimulatorInfo || []) {
          this.connectRegion(bytesToHandle(s.Handle), bytesToIp(s.IP), Number(s.Port), null, false);
        }
        break;
      }
      case "EstablishAgentCommunication": {
        const [ip, port] = String(body["sim-ip-and-port"] || "").split(":");
        for (const r of this.regions.values()) {
          if (r.ip === ip && String(r.port) === port && !r.seedCap) this.setupCaps(r, body["seed-capability"]);
        }
        break;
      }
      case "CrossedRegion": {
        const rd = body.RegionData[0];
        const info = body.Info[0];
        const handle = bytesToHandle(rd.RegionHandle);
        const ip = bytesToIp(rd.SimIP);
        const port = Number(rd.SimPort);
        this.position = info.Position;
        this.crossing = true;
        let r = this.regions.get(String(handle));
        if (!r || r.circuit?.closed) r = this.connectRegion(handle, ip, port, rd.SeedCapability, false);
        else if (!r.seedCap) this.setupCaps(r, rd.SeedCapability);
        this.completeMovement(r);
        const old = this.region;
        if (old) old.isMain = false;
        this.setAgentRegion(r);
        this.log(`crossed into ${r.name || "region"}`);
        void old;
        break;
      }
      case "ChatterBoxInvitation": {
        const im = body.instantmessage?.message_params;
        if (im) {
          this.emit("im", {
            sessionId: body.session_id || im.id,
            fromId: im.from_id,
            fromName: im.from_name,
            text: im.message,
            dialog: IM.SESSION_SEND,
            group: !!im.from_group || body.session_name,
            sessionName: body.session_name,
          });
        }
        break;
      }
      case "ParcelProperties":
        this.applyParcelProperties(region, body);
        break;
      case "AgentGroupDataUpdate":
        this.setGroups(parseGroupList(body));
        break;
      case "SetDisplayNameReply":
        this.emit("display-name-reply", body);
        break;
      case "DisplayNameUpdate":
        if (body?.agent_id === this.agentId || String(body?.agent_id) === this.agentId) this.emit("display-name", body.agent);
        break;
      case "DisableSimulator":
        if (region !== this.region) this.dropRegion(region);
        break;
      default:
        break;
    }
  }

  /** Ask for the parcel under the agent (its music and media); the simulator also sends it on every parcel change. */
  requestAgentParcel(region = this.region) {
    if (!region?.circuit || !this.position) return;
    const x = Math.floor(this.position[0] / 4) * 4, y = Math.floor(this.position[1] / 4) * 4;
    region.circuit.send("ParcelPropertiesRequest", {
      AgentData: { AgentID: this.agentId, SessionID: this.sessionId },
      ParcelData: { SequenceID: 0, West: x, South: y, East: x + 4, North: y + 4, SnapSelection: false },
    }, true);
  }

  /**
   * Learn every parcel of a region (world/parcels.js): one question for each
   * piece of land the borders enclose, a few at a time, then any square still
   * unknown. Resolves to true when the whole region is known. An answer is kept
   * for `maxAgeMs`; a scan under way is joined.
   */
  scanParcels(region = this.region, { maxAgeMs = 300_000 } = {}) {
    if (!region?.circuit || (region.size || 256) !== CELLS * CELL) return Promise.resolve(false);
    const last = region.parcelScan;
    if (last && (!last.done || (last.ok && Date.now() - last.at < maxAgeMs))) return last.promise;
    const scan = { at: Date.now(), done: false, ok: false };
    region.parcelScan = scan;
    parcelState(region);
    if (last) region.parcelCells.fill(-1); // asked again: the land may have been divided or joined
    const cells = region.parcelCells;
    const ask = (i) => {
      const x = (i % CELLS) * CELL, y = Math.floor(i / CELLS) * CELL;
      region.circuit.send("ParcelPropertiesRequest", {
        AgentData: { AgentID: this.agentId, SessionID: this.sessionId },
        ParcelData: { SequenceID: PARCEL_SCAN_SEQ, West: x, South: y, East: x + CELL, North: y + CELL, SnapSelection: false },
      }, true);
    };
    // ask about these squares, and wait until each is known (or the time is up)
    const round = (list, ms) =>
      new Promise((resolve) => {
        const left = () => list.some((i) => cells[i] < 0);
        if (!left()) return resolve(true);
        let off = () => {};
        const done = () => {
          clearTimeout(timer);
          off();
          resolve(!left());
        };
        const timer = setTimeout(done, ms);
        off = this.on("parcel-known", (r) => r === region && !left() && done());
        list.filter((i) => cells[i] < 0).forEach(ask);
      });
    scan.promise = (async () => {
      const here = () => !!region.circuit && this.regions.get(String(region.handle)) === region;
      const pieces = overlayPieces(region);
      for (let i = 0; i < pieces.length && here(); i += 8) await round(pieces.slice(i, i + 8), 4000);
      let missed = 0;
      for (let i = 0; i < cells.length && here() && missed < 3; i++) {
        if (cells[i] >= 0) continue;
        if (!(await round([i], 3000)) && !(await round([i], 3000))) missed++;
      }
      scan.done = true;
      scan.ok = cells.every((c) => c >= 0);
      scan.at = Date.now();
      this.emit("parcels", region);
      return scan.ok;
    })();
    return scan.promise;
  }

  /**
   * ParcelProperties (UDP or the event queue's LLSD). Every answer is kept for
   * the region's parcels; the agent's own parcel is the one with a sequence id
   * of 0 or more (ids below 0 answer selections, hovers and our own scan).
   */
  applyParcelProperties(region, b) {
    const d = b.ParcelData?.[0];
    if (!d) return;
    if (recordParcel(region, d)) {
      this.emit("parcel-known", region);
      if (!region.parcelScan || region.parcelScan.done) this.emit("parcels", region);
    }
    if (region !== this.region || Number(d.SequenceID) < 0) return;
    const m = b.MediaData?.[0] || {};
    this.parcel = {
      localId: Number(d.LocalID),
      name: str(d.Name),
      musicUrl: str(d.MusicURL),
      mediaUrl: str(d.MediaURL),
      mediaId: d.MediaID,
      mediaAutoScale: Number(d.MediaAutoScale) || 0,
      mediaType: str(m.MediaType ?? this.parcel?.mediaType),
      mediaDesc: str(m.MediaDesc),
      mediaWidth: Number(m.MediaWidth) || 0,
      mediaHeight: Number(m.MediaHeight) || 0,
      mediaLoop: !!m.MediaLoop,
      obscureMusic: !!m.ObscureMusic,
      obscureMedia: !!m.ObscureMedia,
    };
    this.emit("parcel", this.parcel);
  }

  handleIM(b) {
    const m = b.MessageBlock[0];
    const im = {
      fromId: b.AgentData[0].AgentID,
      fromName: bytesToString(m.FromAgentName),
      toId: m.ToAgentID,
      sessionId: m.ID,
      dialog: m.Dialog,
      text: bytesToString(m.Message),
      offline: !!m.Offline,
      fromGroup: m.FromGroup,
      timestamp: m.Timestamp,
      position: m.Position,
      bucket: m.BinaryBucket,
    };
    // The name in an IM is the sender's to write: an object's IM carries its
    // owner's UUID with the object's (freely chosen) name. Learn names only from
    // avatars' own messages, and never over one the grid gave (UUIDNameReply),
    // so nobody can make their UUID show up under someone else's name.
    if (im.fromName && NAME_DIALOGS.has(im.dialog) && !this.names.has(im.fromId)) this.names.set(im.fromId, im.fromName);
    switch (im.dialog) {
      case IM.TYPING_START:
      case IM.TYPING_STOP:
        this.emit("im-typing", im.fromId, im.dialog === IM.TYPING_START);
        return;
      case IM.LURE_USER:
      case IM.GODLIKE_LURE_USER:
      case IM.REQUEST_TELEPORT:
        this.emit("lure", im);
        return;
      case IM.FRIENDSHIP_OFFERED:
        this.emit("friendship-offer", im);
        return;
      case IM.GROUP_INVITE: {
        // the bucket: the sign-up fee (S32, big-endian), then the role offered
        const bk = im.bucket instanceof Uint8Array ? im.bucket : new Uint8Array(0);
        const fee = bk.length >= 4 ? new DataView(bk.buffer, bk.byteOffset, 4).getInt32(0, false) : 0;
        this.emit("group-invite", { ...im, groupId: im.fromId, fee });
        return;
      }
      case IM.GROUP_NOTICE:
      case IM.GROUP_NOTICE_REQUESTED: {
        const info = parseNoticeBucket(im.bucket);
        const { subject, message } = splitNotice(im.text);
        this.emit("group-notice", {
          requested: im.dialog === IM.GROUP_NOTICE_REQUESTED,
          noticeId: im.sessionId,
          groupId: info.groupId !== NULL_UUID ? info.groupId : im.fromId,
          from: im.fromName,
          subject,
          message,
          time: im.timestamp,
          hasAttachment: info.hasAttachment,
          itemName: info.itemName,
        });
        return;
      }
      case IM.INVENTORY_OFFERED:
      case IM.TASK_INVENTORY_OFFERED:
        this.emit("inventory-offer", im);
        return;
      default:
        if (this.rlv && im.dialog === IM.MESSAGE && im.fromId !== NULL_UUID && !im.offline && !this.rlv.canReceiveIM(im.fromId)) {
          // as the RestrainedLove viewer: the message isn't shown and the sender is told
          this.sendIM(im.fromId, "*** The Resident you messaged is prevented from reading your instant messages at the moment, please try again later.", { force: true });
          im.text = "(an IM was blocked by RLV)";
          im.rlvBlocked = true;
        }
        this.emit("im", im);
    }
  }

  // -------------------------------------------------------------------------
  // Actions
  // -------------------------------------------------------------------------
  /** Nearby chat as typed: RLV may redirect, change or stop it. */
  say(text, channel = 0, type = 1) {
    if (!this.rlv) return this.sendChat(text, channel, type);
    for (const m of this.rlv.filterOutgoingChat(text, channel, type)) this.sendChat(m.text, m.channel, m.type);
  }

  /** Chat exactly as given (RLV replies use this). */
  sendChat(text, channel = 0, type = 1) {
    if (!this.region) return;
    this.region.circuit.send("ChatFromViewer", {
      AgentData: { AgentID: this.agentId, SessionID: this.sessionId },
      ChatData: { Message: stringToBytes(text), Type: type, Channel: channel },
    }, true);
  }

  sendIM(toId, text, { dialog = IM.MESSAGE, sessionId, bucket, force = false, groupName = "" } = {}) {
    if (!this.region) return;
    if (this.rlv && !force) {
      const r = this.rlv;
      if ((dialog === IM.MESSAGE || dialog === IM.SESSION_SEND) && !r.canSendIM(toId, groupName)) {
        // the RestrainedLove viewer sends this instead
        text = "*** IM blocked by sender's viewer";
        this.emit("rlv-blocked", "You can't send IMs to them at the moment.");
      }
      if ((dialog === IM.TYPING_START || dialog === IM.TYPING_STOP) && !r.canSendIM(toId, groupName)) return;
      if (dialog === IM.REQUEST_TELEPORT && !r.canRequestTeleport(toId)) return this.emit("rlv-blocked", "You can't request teleports at the moment.");
    }
    this.region.circuit.send("ImprovedInstantMessage", {
      AgentData: { AgentID: this.agentId, SessionID: this.sessionId },
      MessageBlock: {
        FromGroup: false,
        ToAgentID: toId,
        ParentEstateID: 0,
        RegionID: NULL_UUID,
        Position: this.position,
        Offline: 0,
        Dialog: dialog,
        ID: sessionId || uuidXor(this.agentId, toId),
        Timestamp: 0,
        FromAgentName: stringToBytes(this.fullName),
        Message: stringToBytes(text),
        BinaryBucket: bucket || new Uint8Array(1),
      },
      EstateBlock: { EstateID: 0 },
    }, true);
  }

  // stop receiving a group or conference chat until it is opened again
  leaveSession(sessionId) {
    this.sendIM(sessionId, "", { dialog: IM.SESSION_LEAVE, sessionId, force: true });
  }

  typing(toId, on) {
    this.sendIM(toId, "typing", { dialog: on ? IM.TYPING_START : IM.TYPING_STOP });
  }

  acceptLure(im, { force = false } = {}) {
    if (this.rlv && !force && !this.rlv.canTeleport("lure", im.fromId)) return this.emit("rlv-blocked", "You can't accept teleport offers at the moment.");
    this.region.circuit.send("TeleportLureRequest", { Info: { AgentID: this.agentId, SessionID: this.sessionId, LureID: im.sessionId, TeleportFlags: 4 } }, true);
    this.emit("teleport", { state: "start" });
  }

  declineLure(im) {
    this.sendIM(im.fromId, "", { dialog: IM.LURE_DECLINED, sessionId: im.sessionId });
  }

  /**
   * Offer someone a teleport to here. Like the desktop viewer: StartLure to the
   * simulator, which makes the offer (an IM with its own lure id) and sends it
   * on; a lure IM sent by the viewer itself is not one the grid lets them accept.
   */
  offerTeleport(toId, message = "Join me!") {
    const ids = (Array.isArray(toId) ? toId : [toId]).filter(Boolean);
    if (!ids.length || !this.region?.circuit) return;
    // Variable 1: at most 255 bytes, with its terminating zero
    const text = stringToBytes(new TextDecoder().decode(stringToBytes(message || "", false).slice(0, 254)).replace(/\uFFFD$/, ""));
    this.region.circuit.send("StartLure", {
      AgentData: { AgentID: this.agentId, SessionID: this.sessionId },
      Info: { LureType: 0, Message: text },
      TargetData: ids.map((TargetID) => ({ TargetID })),
    }, true);
  }

  /** Answer a friendship offer (the IM's session id is the transaction). */
  answerFriendship(im, accept) {
    const AgentData = { AgentID: this.agentId, SessionID: this.sessionId };
    const TransactionBlock = { TransactionID: im.sessionId };
    if (!accept) return this.region?.circuit.send("DeclineFriendship", { AgentData, TransactionBlock }, true);
    // the calling card goes to the Calling Cards folder
    const cards = this.inventorySkeleton?.find((f) => Number(f.type_default) === 2)?.folder_id || NULL_UUID;
    this.region?.circuit.send("AcceptFriendship", { AgentData, TransactionBlock, FolderData: [{ FolderID: cards }] }, true);
    this.friends.set(im.fromId, { id: im.fromId, online: true, rightsGiven: 1, rightsHas: 1 });
    this.emit("friends");
  }

  /**
   * Pay L$ to a resident (or a group, `group`), or to an object (`type` PAY.OBJECT, in the
   * object's region, with its name as the description). The grid answers with a "money" event.
   */
  pay(destId, amount, { type = PAY.GIFT, description = "", group = false, region = null } = {}) {
    const n = Math.floor(Number(amount));
    if (!(n > 0)) throw new Error("Pay at least L$1");
    if (!destId || destId === NULL_UUID) throw new Error("Pay whom?");
    (region || this.region)?.circuit.send("MoneyTransferRequest", {
      AgentData: { AgentID: this.agentId, SessionID: this.sessionId },
      MoneyData: {
        SourceID: this.agentId, DestID: destId, Flags: group ? 1 : 0, Amount: n, AggregatePermNextOwner: 0, AggregatePermInventory: 0,
        TransactionType: type, Description: stringToBytes(String(description || "").slice(0, 254)),
      },
    }, true);
  }

  /** An object's pay prices ({ defaultPrice, buttons: [4 amounts; -1 hidden, -2 the default] }), or null. */
  requestPayPrice(region, objectId, timeout = 5000) {
    return new Promise((resolve) => {
      const t = setTimeout(() => {
        off();
        resolve(null);
      }, timeout);
      const off = this.on("pay-price", (id, p) => {
        if (id !== objectId) return;
        clearTimeout(t);
        off();
        resolve(p);
      });
      (region || this.region)?.circuit.send("RequestPayPrice", { ObjectData: { ObjectID: objectId } }, true);
    });
  }

  /** Ask for the L$ balance (answered with a "balance" event). */
  requestBalance() {
    this.region?.circuit.send("MoneyBalanceRequest", { AgentData: { AgentID: this.agentId, SessionID: this.sessionId }, MoneyData: { TransactionID: NULL_UUID } }, true);
  }

  requestNames(ids) {
    for (const id of ids) if (id && !this.names.has(id)) this.pendingNameReq.add(id);
    if (this.nameReqTimer || !this.pendingNameReq.size) return;
    this.nameReqTimer = setTimeout(() => {
      this.nameReqTimer = null;
      const list = [...this.pendingNameReq].slice(0, 100);
      list.forEach((i) => this.pendingNameReq.delete(i));
      this.region?.circuit.send("UUIDNameRequest", { UUIDNameBlock: list.map((ID) => ({ ID })) }, true);
      if (this.pendingNameReq.size) this.requestNames([]);
    }, 200);
  }

  /** Where to fetch a baked texture: the appearance service for server-side bakes, else the asset cap. */
  bakeUrl(avatarId, bakeName, textureId) {
    const app = this.appearances.get(avatarId);
    if (!this.appearanceService || !app) return null;
    // As the desktop viewer: the message field wins, then visual param 11000
    // ("AppearanceMessage_Version"); version 0 means legacy, viewer-uploaded bakes.
    let v = app.version >= 0 ? app.version : app.paramVersion ?? -1;
    if (v < 0) v = 1; // unknown on a grid with an appearance service: server-side bakes
    if (v < 1) return null;
    const base = this.appearanceService.endsWith("/") ? this.appearanceService : this.appearanceService + "/";
    return `${base}texture/${avatarId}/${bakeName}/${textureId}`;
  }

  /**
   * The grid's own name for an avatar: a fresh UUIDNameRequest, not the cache
   * (which a name in an IM may have filled). Resolves to null after a timeout.
   */
  fetchName(id, timeoutMs = 5000) {
    return new Promise((resolve) => {
      let off = () => {};
      const done = (n) => {
        clearTimeout(timer);
        off();
        resolve(n || null);
      };
      const timer = setTimeout(() => done(null), timeoutMs);
      off = this.on("names", (ids) => {
        if (Array.isArray(ids) && ids.includes(id)) done(this.names.get(id));
      });
      if (!this.region?.circuit) return done(null);
      this.region.circuit.send("UUIDNameRequest", { UUIDNameBlock: [{ ID: id }] }, true);
    });
  }

  nameOf(id) {
    if (!id) return "";
    const n = this.names.get(id);
    if (n) return n;
    this.requestNames([id]);
    return id.slice(0, 8) + "…";
  }

  /** Look up a region by name via the map server. Resolves to {x,y,name} in grid units. */
  findRegion(name) {
    return new Promise((resolve, reject) => {
      const want = name.trim().toLowerCase();
      const timer = setTimeout(() => {
        off();
        reject(new Error(`Region "${name}" not found`));
      }, 10000);
      const off = this.on("map-blocks", (blocks) => {
        const hit = blocks.find((b) => b.name.toLowerCase() === want) || null;
        if (hit) {
          clearTimeout(timer);
          off();
          resolve(hit);
        }
      });
      this.region.circuit.send("MapNameRequest", {
        AgentData: { AgentID: this.agentId, SessionID: this.sessionId, Flags: 0, EstateID: 0, Godlike: false },
        NameData: { Name: stringToBytes(name) },
      }, true);
    });
  }

  /** kind (for RLV): "location" (map, coordinates), "local" (minimap), "force" (a script). */
  async teleportTo(regionName, x = 128, y = 128, z = 30, { kind = "location" } = {}) {
    if (this.rlv && !this.rlv.canTeleport(kind)) throw new Error("Teleporting is restricted (RLV)");
    let handle;
    if (!regionName || regionName.toLowerCase() === this.region?.name?.toLowerCase()) handle = this.region.handle;
    else {
      const blk = await this.findRegion(regionName);
      handle = gridToHandle(blk.x * 256, blk.y * 256);
    }
    this.teleporting = true;
    this.emit("teleport", { state: "start", target: regionName });
    this.region.circuit.send("TeleportLocationRequest", {
      AgentData: { AgentID: this.agentId, SessionID: this.sessionId },
      Info: { RegionHandle: handle, Position: [x, y, z], LookAt: [1, 0, 0] },
    }, true);
  }

  /** Teleport to global coordinates in metres (@tpto). */
  teleportToGlobal(gx, gy, z, { kind = "location" } = {}) {
    if (this.rlv && !this.rlv.canTeleport(kind)) return this.emit("rlv-blocked", "Teleporting is restricted at the moment.");
    const ox = Math.floor(gx / 256) * 256, oy = Math.floor(gy / 256) * 256;
    this.teleporting = true;
    this.emit("teleport", { state: "start" });
    this.region.circuit.send("TeleportLocationRequest", {
      AgentData: { AgentID: this.agentId, SessionID: this.sessionId },
      Info: { RegionHandle: gridToHandle(ox, oy), Position: [gx - ox, gy - oy, z], LookAt: [1, 0, 0] },
    }, true);
  }

  /** Make where the avatar stands its home ("Set Home to Here"); the simulator answers with an alert. */
  setHome() {
    if (!this.region) return;
    const p = this.position || [128, 128, 30];
    this.region.circuit.send("SetStartLocationRequest", {
      AgentData: { AgentID: this.agentId, SessionID: this.sessionId },
      StartLocationData: { SimName: stringToBytes(this.region.name || ""), LocationID: 1, LocationPos: [p[0], p[1], p[2]], LocationLookAt: [1, 0, 0] },
    }, true);
  }

  teleportHome() {
    if (this.rlv && !this.rlv.canTeleport("home")) return this.emit("rlv-blocked", "Teleporting home is restricted at the moment.");
    this.teleporting = true;
    this.emit("teleport", { state: "start", target: "Home" });
    this.region.circuit.send("TeleportLandmarkRequest", { Info: { AgentID: this.agentId, SessionID: this.sessionId, LandmarkID: NULL_UUID } }, true);
  }

  teleportFinish(handle, ip, port, seedCap) {
    this.log(`teleport finish → ${ip}:${port}`);
    const keep = this.regions.get(String(handle));
    // Drop every circuit except the destination (if we already had it as a neighbour)
    for (const r of [...this.regions.values()]) if (r !== keep) this.dropRegion(r, true);
    let region = keep;
    if (!region || region.circuit?.closed) {
      region = this.connectRegion(handle, ip, port, seedCap, true);
    } else {
      if (seedCap && seedCap !== region.seedCap) this.setupCaps(region, seedCap);
      this.completeMovement(region);
    }
    this.setAgentRegion(region);
    this.emit("teleport", { state: "done" });
  }

  dropRegion(region, quiet = false) {
    region.eq?.stop();
    region.circuit?.close();
    this.regions.delete(String(region.handle));
    if (!quiet) this.log(`disconnected from ${region.name || "neighbour"}`);
    this.emit("region-removed", region);
  }

  sit(target, offset = [0, 0, 0], { force = false } = {}) {
    if (this.rlv && !force && !this.rlv.canSit(this.distanceToObject(target))) return this.emit("rlv-blocked", "You can't sit there at the moment.");
    if (!this.sitting) this.sitFrom = { region: this.region, position: this.position.slice() };
    this.region.circuit.send("AgentRequestSit", { AgentData: { AgentID: this.agentId, SessionID: this.sessionId }, TargetObject: { TargetID: target, Offset: offset } }, true);
    this.region.circuit.send("AgentSit", { AgentData: { AgentID: this.agentId, SessionID: this.sessionId } }, true);
  }

  sitOnGround({ force = false } = {}) {
    if (this.rlv && !force && !this.rlv.canSitGround()) return this.emit("rlv-blocked", "You can't sit down at the moment.");
    if (!this.sitting) this.sitFrom = { region: this.region, position: this.position.slice() };
    this.pulseControl(CONTROL.SIT_ON_GROUND);
  }

  stand({ force = false } = {}) {
    if (this.rlv && !force && this.sitting && !this.rlv.canStand()) return this.emit("rlv-blocked", "You can't stand up at the moment.");
    const wasSitting = this.sitting;
    this.pulseControl(CONTROL.STAND_UP);
    this.sitting = false;
    this.groundSitting = false;
    // @standtp: back to where we sat down from
    const from = this.sitFrom;
    if (wasSitting && from && this.rlv?.has("standtp") && from.region === this.region) {
      setTimeout(() => this.teleportTo(this.region.name, from.position[0], from.position[1], from.position[2], { kind: "force" }).catch(() => {}), 800);
    }
  }

  /** Metres from us to an object (its root), for RLV's sit and touch distances. */
  distanceToObject(id) {
    for (const r of this.regions.values()) {
      let o = r.getByUuid(id);
      if (!o) continue;
      for (let i = 0; i < 64 && o.parentId; i++) {
        const p = r.objects.get(o.parentId);
        if (!p) break;
        o = p;
      }
      const me = this.position, p = o.position || me;
      const dx = p[0] + r.originX - (this.region?.originX ?? r.originX) - me[0];
      const dy = p[1] + r.originY - (this.region?.originY ?? r.originY) - me[1];
      return Math.hypot(dx, dy, p[2] - me[2]);
    }
    return 0;
  }

  /** What RLV needs to know about touching an object: its root, whether it's worn and where. */
  touchInfo(region, obj) {
    let root = obj;
    for (let i = 0; i < 64 && root.parentId; i++) {
      const p = region.objects.get(root.parentId);
      if (!p || p.pcode === PCODE_AVATAR) break;
      root = p;
    }
    const av = root.parentId ? region.objects.get(root.parentId) : null;
    const attachment = !!(av && av.pcode === PCODE_AVATAR);
    const point = attachment ? attachmentPointFromState(root.state || 0) : 0;
    return {
      objectId: root.fullId,
      avatarId: attachment ? av.fullId : null,
      attachment,
      self: attachment && av.fullId === this.agentId,
      hud: point >= 31 && point <= 38,
      distance: attachment ? (av.fullId === this.agentId ? 0 : this.distanceToObject(av.fullId)) : this.distanceToObject(root.fullId),
    };
  }

  /** The account's group list changed: keep it, and tell the windows. */
  setGroups(list) {
    this.groups = list;
    this.emit("groups", list);
  }

  /**
   * Make a group the active one (NULL_UUID: none). The only way this viewer changes
   * the active group: from the Groups window, or an RLV @setgroup when RLV is on.
   */
  activateGroup(groupId) {
    this.region?.circuit.send("ActivateGroup", { AgentData: { AgentID: this.agentId, SessionID: this.sessionId, GroupID: groupId || NULL_UUID } }, true);
  }

  pulseControl(flag) {
    this.controls |= flag;
    this.sendAgentUpdate(true);
    setTimeout(() => {
      this.controls &= ~flag;
      this.sendAgentUpdate(true);
    }, 150);
  }

  /**
   * Touch an object (ObjectGrab, then ObjectDeGrab). `surface` is what the
   * pick found (uv, st, position, normal, binormal), so scripts see the real
   * llDetectedTouchUV / ST / Pos / Normal; HUD buttons often depend on them.
   */
  touch(region, obj, face = 0, surface = null) {
    const g = this.grab(region, obj, face, surface);
    setTimeout(() => g.release(), 100);
  }

  /**
   * Press on an object and hold it: touch_start now, touch while `move` is
   * called (with where the pointer is on the object), touch_end on `release`.
   */
  grab(region, obj, face = 0, surface = null) {
    if (this.rlv && !this.rlv.canTouch(this.touchInfo(region, obj))) {
      this.emit("rlv-blocked", "You can't touch that at the moment.");
      return { move() {}, release() {} };
    }
    const ad = { AgentID: this.agentId, SessionID: this.sessionId };
    let surf = surfaceInfo(obj, face, surface);
    let last = performance.now();
    let released = false;
    region.circuit.send("ObjectGrab", { AgentData: ad, ObjectData: { LocalID: obj.localId, GrabOffset: [0, 0, 0] }, SurfaceInfo: surf }, true);
    return {
      move: (f, s) => {
        if (released) return;
        surf = surfaceInfo(obj, f, s);
        const now = performance.now();
        region.circuit.send("ObjectGrabUpdate", {
          AgentData: ad,
          ObjectData: { ObjectID: obj.fullId, GrabOffsetInitial: [0, 0, 0], GrabPosition: surf[0].Position, TimeSinceLast: Math.round(now - last) },
          SurfaceInfo: surf,
        });
        last = now;
      },
      release: () => {
        if (released) return;
        released = true;
        region.circuit.send("ObjectDeGrab", { AgentData: ad, ObjectData: { LocalID: obj.localId }, SurfaceInfo: surf }, true);
      },
    };
  }

  /** Detach one of our attachments (by its root prim) back to inventory. */
  detachObject(region, obj, { force = false } = {}) {
    const o = region.objects.get(obj.localId) || obj;
    if (this.rlv && !force && o.fullId && !this.rlv.canDetachAttachment({ objectId: o.fullId, point: attachmentPointFromState(o.state || 0), itemId: o.nameValues?.AttachItemID })) {
      return this.emit("rlv-blocked", "That attachment is locked (RLV).");
    }
    region.circuit.send("ObjectDetach", { AgentData: { AgentID: this.agentId, SessionID: this.sessionId }, ObjectData: [{ ObjectLocalID: obj.localId }] }, true);
  }

  /** Ask for an object's name, description and owner; `quiet` when no notice should come of the answer. */
  requestObjectProperties(region, obj, { quiet = false } = {}) {
    if (quiet) (this.quietProps ??= new Set()).add(obj.fullId);
    region.circuit.send("RequestObjectPropertiesFamily", { AgentData: { AgentID: this.agentId, SessionID: this.sessionId }, ObjectData: { RequestFlags: 0, ObjectID: obj.fullId } }, true);
  }

  /** The region a script's question came from, while we are still connected to it. */
  askedFrom(region) {
    return region?.circuit && !region.circuit.closed && this.regions.get(String(region.handle)) === region ? region : this.region;
  }

  replyDialog(d, index, label) {
    this.askedFrom(d.region).circuit.send("ScriptDialogReply", {
      AgentData: { AgentID: this.agentId, SessionID: this.sessionId },
      Data: { ObjectID: d.objectId, ChatChannel: d.channel, ButtonIndex: index, ButtonLabel: stringToBytes(label) },
    }, true);
  }

  /** Answer a ScriptQuestion: the permissions granted (the bits asked for, or 0 to refuse). */
  answerScriptQuestion(q, questions) {
    this.askedFrom(q.region).circuit.send("ScriptAnswerYes", {
      AgentData: { AgentID: this.agentId, SessionID: this.sessionId },
      Data: { TaskID: q.taskId, ItemID: q.itemId, Questions: questions | 0 },
    }, true);
  }

  /** True when a script has taken this control (a CONTROL flag) and keeps it from the avatar. */
  controlGrabbed(flag) {
    return this.controlsTaken[31 - Math.clz32(flag >>> 0)] > 0;
  }

  /** Ctrl+R: run instead of walk. */
  setAlwaysRun(on) {
    if (on && this.rlv && !this.rlv.canAlwaysRun()) return this.emit("rlv-blocked", "You can't run at the moment.");
    this.alwaysRun = on;
    this.sendWalkRun();
  }

  /** Tap-tap-hold: run while the movement key stays down. */
  setRunning(on) {
    if (on && this.rlv && !this.rlv.canRun()) return;
    if (this.running === on) return;
    this.running = on;
    this.sendWalkRun();
  }

  sendWalkRun() {
    this.region?.circuit.send("SetAlwaysRun", { AgentData: { AgentID: this.agentId, SessionID: this.sessionId, AlwaysRun: this.alwaysRun || this.running } }, true);
  }

  setFlying(on, { force = false } = {}) {
    if (on && !force && this.rlv && !this.rlv.canFly()) return this.emit("rlv-blocked", "You can't fly at the moment.");
    this.flying = on;
    this.sendAgentUpdate(true);
  }

  // -------------------------------------------------------------------------
  // Agent updates (movement + camera), ~10 Hz
  // -------------------------------------------------------------------------
  startUpdates() {
    clearInterval(this.updateTimer);
    this.updateTimer = setInterval(() => this.sendAgentUpdate(false), 100);
    clearInterval(this.healthTimer);
    this.stalled = false;
    this.healthTimer = setInterval(() => this.checkConnection(), 1000);
  }

  sendAgentUpdate(force) {
    const r = this.region;
    if (!r || !r.circuit || this.status !== "online") return;
    const cy = Math.cos(this.bodyYaw / 2), sy = Math.sin(this.bodyYaw / 2);
    const bodyRot = [0, 0, sy, cy];
    let flags = this.controls | (this.flying ? CONTROL.FLY : 0) | (this.mouselook ? CONTROL.MOUSELOOK : 0);
    if (this.rlv && !this.flying && flags & CONTROL.UP_POS && !this.rlv.canJump()) flags &= ~CONTROL.UP_POS; // @jump
    const key = `${flags}|${this.bodyYaw.toFixed(3)}|${this.camera.center.map((v) => v.toFixed(1)).join(",")}`;
    const now = performance.now();
    if (!force && key === this.lastUpdateKey && now - (this.lastUpdateAt || 0) < 1000) return;
    this.lastUpdateKey = key;
    this.lastUpdateAt = now;
    r.circuit.send("AgentUpdate", {
      AgentData: {
        AgentID: this.agentId,
        SessionID: this.sessionId,
        BodyRotation: bodyRot,
        HeadRotation: [0, 0, 0, 1],
        State: 0,
        CameraCenter: this.camera.center,
        CameraAtAxis: this.camera.at,
        CameraLeftAxis: this.camera.left,
        CameraUpAxis: this.camera.up,
        Far: this.drawDistance,
        ControlFlags: flags >>> 0,
        Flags: 0,
      },
    });
  }

  async logout() {
    if (this.status !== "online") return;
    this.status = "logging-out";
    clearInterval(this.updateTimer);
    try {
      this.region?.circuit.send("LogoutRequest", { AgentData: { AgentID: this.agentId, SessionID: this.sessionId } }, true);
      await new Promise((res) => {
        const off = this.on("logged-out", () => {
          off();
          res();
        });
        setTimeout(res, 3000);
      });
    } finally {
      this.shutdown();
      if (!IS_TAURI) fetch("/api/logout", { method: "POST", headers: { "X-Relay-Token": this.login?.relayToken || "" } }).catch(() => {});
      this.emit("disconnected", "Logged out");
    }
  }

  /**
   * Is the simulator still there? Online only counts while it answers: it is
   * pinged every few seconds, any packet from it counts as an answer. Silent
   * for STALL_MS: "connection" { stalled: true, silentFor } (the account shows
   * it); silent for LOST_MS: disconnected, so the account is retried. Catches
   * what no socket reports: a network that went away, a relay or a computer
   * that slept, a simulator that dropped the agent without saying so.
   */
  checkConnection() {
    if (this.status !== "online") return;
    const c = this.region?.circuit;
    if (!c || c.closed) return;
    const now = Date.now();
    if (now - c.lastPing >= PING_EVERY_MS) c.ping();
    const silentFor = now - c.lastHeard;
    if (silentFor >= LOST_MS) {
      this.disconnected(`Connection lost: no answer from ${this.region.name || "the simulator"} for ${Math.round(silentFor / 1000)} s`);
      return;
    }
    const stalled = silentFor >= STALL_MS;
    if (stalled || stalled !== this.stalled) {
      this.stalled = stalled;
      this.emit("connection", { stalled, silentFor, rtt: c.rtt });
    }
  }

  disconnected(reason) {
    if (this.status === "offline") return;
    this.shutdown();
    this.emit("disconnected", reason);
  }

  shutdown() {
    this.rlv?.dispose();
    this.status = "offline";
    clearInterval(this.updateTimer);
    clearInterval(this.healthTimer);
    this.stalled = false;
    this.caps?.socket?.close();
    for (const r of this.regions.values()) {
      r.eq?.stop();
      r.circuit?.close();
    }
    this.regions.clear();
    this.transport?.close();
  }
}

export function rotateVec(q, v) {
  const [x, y, z, w] = q || [0, 0, 0, 1];
  const [vx, vy, vz] = v;
  const ix = w * vx + y * vz - z * vy;
  const iy = w * vy + z * vx - x * vz;
  const iz = w * vz + x * vy - y * vx;
  const iw = -x * vx - y * vy - z * vz;
  return [ix * w + iw * -x + iy * -z - iz * -y, iy * w + iw * -y + iz * -x - ix * -z, iz * w + iw * -z + ix * -y - iy * -x];
}

function getDeviceId() {
  try {
    let id = localStorage.getItem("jitteron.device");
    if (!id) {
      id = [...crypto.getRandomValues(new Uint8Array(16))].map((b) => b.toString(16).padStart(2, "0")).join("");
      localStorage.setItem("jitteron.device", id);
    }
    return id;
  } catch {
    return [...crypto.getRandomValues(new Uint8Array(16))].map((b) => b.toString(16).padStart(2, "0")).join("");
  }
}

export { handleToGrid, uuidFromBytes };

/** AgentGroupDataUpdate (event queue LLSD or UDP) as the account's groups. */
function parseGroupList(b) {
  const s = (v) => (typeof v === "string" ? v : bytesToString(v));
  const extra = b.NewGroupData || [];
  return (b.GroupData || []).filter((g) => g.GroupID && g.GroupID !== NULL_UUID).map((g, i) => ({
    id: g.GroupID,
    name: s(g.GroupName),
    insignia: g.GroupInsigniaID,
    powers: toPowers(g.GroupPowers),
    acceptNotices: !!g.AcceptNotices,
    contribution: Number(g.Contribution) || 0,
    listInProfile: extra[i] ? !!extra[i].ListInProfile : true,
  }));
}
