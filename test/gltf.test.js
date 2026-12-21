import { test } from "node:test";
import assert from "node:assert/strict";
import { fromNotation, toBinary } from "../client/src/net/llsd.js";
import { parseGltfJson, parseMaterialAsset, applyOverride, parseOverrideMessage, gltfTransformUV, defaultGltfMaterial, GltfMaterialStore, BLANK_MATERIAL, GLTF_ALPHA, SLOT } from "../client/src/render/gltf-materials.js";
import { bomAlpha, ALPHA_MODE } from "../client/src/render/materials.js";

const A = "0249d2da-271b-995f-63ef-dee5bf73e943";
const B = "53e3a788-8575-5a56-3565-de6ba76721fd";

test("llsd notation: the shapes Second Life sends in material overrides", () => {
  const v = fromNotation(`{'id':i78116434,'te':[i0,i3],'od':[{'bc':[r1,r0.5,r1,r0.25],'am':i1,'ds':1,'tex':[u${A.toUpperCase()},!],'ti':[{'o':[r0,r0.125],'s':[r8,r-1e-2]}]},{}]}`);
  assert.equal(v.id, 78116434);
  assert.deepEqual(v.te, [0, 3]);
  assert.deepEqual(v.od[0].bc, [1, 0.5, 1, 0.25]);
  assert.equal(v.od[0].am, 1);
  assert.equal(v.od[0].ds, true);
  assert.deepEqual(v.od[0].tex, [A, null]);
  assert.deepEqual(v.od[0].ti[0], { o: [0, 0.125], s: [8, -0.01] });
  assert.deepEqual(v.od[1], {});
});

test("llsd notation: strings, raw strings, binary, booleans, dates", () => {
  const v = fromNotation(`["a\\'b", "c\\nd", s(3)"x}y", b64"AQID", b16"0a0B", true, false, t, f, d"2024-01-02T00:00:00Z", l"http://x", r-inf, i-7]`);
  assert.equal(v[0], "a'b");
  assert.equal(v[1], "c\nd");
  assert.equal(v[2], "x}y");
  assert.deepEqual([...v[3]], [1, 2, 3]);
  assert.deepEqual([...v[4]], [10, 11]);
  assert.deepEqual(v.slice(5, 9), [true, false, true, false]);
  assert.equal(v[9].toISOString(), "2024-01-02T00:00:00.000Z");
  assert.equal(v[10], "http://x");
  assert.equal(v[11], -Infinity);
  assert.equal(v[12], -7);
  assert.throws(() => fromNotation("{'a' i1}"), /notation/);
});

const GLTF = {
  asset: { version: "2.0" },
  images: [{ uri: A }, { uri: B }],
  textures: [{ source: 0 }, { source: 1 }],
  materials: [{
    alphaMode: "MASK",
    alphaCutoff: 0.3,
    doubleSided: true,
    emissiveFactor: [0.1, 0.2, 0.3],
    pbrMetallicRoughness: {
      baseColorFactor: [0.5, 0.6, 0.7, 0.8],
      baseColorTexture: { index: 0, extensions: { KHR_texture_transform: { offset: [0.1, 0.2], scale: [2, 3], rotation: 0.5 } } },
      metallicFactor: 0,
      metallicRoughnessTexture: { index: 1 },
    },
  }],
};

test("glTF material JSON: textures, factors, alpha, transforms and defaults", () => {
  const m = parseGltfJson(JSON.stringify(GLTF));
  assert.deepEqual(m.tex, [A, null, B, null]);
  assert.deepEqual(m.baseColor, [0.5, 0.6, 0.7, 0.8]);
  assert.equal(m.metallic, 0);
  assert.equal(m.roughness, 1); // glTF default
  assert.equal(m.alphaMode, GLTF_ALPHA.MASK);
  assert.equal(m.alphaCutoff, 0.3);
  assert.equal(m.doubleSided, true);
  assert.deepEqual(m.transforms[SLOT.BASE], { offset: [0.1, 0.2], scale: [2, 3], rotation: 0.5 });
  assert.deepEqual(m.transforms[SLOT.MR], { offset: [0, 0], scale: [1, 1], rotation: 0 });
  const empty = parseGltfJson({ materials: [{}] });
  assert.equal(empty.alphaMode, GLTF_ALPHA.OPAQUE);
  assert.equal(empty.metallic, 1);
  assert.equal(empty.alphaCutoff, 0.5);
});

test("material assets are binary LLSD wrapping the glTF JSON", () => {
  const body = toBinary({ data: JSON.stringify(GLTF), type: "GLTF 2.0", version: "1.1" });
  const bytes = new Uint8Array([...new TextEncoder().encode("<? LLSD/Binary ?>\n"), ...body]);
  assert.equal(parseMaterialAsset(bytes).tex[SLOT.BASE], A);
  assert.throws(() => parseMaterialAsset(toBinary({ type: "GLTF 2.0" })), /no glTF data/);
});

test("overrides replace only what they name; the null-override id clears a texture", () => {
  const base = parseGltfJson(GLTF);
  const m = applyOverride(base, { bc: [1, 0, 0, 0.5], am: 1, ac: 0.9, ds: false, mf: 0.4, rf: 0.2, ec: [1, 1, 1], tex: [null, null, "ffffffff-ffff-ffff-ffff-ffffffffffff"], ti: [{ s: [8, 0.125] }] });
  assert.deepEqual(m.baseColor, [1, 0, 0, 0.5]);
  assert.equal(m.alphaMode, GLTF_ALPHA.BLEND);
  assert.equal(m.alphaCutoff, 0.9);
  assert.equal(m.doubleSided, false);
  assert.equal(m.metallic, 0.4);
  assert.equal(m.roughness, 0.2);
  assert.deepEqual(m.emissive, [1, 1, 1]);
  assert.equal(m.tex[SLOT.BASE], A, "null entries keep the base texture");
  assert.equal(m.tex[SLOT.MR], null, "the null-override id clears it");
  assert.deepEqual(m.transforms[SLOT.BASE], { offset: [0.1, 0.2], scale: [8, 0.125], rotation: 0.5 }, "partial transform override");
  assert.deepEqual(base.baseColor, [0.5, 0.6, 0.7, 0.8], "the base material is not modified");
  assert.deepEqual(applyOverride(base, undefined), base);
  assert.equal(applyOverride(base, { am: 7 }).alphaMode, GLTF_ALPHA.MASK, "unknown alpha modes are ignored");
});

test("override messages map faces to their overrides", () => {
  const data = new TextEncoder().encode(`{'id':i42,'te':[i1,i3],'od':[{'am':i2},{'bc':[r1,r1,r1,r0]}]}`);
  const { localId, faces } = parseOverrideMessage(data);
  assert.equal(localId, 42);
  assert.deepEqual([...faces.keys()], [1, 3]);
  assert.equal(faces.get(1).am, 2);
  assert.equal(parseOverrideMessage(`{'id':i42}`).faces.size, 0, "no te list: every override is cleared");
});

test("glTF texture transforms (KHR_texture_transform in flipped-V texture space)", () => {
  assert.deepEqual(gltfTransformUV(0.25, 0.75, defaultGltfMaterial().transforms[0]), [0.25, 0.75]);
  // the atlas transform seen on Second Life clothing: scale (8, 1/8), offset (0, 1/8)
  const [u, v] = gltfTransformUV(0.5, 0.5, { offset: [0, 0.125], scale: [8, 0.125], rotation: 0 });
  assert.equal(u, 4);
  assert.ok(Math.abs(v - 0.8125) < 1e-9);
  const [ru, rv] = gltfTransformUV(1, 1, { offset: [0, 0], scale: [1, 1], rotation: Math.PI / 2 });
  // (1, 1) is (1, 0) in glTF texture space; rotated a quarter turn it is (0, -1), i.e. (0, 2) back in mesh UVs
  assert.ok(Math.abs(ru - 0) < 1e-9 && Math.abs(rv - 2) < 1e-9, `${ru},${rv}`);
});

test("Bakes on Mesh faces draw the bake's alpha by their own alpha mode", () => {
  // no alpha in the bake: always opaque
  assert.deepEqual(bomAlpha("none", { mode: ALPHA_MODE.BLEND, cutoff: 0 }), { alphaTest: 0, transparent: false });
  // no material: alpha layers are cut out at 0.5
  assert.deepEqual(bomAlpha("mask", null), { alphaTest: 0.5, transparent: false });
  // mesh bodies: mask with the material's cutoff (often very low)
  assert.deepEqual(bomAlpha("mask", { mode: ALPHA_MODE.MASK, cutoff: 10 / 255 }), { alphaTest: 10 / 255, transparent: false });
  assert.equal(bomAlpha("blend", { mode: ALPHA_MODE.MASK, cutoff: 0 }).alphaTest, 0.001);
  // heads that must stay whole: "none" ignores the bake's alpha
  assert.deepEqual(bomAlpha("mask", { mode: ALPHA_MODE.NONE, cutoff: 0 }), { alphaTest: 0, transparent: false });
  assert.deepEqual(bomAlpha("blend", { mode: ALPHA_MODE.EMISSIVE, cutoff: 0 }), { alphaTest: 0, transparent: false });
  // soft layers (lashes, makeup): blended
  assert.deepEqual(bomAlpha("blend", { mode: ALPHA_MODE.BLEND, cutoff: 0 }), { alphaTest: 0, transparent: true });
});

test("the blank material is built in: it is not fetched, and a face with it draws its override", async () => {
  const fetched = [];
  const store = new GltfMaterialStore(async (id) => (fetched.push(id), Promise.reject(new Error("HTTP 403"))));
  assert.deepEqual(store.peek(BLANK_MATERIAL), defaultGltfMaterial(), "ready at once, before any download");
  assert.deepEqual(await store.get(BLANK_MATERIAL), defaultGltfMaterial());
  assert.deepEqual(fetched, []);
  const A = "aaaaaaaa-0000-0000-0000-000000000001";
  assert.equal(applyOverride(store.peek(BLANK_MATERIAL), { tex: [A] }).tex[SLOT.BASE], A);
  // any other material is still fetched
  assert.equal(await store.get("bbbbbbbb-0000-0000-0000-000000000002"), null);
  assert.deepEqual(fetched, ["bbbbbbbb-0000-0000-0000-000000000002"]);
});
