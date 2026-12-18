// Second Life login (XML-RPC login_to_simulator), shared by the relay server
// (Node) and the desktop app (Tauri), which talk to the login server directly.
// Platform specifics (HTTP, MD5, the address check) are passed in.

export const GRIDS = {
  agni: { name: "Second Life", loginUri: "https://login.agni.lindenlab.com/cgi-bin/login.cgi" },
  aditi: { name: "Second Life Beta (Aditi)", loginUri: "https://login.aditi.lindenlab.com/cgi-bin/login.cgi" },
};

function xmlEscape(s) {
  return String(s).replace(/[<>&"']/g, (c) => ({ "<": "&lt;", ">": "&gt;", "&": "&amp;", '"': "&quot;", "'": "&apos;" })[c]);
}

function encodeValue(v) {
  if (Array.isArray(v)) return `<value><array><data>${v.map(encodeValue).join("")}</data></array></value>`;
  if (v === null || v === undefined) return "<value><string></string></value>";
  switch (typeof v) {
    case "boolean":
      return `<value><boolean>${v ? 1 : 0}</boolean></value>`;
    case "number":
      return Number.isInteger(v) ? `<value><int>${v}</int></value>` : `<value><double>${v}</double></value>`;
    case "object":
      return `<value><struct>${Object.entries(v)
        .map(([k, val]) => `<member><name>${xmlEscape(k)}</name>${encodeValue(val)}</member>`)
        .join("")}</struct></value>`;
    default:
      return `<value><string>${xmlEscape(v)}</string></value>`;
  }
}

export function buildMethodCall(method, param) {
  return `<?xml version="1.0"?><methodCall><methodName>${method}</methodName><params><param>${encodeValue(param)}</param></params></methodCall>`;
}

function xmlUnescape(s) {
  return s.replace(/&(lt|gt|amp|quot|apos|#\d+|#x[0-9a-fA-F]+);/g, (_, e) => {
    switch (e) {
      case "lt": return "<";
      case "gt": return ">";
      case "amp": return "&";
      case "quot": return '"';
      case "apos": return "'";
      default:
        return String.fromCodePoint(e[1] === "x" ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10));
    }
  });
}

/** Tiny tokenizer-based XML-RPC response parser (no external deps). */
export function parseMethodResponse(xml) {
  const tokens = [];
  const re = /<(\/?)([a-zA-Z0-9_.:-]+)(\s[^>]*)?(\/?)>|<\?[^>]*\?>|<!--[\s\S]*?-->|([^<]+)/g;
  let m;
  while ((m = re.exec(xml))) {
    if (m[2]) tokens.push({ close: m[1] === "/", name: m[2], selfClose: m[4] === "/" });
    else if (m[5] !== undefined) tokens.push({ text: m[5] });
  }
  let i = 0;
  const skipWs = () => {
    while (i < tokens.length && tokens[i].text !== undefined && !tokens[i].text.trim()) i++;
  };
  const expectOpen = (name) => {
    skipWs();
    const t = tokens[i];
    if (!t || t.close || t.name !== name) throw new Error(`XML-RPC: expected <${name}>`);
    i++;
    return t;
  };
  const expectClose = (name) => {
    skipWs();
    const t = tokens[i];
    if (!t || !t.close || t.name !== name) throw new Error(`XML-RPC: expected </${name}>`);
    i++;
  };
  const readText = (name) => {
    let s = "";
    while (i < tokens.length && tokens[i].text !== undefined) s += tokens[i++].text;
    expectClose(name);
    return xmlUnescape(s);
  };
  function parseValue() {
    const open = expectOpen("value");
    if (open.selfClose) return "";
    // A bare <value>text</value> is a string
    if (tokens[i] && tokens[i].text !== undefined) {
      let s = "";
      const start = i;
      while (i < tokens.length && tokens[i].text !== undefined) s += tokens[i++].text;
      if (tokens[i] && tokens[i].close && tokens[i].name === "value") {
        i++;
        return xmlUnescape(s);
      }
      i = start;
    }
    skipWs();
    const t = tokens[i];
    if (t.close && t.name === "value") {
      i++;
      return "";
    }
    i++;
    let out;
    if (t.selfClose) {
      out = t.name === "array" ? [] : t.name === "struct" ? {} : "";
    } else {
      switch (t.name) {
        case "string":
          out = readText("string");
          break;
        case "int":
        case "i4":
          out = parseInt(readText(t.name), 10);
          break;
        case "double":
          out = parseFloat(readText("double"));
          break;
        case "boolean":
          out = readText("boolean").trim() === "1";
          break;
        case "base64":
          out = readText("base64").trim();
          break;
        case "dateTime.iso8601":
          out = readText(t.name);
          break;
        case "array": {
          const dataTok = expectOpen("data");
          out = [];
          if (dataTok.selfClose) {
            expectClose("array");
            break;
          }
          for (;;) {
            skipWs();
            if (tokens[i].close && tokens[i].name === "data") break;
            out.push(parseValue());
          }
          expectClose("data");
          expectClose("array");
          break;
        }
        case "struct": {
          out = {};
          for (;;) {
            skipWs();
            if (tokens[i].close && tokens[i].name === "struct") break;
            expectOpen("member");
            expectOpen("name");
            const key = readText("name");
            out[key] = parseValue();
            expectClose("member");
          }
          expectClose("struct");
          break;
        }
        default:
          throw new Error(`XML-RPC: unsupported type ${t.name}`);
      }
    }
    expectClose("value");
    return out;
  }
  // Walk to the first <value> inside <param> or <fault>
  while (i < tokens.length && !(tokens[i].name === "value" && !tokens[i].close)) i++;
  if (i >= tokens.length) throw new Error("XML-RPC: no value in response");
  const isFault = xml.includes("<fault>");
  const value = parseValue();
  if (isFault) {
    const err = new Error(value?.faultString || "XML-RPC fault");
    err.fault = value;
    throw err;
  }
  return value;
}

// ---------------------------------------------------------------------------
// login_to_simulator
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// login_to_simulator
// ---------------------------------------------------------------------------

function splitName(username) {
  const name = String(username || "").trim().replace(/\./g, " ");
  const parts = name.split(/\s+/).filter(Boolean);
  if (!parts.length) throw new Error("Username required");
  return { first: parts[0], last: parts[1] || "Resident" };
}

function normalizeStart(start) {
  const s = String(start || "last").trim();
  if (!s || s === "last" || s === "home") return s || "last";
  if (s.startsWith("uri:")) return s;
  // "Region Name/128/128/30" or "Region Name"
  const parts = s.split("/");
  const region = parts[0].trim();
  const x = Number(parts[1] ?? 128) || 128;
  const y = Number(parts[2] ?? 128) || 128;
  const z = Number(parts[3] ?? 30) || 30;
  return `uri:${region}&${x}&${y}&${z}`;
}

/**
 * Log in. deps: { fetch, md5, randomId, assertUrl?, channel, version, platformCode? }
 * Returns the login response plus _first, _last, _loginUri and _deviceId.
 */
export async function loginToSimulator(opts, deps) {
  const { username, password, start, mfaToken, mfaHash, deviceId, platform } = opts;
  const { md5, channel, version } = deps;
  let loginUri = opts.loginUri;
  if (!loginUri) loginUri = (GRIDS[opts.grid] || GRIDS.agni).loginUri;
  if (deps.assertUrl) await deps.assertUrl(loginUri);
  const { first, last } = splitName(username);
  const passwd = password.startsWith("$1$") ? password : "$1$" + md5(password.slice(0, 16));
  const id0 = deviceId && /^[0-9a-f]{32}$/i.test(deviceId) ? deviceId : md5(deps.randomId());
  const params = {
    first,
    last,
    passwd,
    start: normalizeStart(start),
    channel,
    version,
    platform: "lnx",
    platform_string: platform || "Web browser",
    platform_version: "1.0",
    mac: id0,
    id0,
    viewer_digest: "00000000-0000-0000-0000-000000000000",
    address_size: 64,
    extended_errors: true,
    agree_to_tos: !!opts.agreeToTos,
    read_critical: !!opts.readCritical,
    last_exec_event: 0,
    last_exec_duration: 0,
    host_id: "",
    mfa_hash: mfaHash || "",
    token: mfaToken || "",
    options: [
      "inventory-root",
      "inventory-skeleton",
      "inventory-lib-root",
      "inventory-lib-owner",
      "inventory-skel-lib",
      "buddy-list",
      "login-flags",
      "global-textures",
      "adult_compliant",
      "max-agent-groups",
      "map-server-url",
      "voice-config",
      "tutorial_setting",
      "display_names",
      "event_notifications",
      // the account's own prices and limits (upload fees differ by account)
      "account_level_benefits",
    ],
  };
  if (deps.platformCode) params.platform = deps.platformCode;
  const body = buildMethodCall("login_to_simulator", params);
  const res = await deps.fetch(loginUri, {
    method: "POST",
    headers: { "Content-Type": "text/xml" },
    body,
    signal: AbortSignal.timeout(60_000),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`Login server returned HTTP ${res.status}`);
  const result = parseMethodResponse(text);
  // Do not hand the hashed password back; everything else the client needs.
  return { ...result, _first: first, _last: last, _loginUri: loginUri, _deviceId: id0 };
}
