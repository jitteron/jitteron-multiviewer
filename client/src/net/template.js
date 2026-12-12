// Parser for message_template.msg (the LLUDP protocol definition).
//
// Grammar (simplified):
//   { Name Frequency Number Trust Encoding [Deprecated|UDPDeprecated|UDPBlackListed]
//     { BlockName Single|Multiple N|Variable
//       { FieldName Type [size] }
//       ...
//     }
//   }

export const FIELD_SIZES = {
  U8: 1, S8: 1, BOOL: 1,
  U16: 2, S16: 2, IPPORT: 2,
  U32: 4, S32: 4, F32: 4, IPADDR: 4,
  U64: 8, S64: 8, F64: 8,
  LLVector3: 12, LLVector3d: 24, LLVector4: 16, LLQuaternion: 12,
  LLUUID: 16,
};

function tokenize(text) {
  const out = [];
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.replace(/\/\/.*$/, "");
    const re = /[{}]|[^\s{}]+/g;
    let m;
    while ((m = re.exec(line))) out.push(m[0]);
  }
  return out;
}

export function parseTemplate(text) {
  const tokens = tokenize(text);
  let i = 0;
  const peek = () => tokens[i];
  const next = () => tokens[i++];
  const expect = (t) => {
    const got = next();
    if (got !== t) throw new Error(`template: expected ${t} got ${got} at token ${i}`);
  };

  const byName = new Map();
  const byId = new Map();

  if (peek() === "version") {
    next();
    next();
  }

  while (i < tokens.length) {
    if (peek() !== "{") {
      next();
      continue;
    }
    expect("{");
    const name = next();
    const frequency = next(); // High | Medium | Low | Fixed
    const numTok = next();
    const number = numTok.startsWith("0x") ? parseInt(numTok, 16) >>> 0 : parseInt(numTok, 10);
    const trust = next();
    const encoding = next();
    const flags = [];
    while (peek() !== "{" && peek() !== "}") flags.push(next());
    const blocks = [];
    while (peek() === "{") {
      expect("{");
      const bname = next();
      const qty = next();
      let count = 1;
      if (qty === "Multiple") count = parseInt(next(), 10);
      const fields = [];
      while (peek() === "{") {
        expect("{");
        const fname = next();
        const type = next();
        let size = FIELD_SIZES[type];
        if (type === "Variable") size = parseInt(next(), 10); // length-prefix bytes (1 or 2)
        else if (type === "Fixed") size = parseInt(next(), 10);
        expect("}");
        fields.push({ name: fname, type, size });
      }
      expect("}");
      blocks.push({ name: bname, quantity: qty, count, fields });
    }
    expect("}");

    // Wire id: High = 1 byte, Medium = 0xFF + 1 byte, Low = 0xFFFF + 2 bytes, Fixed = 4 bytes
    let id;
    if (frequency === "High") id = number;
    else if (frequency === "Medium") id = 0xff00 + number;
    else if (frequency === "Low") id = 0xffff0000 + number;
    else id = number; // Fixed: 0xFFFFFFxx
    const msg = {
      name,
      frequency,
      number,
      id: id >>> 0,
      trusted: trust === "Trusted",
      zerocoded: encoding === "Zerocoded",
      deprecated: flags.includes("Deprecated"),
      blocks,
    };
    byName.set(name, msg);
    byId.set(msg.id, msg);
  }
  return { byName, byId };
}
