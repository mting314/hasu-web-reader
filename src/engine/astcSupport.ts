/**
 * ASTC costumes for the story reader: `<id>_astc.glb` (scripts/export_astc.py) carries the game's own
 * ASTC 6x6 textures as raw-format KTX2, ~15-25 MB of GPU memory per costume against 100-200 MB for the
 * PNG/WebP in `<id>.glb` decoded to RGBA. Only GPUs with ASTC take them (iPhones, Android, Apple
 * Silicon Macs). The choreo viewer decides with its renderer (LiveStage.useAstc); the story reader
 * preloads the cast before its renderer exists, so it probes once on a throwaway context instead.
 */
import type * as THREE from "three";
import { KTX2Loader } from "three/examples/jsm/loaders/KTX2Loader.js";

const ASTC = "WEBGL_compressed_texture_astc";
let supported: boolean | null = null;

/** Whether WebGL here takes ASTC textures (probed once). `?astc=0` turns it off to compare. */
export function astcSupported(): boolean {
  if (supported !== null) return supported;
  if (new URLSearchParams(location.search).get("astc") === "0") return (supported = false);
  try {
    const gl = document.createElement("canvas").getContext("webgl2");
    supported = !!gl?.getExtension(ASTC);
    gl?.getExtension("WEBGL_lose_context")?.loseContext();
  } catch {
    supported = false;
  }
  return supported;
}

let loader: KTX2Loader | null = null;

/**
 * The KTX2Loader for ASTC costumes. KTX2Loader wants detectSupport(renderer) before it loads anything,
 * but that only configures Basis transcoding; the ASTC files are raw formats it uploads as they are,
 * so the probe's answer stands in for a renderer.
 */
export function costumeKtx2Loader(): KTX2Loader {
  if (!loader) {
    const has = (name: string) => name === ASTC && astcSupported();
    const probe = { extensions: { has, get: () => ({ getSupportedProfiles: () => ["ldr"] }) } };
    loader = new KTX2Loader().detectSupport(probe as unknown as THREE.WebGLRenderer);
  }
  return loader;
}
