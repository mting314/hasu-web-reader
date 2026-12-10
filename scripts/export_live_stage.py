#!/usr/bin/env python3
"""Export a Fes×LIVE venue scene (3d_stage_<n>) from the raw iOS dump to a GLB for the choreo viewer.

Loads the scene bundle (Assets/.../Live/3d/Scenes/<stage>.unity) plus its dependency closure and
writes <out>/<stage>.glb and <out>/<stage>_report.json:

- Nodes: one root node named <stage> holding the scene's active root GameObjects; node names are
  GameObject names, node extras.pid the Transform's path id (what <stage>_fixtures.json refers to).
  Inactive GameObjects are skipped with their subtrees.
- Meshes: one per MeshRenderer, one primitive per submesh, with TEXCOORD_0/1/2 and COLOR_0. The
  game's lightbake shaders (RS_LightBake_*) read the house lightmap (_Default_LightMap) on uv1 and
  the four-channel light-layer map (_A_Lightmap) on uv2. Static-batched renderers point at a
  combined world-space mesh; their submeshes are cut out into a root-level node
  "<name> (batched)" with extras.renderer = the renderer's scene path. Renderers in LOD 1+ of a
  LODGroup are skipped; disabled renderers get extras.rendererEnabled = false.
- Reflection probes: scenes[0].extras.reflectionProbes (position, box, intensity, importance, the six
  cubemap faces as glTF images, or a realtime probe's capture settings), reflected by the URP Lit
  variants; scenes[0].extras.skyboxReflection, what URP reflects where no probe covers a renderer.
- Bloom: scenes[0].extras.bloom = the scene volume's InspixBloomVolume values, or false (rooms).
- Main light: scenes[0].extras.mainLight = the directional light's colour, intensity, direction (towards
  the light, glTF space) and culling mask; node extras.layer = the GameObject's layer where it isn't 0.
  Meshes with RS_Ocean carry TANGENT (as export_live_costume.py: x mirrored, w negated).
- Materials: base colour factor/texture, alpha mode and culling from the Unity material; extras
  unityShader, additive (One/One blending), lightMap (glTF texture index of _Default_LightMap,
  kept for older viewers) and unity = {floats, colors, textures: {slot: glTF texture index}} with
  every saved property, so the viewer can rebuild the lightbake shading and apply the timelines'
  RendererTrack values (scripts/export_live_lighting.py).

Not exported: particle systems, VolumetricLightBeam beams (generated at runtime), skinned meshes.

Conversion (project convention, as export_live_costume.py): positions/normals (-x, y, z), rotations
(x, -y, -z, w), winding flipped, UV v' = 1 - v.

Usage (main checkout's uv environment):
  uv run --with pygltflib python -I scripts/export_live_stage.py 3d_stage_39 --out public/assets/live/stage
  [--compare old.glb]   compare node names, pids, triangle counts and materials with an earlier export
The dump is untrusted input: always run with `python -I`.
"""
from __future__ import annotations

import argparse
import collections
import io
import json
import math
import struct
import sys
from pathlib import Path

import lz4.block
import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parent))  # python -I leaves the script dir off sys.path
from export_live_costume import FLOAT, UBYTE, UINT, USHORT, Gltf, load_closure, ref_key, trs_mat, try_deref  # noqa: F401
import unity_assets as UA
import pygltflib as G
from UnityPy.helpers.MeshHelper import MeshHandler

BASE_SLOTS = ("_Base_color", "_BaseMap", "_MainTex", "_Base", "_BaseColorMap", "_Texture2D", "_MainTexture")
# Texture slots embedded besides the base texture: what the lightbake shaders sample, the
# With×MEETS rooms' Ip0013/BG/unlit_lightmap_uv2_cull (its own lightmap on uv2, not Unity's),
# RS_Ocean's two normal maps and environment mask, RS_SkyDomeRepeat_MultiTex's second layer and
# RS_Glow's emission map.
LIGHTBAKE_SLOTS = ("_Default_LightMap", "_A_Lightmap", "_Mask", "_NormalMap", "_MetallicMap", "_LightMap",
                   "_Nornal", "_Sub_Normal", "_EnvironmentTexture", "_SubTex", "_EmitionMap")
ADDITIVE_SHADERS = ("Inspix/InGame/Light/", "Densyoku", "rs_penlight", "RS_Fixture2504")
# Shaders whose programs read the mesh tangents (RS_Ocean builds its normal from them)
TANGENT_SHADERS = ("RS_Ocean",)


def forward_pass(form: dict) -> dict | None:
    """The shader's colour pass (first pass that isn't a depth/shadow/meta pass)."""
    for sub in form.get("m_SubShaders", [])[:1]:
        for p in sub.get("m_Passes", []):
            if not any(k in p.get("m_State", {}).get("m_Name", "") for k in ("Depth", "Shadow", "Meta", "Motion")):
                return p
    return None


def forward_state(form: dict) -> dict | None:
    """m_State of the shader's colour pass."""
    p = forward_pass(form)
    return p.get("m_State", {}) if p else None


def forward_discards(tt: dict) -> bool:
    """
    Does every compiled fragment variant of the shader's colour pass discard? The (only) platform's
    LZ4 chunks hold an index (count, then offset / length / chunk per program) in chunk 0 and the
    programs' Metal source; the pass's subprograms point into it by m_BlobIndex. Keyword-gated
    discards (e.g. LOD cross-fade) and other passes' don't make the material a cutout.
    """
    blob = bytes(tt["compressedBlob"])
    chunks = [lz4.block.decompress(blob[off:off + cl], uncompressed_size=dl)
              for off, cl, dl in zip(tt["offsets"][0], tt["compressedLengths"][0], tt["decompressedLengths"][0])]
    prog = forward_pass(tt["m_ParsedForm"])["progFragment"]
    subs = [*prog.get("m_SubPrograms", []), *(s for lst in prog.get("m_PlayerSubPrograms", []) for s in lst)]
    if not subs:
        return False
    for s in subs:
        off, length, chunk = struct.unpack_from("<iii", chunks[0], 4 + 12 * s["m_BlobIndex"])
        if b"discard_fragment" not in chunks[chunk][off:off + length]:
            return False
    return True


class StageExporter:
    def __init__(self, stage: str, env, scene):
        self.stage, self.env, self.scene = stage, env, scene
        self.out = Gltf()
        self.out.g.asset.generator = "hasu-web-reader export_live_stage.py (UnityPy)"
        self.images: dict[tuple, int | None] = {}
        self.materials: dict[tuple, int] = {}
        self.discards: dict[tuple, bool] = {}  # shader -> its colour pass always discards (forward_discards)
        self.handlers: dict[tuple, tuple] = {}
        self.stats = collections.Counter()
        self.notes: list[str] = []

    # -- textures / materials ---------------------------------------------
    def texture(self, tex_reader) -> int | None:
        key = ref_key(tex_reader)
        if key in self.images:
            return self.images[key]
        tex = tex_reader.read()
        try:
            img = tex.image
        except Exception as ex:  # noqa: BLE001
            self.notes.append(f"texture {tex.m_Name}: decode failed ({ex})")
            self.images[key] = None
            return None
        buf = io.BytesIO()
        img.save(buf, format="PNG")
        g = self.out.g
        g.images.append(G.Image(name=tex.m_Name, mimeType="image/png", bufferView=self.out.view(buf.getvalue())))
        g.textures.append(G.Texture(name=tex.m_Name, source=len(g.images) - 1, sampler=0))
        self.images[key] = len(g.textures) - 1
        return self.images[key]

    def material(self, mat_reader) -> int:
        key = ref_key(mat_reader)
        if key in self.materials:
            return self.materials[key]
        m = mat_reader.read()
        tt = mat_reader.read_typetree()
        props = tt.get("m_SavedProperties", {})
        floats = {k: float(v) for k, v in props.get("m_Floats", []) if math.isfinite(v)}
        colors = {k: [round(float(c[ch]), 6) for ch in "rgba"] for k, c in props.get("m_Colors", [])
                  if all(math.isfinite(c[ch]) for ch in "rgba")}
        sh = try_deref(m.m_Shader)
        shader, state, sh_tt = "", None, None
        if sh is not None:
            try:
                sh_tt = sh.read_typetree()
                form = sh_tt["m_ParsedForm"]
                shader = form["m_Name"]
                state = forward_state(form)
            except Exception:  # noqa: BLE001
                shader = getattr(sh.read(), "m_Name", "") or ""
        elif m.m_Shader.m_FileID:
            # a shader outside the bundles: Unity's built-in resources (room props use
            # unity_builtin_extra 10752 = Unlit/Texture); named as export_costume.py does
            ext = mat_reader.assets_file.externals[m.m_Shader.m_FileID - 1].path.split("/")[-1]
            shader = f"{ext}:{m.m_Shader.m_PathID}"
        slots = {}
        for name, env in m.m_SavedProperties.m_TexEnvs:
            tr = try_deref(env.m_Texture)
            if tr is not None and tr.type.name == "Texture2D":
                slots[name] = tr
        base_slot = next((s for s in BASE_SLOTS if s in slots), None)
        tex = {s: self.texture(slots[s]) for s in (base_slot, *LIGHTBAKE_SLOTS) if s in slots}
        # Blending from the shader's forward pass (a property name when the pass binds one).
        a2m = False
        if state is not None:
            bound = lambda x: floats.get(x["name"], x["val"]) if x["name"] != "<noninit>" else x["val"]  # noqa: E731
            src, dst = bound(state["rtBlend0"]["srcBlend"]), bound(state["rtBlend0"]["destBlend"])
            a2m = bool(bound(state["alphaToMask"])) if "alphaToMask" in state else False
        else:
            src, dst = floats.get("_SrcBlend", 1), floats.get("_DstBlend", 0)
        additive = dst == 1 or any(a in shader for a in ADDITIVE_SHADERS)  # Blend One One / SrcAlpha One
        blend = additive or (src, dst) == (5, 10)  # SrcAlpha OneMinusSrcAlpha
        # URP Lit's alpha clip is the _AlphaClip toggle. A Shader Graph with Alpha Clipping has none:
        # its colour pass is AlphaToMask On and its programs discard at _Base_color.a < _Threshold
        # (RS_LightBake_Add_BothCutout on the flower and leaf cards, the other RS_LightBake_Add_*,
        # RS_LightMap_UnlitCutOut). RS_LightBake_Ref (floors) and RS_CrossFade are AlphaToMask On too
        # but never discard, and their alpha is opaque.
        lit_clip = floats.get("_AlphaClip") == 1
        graph_clip = False
        if a2m and not lit_clip and sh_tt is not None:
            sk = ref_key(sh)
            if sk not in self.discards:
                try:
                    self.discards[sk] = forward_discards(sh_tt)
                except Exception as e:  # noqa: BLE001
                    self.discards[sk] = False
                    self.notes.append(f"{shader}: couldn't read its programs ({e}); exported without alpha clip")
            graph_clip = self.discards[sk]
        clip = lit_clip or graph_clip
        base = colors.get("_BaseColor") or colors.get("_Color") or [1, 1, 1, 1]
        cull = floats.get("_Cull", floats.get("_CullMode", 2.0))
        gm = G.Material(name=m.m_Name, doubleSided=bool(cull == 0),
                        pbrMetallicRoughness=G.PbrMetallicRoughness(baseColorFactor=[float(x) for x in base],
                                                                    metallicFactor=0.0, roughnessFactor=1.0))
        if base_slot and tex.get(base_slot) is not None:
            gm.pbrMetallicRoughness.baseColorTexture = G.TextureInfo(index=tex[base_slot])
        if blend:
            gm.alphaMode = "BLEND"
        elif clip:
            gm.alphaMode = "MASK"
            # URP Lit compares against _Cutoff, the Shader Graphs against _Threshold
            order = ("_Cutoff", "_AlphaClipThreshold") if lit_clip else ("_Threshold", "_AlphaClipThreshold", "_Cutoff")
            gm.alphaCutoff = float(next((floats[k] for k in order if k in floats), 0.5))
        gm.extras = {"unityShader": shader, "additive": bool(additive),
                     "unity": {"floats": floats, "colors": colors,
                               "textures": {s: i for s, i in tex.items() if i is not None},
                               "textureNames": {s: t.read().m_Name for s, t in slots.items()}}}
        if tex.get("_Default_LightMap") is not None:
            gm.extras["lightMap"] = tex["_Default_LightMap"]
        self.out.g.materials.append(gm)
        self.materials[key] = len(self.out.g.materials) - 1
        return self.materials[key]

    # -- meshes ------------------------------------------------------------
    def handler(self, mesh_r):
        key = ref_key(mesh_r)
        if key not in self.handlers:
            mesh = mesh_r.read()
            h = MeshHandler(mesh)
            h.process()
            tris = h.get_triangles()
            self.handlers[key] = (mesh, h, tris)
        return self.handlers[key]

    def primitive_set(self, mesh_r, submeshes: list[int], mats: list) -> tuple[G.Mesh | None, int]:
        """glTF mesh of the given submeshes of a Unity mesh (vertices re-indexed to those used)."""
        mesh, h, tris = self.handler(mesh_r)
        V = h.m_VertexCount
        parts = []
        for k, sm_i in enumerate(submeshes):
            if sm_i >= len(tris):
                continue
            sm = mesh.m_SubMeshes[sm_i]
            tri = np.asarray(tris[sm_i], np.int64).reshape(-1, 3) + int(getattr(sm, "baseVertex", 0) or 0)
            if len(tri):
                parts.append((tri, mats[k] if k < len(mats) else None))
        if not parts:
            return None, 0
        used = np.unique(np.concatenate([t.reshape(-1) for t, _ in parts]))
        remap = np.full(V, -1, np.int64)
        remap[used] = np.arange(len(used))
        n = len(used)
        pos = np.asarray(h.m_Vertices, np.float64).reshape(V, -1)[used, :3] * [-1, 1, 1]
        attrs = {"POSITION": self.out.accessor(pos, FLOAT, "VEC3", 34962, minmax=True)}
        if h.m_Normals:
            nrm = np.asarray(h.m_Normals, np.float64).reshape(V, -1)[used, :3] * [-1, 1, 1]
            nrm /= np.linalg.norm(nrm, axis=1, keepdims=True) + 1e-12
            attrs["NORMAL"] = self.out.accessor(nrm, FLOAT, "VEC3", 34962)
        shaders = [(self.out.g.materials[self.material(m)].extras or {}).get("unityShader", "")
                   for m in (try_deref(mr) for _, mr in parts) if m is not None]
        if h.m_Normals and h.m_Tangents and any(t in s for s in shaders for t in TANGENT_SHADERS):
            # as export_live_costume.py: x mirrored with the positions, w negated with the winding
            tan = np.asarray(h.m_Tangents, np.float64).reshape(V, 4)[used] * [-1, 1, 1, -1]
            tan[:, :3] /= np.linalg.norm(tan[:, :3], axis=1, keepdims=True) + 1e-12
            tan[:, 3] = np.where(tan[:, 3] < 0, -1.0, 1.0)
            attrs["TANGENT"] = self.out.accessor(tan, FLOAT, "VEC4", 34962)
        for k, uv in enumerate((h.m_UV0, h.m_UV1, h.m_UV2)):
            if uv:
                uv = np.asarray(uv, np.float64).reshape(V, -1)[used, :2].copy()
                uv[:, 1] = 1.0 - uv[:, 1]
                attrs[f"TEXCOORD_{k}"] = self.out.accessor(uv, FLOAT, "VEC2", 34962)
        if h.m_Colors:
            col = np.clip(np.asarray(h.m_Colors, np.float64).reshape(V, 4)[used], 0, 1)
            attrs["COLOR_0"] = self.out.accessor(col, FLOAT, "VEC4", 34962)
        prims, total = [], 0
        for tri, mr in parts:
            tri = remap[tri][:, [0, 2, 1]]
            total += len(tri)
            p = G.Primitive(attributes=G.Attributes(**attrs), mode=4,
                            indices=self.out.accessor(tri.reshape(-1, 1), USHORT if n <= 65535 else UINT, "SCALAR", 34963))
            mr = try_deref(mr)
            if mr is not None:
                p.material = self.material(mr)
            prims.append(p)
        return G.Mesh(name=mesh.m_Name, primitives=prims), total

    # -- scene -------------------------------------------------------------
    def run(self, out_dir: Path) -> tuple[Path, Path]:
        g = self.out.g
        g.samplers = [G.Sampler(magFilter=9729, minFilter=9987, wrapS=10497, wrapT=10497)]
        by_type = collections.defaultdict(list)
        for o in self.scene:
            by_type[o.type.name].append(o)
        go_comp = collections.defaultdict(dict)  # GameObject path id -> {type: reader}
        for t in ("MeshRenderer", "MeshFilter"):
            for o in by_type[t]:
                go_comp[o.read().m_GameObject.m_PathID][t] = o
        lod_skip = set()
        for o in by_type["LODGroup"]:
            for i, lod in enumerate(o.read_typetree().get("m_LODs", [])):
                if i:
                    lod_skip.update(r["renderer"]["m_PathID"] for r in lod.get("renderers", []))
        self.stats["particle systems (not exported)"] = len(by_type["ParticleSystemRenderer"])
        self.stats["skinned meshes (not exported)"] = len(by_type["SkinnedMeshRenderer"])

        nodes = [G.Node(name=self.stage, children=[])]
        batched: list[G.Node] = []
        trs = {o.path_id: o for o in by_type["Transform"]}

        def visit(o, parent: int, path: str):
            t = o.read()
            go = t.m_GameObject.read()
            if not go.m_IsActive:
                self.stats["inactive subtrees skipped"] += 1
                return
            i = len(nodes)
            node = G.Node(name=go.m_Name, children=[], extras={"pid": o.path_id})
            if go.m_Layer:  # for the main light's culling mask (scenes[0].extras.mainLight)
                node.extras["layer"] = int(go.m_Layer)
            lp, lr, ls = t.m_LocalPosition, t.m_LocalRotation, t.m_LocalScale
            tt = UA.unity_to_gltf_t(np.array([lp.x, lp.y, lp.z], float))
            rr = UA.unity_to_gltf_q(np.array([lr.x, lr.y, lr.z, lr.w], float))
            rr /= np.linalg.norm(rr)
            ss = np.array([ls.x, ls.y, ls.z], float)
            if np.any(np.abs(tt) > 1e-9):
                node.translation = [float(x) for x in tt]
            if np.any(np.abs(rr - [0, 0, 0, 1]) > 1e-9):
                node.rotation = [float(x) for x in rr]
            if np.any(np.abs(ss - 1) > 1e-9):
                node.scale = [float(x) for x in ss]
            nodes.append(node)
            nodes[parent].children.append(i)
            here = f"{path}/{go.m_Name}" if path else go.m_Name
            comp = go_comp.get(t.m_GameObject.m_PathID, {})
            mr_o, mf_o = comp.get("MeshRenderer"), comp.get("MeshFilter")
            if mr_o is not None and mf_o is not None:
                self.renderer(mr_o, mf_o, node, here, lod_skip, batched)
            for c in t.m_Children:
                co = trs.get(c.m_PathID)
                if co is not None:
                    visit(co, i, here)

        roots = [o for o in by_type["Transform"] if not o.read().m_Father.m_PathID]
        roots.sort(key=lambda o: o.read().m_RootOrder if hasattr(o.read(), "m_RootOrder") else o.path_id)
        for o in roots:
            visit(o, 0, "")
        for b in batched:
            nodes.append(b)
            nodes[0].children.append(len(nodes) - 1)
        g.nodes = nodes
        extras = {"reflectionProbes": self.probes(by_type), "bloom": self.bloom()}
        light = self.main_light(by_type)
        if light:
            extras["mainLight"] = light
        sky = self.skybox_reflection(by_type)
        if sky is not None:
            extras["skyboxReflection"] = sky
        g.scenes = [G.Scene(name=self.stage, nodes=[0], extras=extras)]
        g.scene = 0
        out_dir.mkdir(parents=True, exist_ok=True)
        glb = out_dir / f"{self.stage}.glb"
        self.out.save(glb)
        report = {"stage": self.stage, "nodes": len(nodes), "materials": len(g.materials), "textures": len(g.textures),
                  "stats": dict(self.stats), "notes": self.notes}
        rep = out_dir / f"{self.stage}_report.json"
        rep.write_text(json.dumps(report, indent=1, ensure_ascii=False))
        return glb, rep

    def bloom(self) -> dict | bool:
        """The scene volume's Inspix.PostProcessing.InspixBloomVolume (iteration, threshold, intensity,
        tempTexRes; overridden values), or False: the concert stages have one (stage 39: 4 / 1 / 1.5 /
        0.75), the With×MEETS rooms none, so they render without bloom. (False, not None: pygltflib
        drops None and empty extras when it writes the GLB.)"""
        # the profile (a VolumeProfile asset) sits in the scene's dependency closure, not the scene file
        for o in (o for o in self.env.objects if o.type.name == "MonoBehaviour"):
            try:
                t = o.read_typetree()
            except Exception:  # noqa: BLE001  (scripts without type trees)
                continue
            if not all(isinstance(t.get(k), dict) and "m_Value" in t[k] for k in ("iteration", "threshold", "intensity", "tempTexRes")):
                continue
            return {k: t[k]["m_Value"] for k in ("iteration", "threshold", "intensity", "tempTexRes")}
        return False

    def main_light(self, by_type) -> dict | None:
        """The scene's directional light (ChLight, its only Light): URP's main light. Colour, intensity,
        the direction towards the light in glTF space, and the culling mask: URP lights a renderer with
        it only if the mask has the renderer's layer (unity_LightData.z, read by the URP Lit programs:
        RS_LightBake_Ref, RS_Ocean). The concert halls' ChLight lights layer 21 (the members) alone,
        most outdoor stages and rooms every layer."""
        for o in by_type["Light"]:
            tt = o.read_typetree()
            go = o.read().m_GameObject.read()
            if tt.get("m_Type") != 1 or not tt.get("m_Enabled", 1) or not go.m_IsActive:
                continue
            m = np.eye(4)
            t = go.m_Transform.read()
            while t is not None:
                lp, lr, ls = t.m_LocalPosition, t.m_LocalRotation, t.m_LocalScale
                m = trs_mat([lp.x, lp.y, lp.z], [lr.x, lr.y, lr.z, lr.w], [ls.x, ls.y, ls.z]) @ m
                t = try_deref(t.m_Father).read() if t.m_Father.m_PathID else None
            forward = m[:3, 2] / (np.linalg.norm(m[:3, 2]) + 1e-12)
            c = tt["m_Color"]
            return {"name": go.m_Name, "color": [round(float(c[k]), 6) for k in "rgb"],
                    "intensity": float(tt.get("m_Intensity", 1.0)),
                    "direction": [round(float(x), 6) for x in UA.unity_to_gltf_t(-forward)],
                    "cullingMask": int(tt["m_CullingMask"]["m_Bits"])}
        return None

    def skybox_reflection(self, by_type) -> dict | bool | None:
        """The reflection URP gives renderers no probe covers: RenderSettings' generated skybox reflection
        (m_DefaultReflectionMode 0, a cubemap Unity bakes from the skybox into the scene) or its custom
        cubemap (mode 1), with m_ReflectionIntensity. Faces as in probes(). False where the scene has
        none (02 and 04 have no skybox material: nothing to reflect), None if it couldn't be decoded."""
        for o in by_type["RenderSettings"]:
            tt = o.read_typetree()
            r = o.read()
            field = "m_CustomReflection" if tt.get("m_DefaultReflectionMode") == 1 else "m_GeneratedSkyboxReflection"
            ref = getattr(r, field, None)
            if ref is None or not ref.m_PathID:
                return False  # unset: the scene has no skybox reflection
            cube = try_deref(ref)
            if cube is None:
                self.notes.append(f"RenderSettings.{field}: reference not resolved; skybox reflection left out")
                return None
            faces = self.cubemap_faces(cube)
            if faces is None:
                return None
            return {"faces": faces, "intensity": float(tt.get("m_ReflectionIntensity", 1.0)),
                    "cubemap": cube.read().m_Name or field}
        return None

    def probes(self, by_type) -> list[dict]:
        """Reflection probes: position (glTF space), box, intensity, importance and the six faces (+X, -X,
        +Y, -Y, +Z, -Z in Unity's axes) as glTF image indices. Custom probes (m_Mode 2) carry their
        cubemap, baked ones (0) theirs; realtime ones (1) have none (the engine renders them at run time:
        stages 01 and 18 refresh every frame) and get "realtime" with their capture settings instead. The
        URP Lit variants (RS_LightBake_Ref, RS_FlowerSeal, RS_Glass, RS_Ocean) reflect them."""
        out = []
        for o in by_type["ReflectionProbe"]:
            tt = o.read_typetree()
            go = o.read().m_GameObject.read()
            if not go.m_IsActive or not tt.get("m_Enabled"):
                continue
            mode = tt.get("m_Mode")
            realtime = None
            faces = None
            if mode == 1:
                c = tt["m_BackGroundColor"]
                realtime = {"resolution": int(tt.get("m_Resolution", 128)), "near": float(tt["m_NearClip"]),
                            "far": float(tt["m_FarClip"]), "clearFlags": int(tt["m_ClearFlags"]),
                            "background": [round(float(c[k]), 6) for k in "rgba"],
                            "cullingMask": int(tt["m_CullingMask"]["m_Bits"]), "hdr": bool(tt.get("m_HDR", 1)),
                            "refreshMode": int(tt.get("m_RefreshMode", 0)),
                            "renderDynamicObjects": bool(tt.get("m_RenderDynamicObjects", 0))}
                cube = None
            else:
                cube = try_deref(o.read().m_CustomBakedTexture if mode == 2 else o.read().m_BakedTexture)
                if cube is None:
                    continue
                faces = self.cubemap_faces(cube)
                if faces is None:
                    continue
            tr = go.m_Transform.read()
            # world position: walk up the hierarchy (probes sit under plain transforms)
            m = np.eye(4)
            t = tr
            while t is not None:
                lp, lr, ls = t.m_LocalPosition, t.m_LocalRotation, t.m_LocalScale
                m = trs_mat([lp.x, lp.y, lp.z], [lr.x, lr.y, lr.z, lr.w], [ls.x, ls.y, ls.z]) @ m
                t = try_deref(t.m_Father).read() if t.m_Father.m_PathID else None
            pos = UA.unity_to_gltf_t(m[:3, 3] + np.array([tt["m_BoxOffset"][k] for k in "xyz"]))
            entry = {"name": go.m_Name, "position": [round(float(x), 4) for x in pos],
                     "boxSize": [round(float(tt["m_BoxSize"][k]), 4) for k in "xyz"],
                     "intensity": float(tt.get("m_IntensityMultiplier", 1.0)),
                     "importance": int(tt.get("m_Importance", 1))}
            if realtime:
                # the engine renders a realtime probe from its transform, not from the box centre
                realtime["origin"] = [round(float(x), 4) for x in UA.unity_to_gltf_t(m[:3, 3])]
                entry["realtime"] = realtime
            else:
                entry["faces"] = faces
                entry["cubemap"] = cube.read().m_Name
            out.append(entry)
        return out

    def cubemap_faces(self, cube_r) -> list[int] | None:
        """Decode a Cubemap's six mip-0 faces into glTF images: ASTC (the probes) or uncompressed RGB24 /
        RGBA32 (the generated skybox reflections of some scenes)."""
        import texture2ddecoder
        from PIL import Image
        c = cube_r.read()
        fmt = int(c.m_TextureFormat)
        astc = {48: 4, 49: 5, 50: 6, 51: 8, 52: 10, 53: 12}.get(fmt)
        raw = {3: ("RGB", 3), 4: ("RGBA", 4)}.get(fmt)  # TextureFormat.RGB24, RGBA32
        if astc is None and raw is None:
            self.notes.append(f"cubemap {c.m_Name}: format {fmt} not decoded")
            return None
        data = bytes(c.image_data or b"")
        sd = getattr(c, "m_StreamData", None)
        if not data and sd is not None and sd.size:  # pixels in the bundle's .resS
            from UnityPy.helpers import ResourceReader
            data = bytes(ResourceReader.get_resource_data(sd.path, c.object_reader.assets_file, sd.offset, sd.size))
        w, h, mips = c.m_Width, c.m_Height, max(1, c.m_MipCount)
        if raw:
            level = lambda i: max(1, w >> i) * max(1, h >> i) * raw[1]  # noqa: E731
        else:
            blocks = lambda n: (n + astc - 1) // astc  # noqa: E731
            level = lambda i: blocks(max(1, w >> i)) * blocks(max(1, h >> i)) * 16  # noqa: E731
        face_bytes = sum(level(i) for i in range(mips))
        if len(data) < 6 * face_bytes:
            self.notes.append(f"cubemap {c.m_Name}: {len(data)} bytes for 6 x {face_bytes}")
            return None
        out = []
        for f in range(6):
            mip0 = data[f * face_bytes: f * face_bytes + level(0)]
            if raw:
                img = Image.frombuffer(raw[0], (w, h), mip0, "raw", raw[0]).convert("RGBA")
            else:
                img = Image.frombuffer("RGBA", (w, h), texture2ddecoder.decode_astc(mip0, w, h, astc, astc), "raw", "BGRA")
            buf = io.BytesIO()
            img.save(buf, format="PNG")  # rows as stored (bottom-up in Unity's convention)
            g = self.out.g
            g.images.append(G.Image(name=f"{c.m_Name}_{f}", mimeType="image/png", bufferView=self.out.view(buf.getvalue())))
            out.append(len(g.images) - 1)
        return out

    def renderer(self, mr_o, mf_o, node: G.Node, path: str, lod_skip: set, batched: list):
        if mr_o.path_id in lod_skip:
            self.stats["LOD 1+ renderers skipped"] += 1
            return
        r = mr_o.read_typetree()
        mesh_r = try_deref(mf_o.read().m_Mesh)
        if mesh_r is None:
            self.stats["renderers without a mesh"] += 1
            return
        mats = list(mr_o.read().m_Materials)
        sb = r.get("m_StaticBatchInfo", {})
        if sb.get("subMeshCount", 0):
            if r.get("m_StaticBatchRoot", {}).get("m_PathID"):
                self.notes.append(f"{path}: static batch root set (not handled)")
            gm, n = self.primitive_set(mesh_r, list(range(sb["firstSubMesh"], sb["firstSubMesh"] + sb["subMeshCount"])), mats)
            if gm is None:
                return
            self.out.g.meshes.append(gm)
            extras = {"renderer": path}
            if node.extras.get("layer"):
                extras["layer"] = node.extras["layer"]
            if not r.get("m_Enabled", 1):
                extras["rendererEnabled"] = False
                self.stats["disabled renderers"] += 1
            batched.append(G.Node(name=f"{node.name} (batched)", mesh=len(self.out.g.meshes) - 1, extras=extras))
            self.stats["static-batched renderers"] += 1
        else:
            mesh = mesh_r.read()
            gm, n = self.primitive_set(mesh_r, list(range(len(mesh.m_SubMeshes))), mats)
            if gm is None:
                return
            self.out.g.meshes.append(gm)
            node.mesh = len(self.out.g.meshes) - 1
            if not r.get("m_Enabled", 1):
                node.extras["rendererEnabled"] = False
                self.stats["disabled renderers"] += 1
        self.stats["triangles"] += n
        self.stats["meshes"] += 1


def compare(new: Path, old: Path):
    """Print how a new export differs from an earlier one (names/pids/triangles/materials)."""
    a, b = G.GLTF2().load(str(old)), G.GLTF2().load(str(new))
    pa = {n.extras.get("pid"): n.name for n in a.nodes if n.extras and "pid" in n.extras}
    pb = {n.extras.get("pid"): n.name for n in b.nodes if n.extras and "pid" in n.extras}
    print(f"nodes old {len(a.nodes)} new {len(b.nodes)}; pids old {len(pa)} new {len(pb)}, shared {len(set(pa) & set(pb))}, "
          f"same name {sum(1 for p in set(pa) & set(pb) if pa[p] == pb[p])}")
    ma = {m.name: m for m in a.materials}
    mb = {m.name: m for m in b.materials}
    print(f"materials old {len(ma)} new {len(mb)}; only old {sorted(set(ma) - set(mb))[:8]}; only new {sorted(set(mb) - set(ma))[:8]}")
    diff = [(n, ma[n].alphaMode, mb[n].alphaMode, (ma[n].extras or {}).get("additive"), (mb[n].extras or {}).get("additive"))
            for n in set(ma) & set(mb)
            if ma[n].alphaMode != mb[n].alphaMode or (ma[n].extras or {}).get("additive") != (mb[n].extras or {}).get("additive")]
    print(f"materials with a different alpha mode / additive flag: {len(diff)} {diff[:8]}")
    cut = [(n, ma[n].alphaCutoff, mb[n].alphaCutoff) for n in set(ma) & set(mb)
           if ma[n].alphaMode == mb[n].alphaMode == "MASK" and ma[n].alphaCutoff != mb[n].alphaCutoff]
    print(f"MASK materials with a different alpha cutoff: {len(cut)} {cut[:8]}")

    def tris(g):
        out = collections.Counter()
        for n in g.nodes:
            if n.mesh is None:
                continue
            for p in g.meshes[n.mesh].primitives:
                out[n.name.replace(" (batched)", "")] += g.accessors[p.indices].count // 3
        return out
    ta, tb = tris(a), tris(b)
    changed = [(k, ta[k], tb[k]) for k in set(ta) | set(tb) if ta[k] != tb[k]]
    print(f"triangles old {sum(ta.values())} new {sum(tb.values())}; renderers with different counts: {len(changed)} {sorted(changed)[:10]}")


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("stage", help="venue id, e.g. 3d_stage_39")
    ap.add_argument("--out", type=Path, default=Path("public/assets/live/stage"))
    ap.add_argument("--compare", type=Path, help="earlier export of the same venue to compare with")
    a = ap.parse_args()
    main_dir = Path(__file__).resolve().parent
    for p in [main_dir.parent, *main_dir.parents]:
        if (p / ".inspect-tmp" / "ios_index.jsonl").exists():
            index = UA.BundleIndex(p / ".inspect-tmp" / "ios_index.jsonl")
            break
    else:
        raise SystemExit("no .inspect-tmp/ios_index.jsonl in this checkout or its parents")
    container = f"Assets/school-resources/AssetBundles/Live/3d/Scenes/{a.stage}.unity"
    env, scene, n_bundles, missing = load_closure(index, container)
    print(f"{a.stage}: {n_bundles} bundles" + (f", missing deps {missing}" if missing else ""))
    glb, rep = StageExporter(a.stage, env, scene).run(a.out)
    print(f"wrote {glb} ({glb.stat().st_size / 1e6:.1f} MB) and {rep}")
    print(rep.read_text())
    if a.compare:
        compare(glb, a.compare)


if __name__ == "__main__":
    main()
