// Write KTX2 files from raw GPU data, for scripts/export_live_astc.py (which passes a JSON job list).
// Uses the ktx-parse that three.js ships (the same library KTX2Loader reads them with).
//
//   node scripts/ktx2_write.mjs jobs.json
//
// Each job: { out, format: "astc6x6" | "rgba8", width, height, levels: [path, ...] (largest first) }.
// The data is written as stored: no colour transfer function (the project samples textures raw) and
// no supercompression (the bucket serves GLBs gzip-encoded).
import { readFileSync, writeFileSync } from "node:fs";
import {
  KTX2Container,
  write,
  VK_FORMAT_ASTC_6x6_UNORM_BLOCK,
  VK_FORMAT_R8G8B8A8_UNORM,
  KHR_DF_MODEL_ASTC,
  KHR_DF_MODEL_RGBSDA,
  KHR_DF_PRIMARIES_UNSPECIFIED,
  KHR_DF_TRANSFER_LINEAR,
  KHR_DF_FLAG_ALPHA_STRAIGHT,
  KHR_DF_CHANNEL_RGBSDA_RED,
  KHR_DF_CHANNEL_RGBSDA_GREEN,
  KHR_DF_CHANNEL_RGBSDA_BLUE,
  KHR_DF_CHANNEL_RGBSDA_ALPHA,
} from "../node_modules/three/examples/jsm/libs/ktx-parse.module.js";

/** Data format descriptor (KTX2 spec §3.10 / Khronos Data Format 1.3) for the two formats we write. */
function dfd(format) {
  const base = {
    vendorId: 0,
    descriptorType: 0,
    descriptorBlockSize: 0,
    versionNumber: 2,
    colorPrimaries: KHR_DF_PRIMARIES_UNSPECIFIED,
    transferFunction: KHR_DF_TRANSFER_LINEAR,
    flags: KHR_DF_FLAG_ALPHA_STRAIGHT,
  };
  if (format === "astc6x6") {
    return {
      ...base,
      colorModel: KHR_DF_MODEL_ASTC,
      texelBlockDimension: [5, 5, 0, 0], // dimension - 1
      bytesPlane: [16, 0, 0, 0, 0, 0, 0, 0],
      // one 128-bit sample covering the block (channel 0 = ASTC data)
      samples: [{ bitOffset: 0, bitLength: 127, channelType: 0, samplePosition: [0, 0, 0, 0], sampleLower: 0, sampleUpper: 0xffffffff }],
    };
  }
  const channel = (channelType, i) => ({
    bitOffset: 8 * i,
    bitLength: 7,
    channelType,
    samplePosition: [0, 0, 0, 0],
    sampleLower: 0,
    sampleUpper: 255,
  });
  return {
    ...base,
    colorModel: KHR_DF_MODEL_RGBSDA,
    texelBlockDimension: [0, 0, 0, 0],
    bytesPlane: [4, 0, 0, 0, 0, 0, 0, 0],
    samples: [KHR_DF_CHANNEL_RGBSDA_RED, KHR_DF_CHANNEL_RGBSDA_GREEN, KHR_DF_CHANNEL_RGBSDA_BLUE, KHR_DF_CHANNEL_RGBSDA_ALPHA].map(channel),
  };
}

for (const job of JSON.parse(readFileSync(process.argv[2], "utf8"))) {
  const c = new KTX2Container();
  c.vkFormat = job.format === "astc6x6" ? VK_FORMAT_ASTC_6x6_UNORM_BLOCK : VK_FORMAT_R8G8B8A8_UNORM;
  c.typeSize = 1;
  c.pixelWidth = job.width;
  c.pixelHeight = job.height;
  c.pixelDepth = 0;
  c.layerCount = 0;
  c.faceCount = 1;
  c.levels = job.levels.map((p) => {
    const levelData = new Uint8Array(readFileSync(p));
    return { levelData, uncompressedByteLength: levelData.byteLength };
  });
  c.dataFormatDescriptor = [dfd(job.format)];
  // rows bottom-up, as Unity stores them ("ru"; the readers ignore it, the shaders flip v instead)
  c.keyValue = { KTXorientation: job.orientation ?? "rd", KTXwriter: "hasu-web-reader export_live_astc.py (ktx-parse)" };
  writeFileSync(job.out, write(c));
}
