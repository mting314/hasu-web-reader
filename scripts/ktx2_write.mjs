// Write KTX2 files from raw GPU data, for scripts/export_astc.py (which passes a JSON job list).
// Uses the ktx-parse that three.js ships (the same library KTX2Loader reads them with).
//
//   node scripts/ktx2_write.mjs jobs.json
//
// Each job: { out, format: "astc6x6", width, height, levels: [path, ...] (largest first), orientation }.
// The data is written as stored: no colour transfer function (the project samples textures raw) and
// no supercompression (the bucket serves GLBs gzip-encoded).
import { readFileSync, writeFileSync } from "node:fs";
import {
  KTX2Container,
  write,
  VK_FORMAT_ASTC_6x6_UNORM_BLOCK,
  KHR_DF_MODEL_ASTC,
  KHR_DF_PRIMARIES_UNSPECIFIED,
  KHR_DF_TRANSFER_LINEAR,
  KHR_DF_FLAG_ALPHA_STRAIGHT,
} from "../node_modules/three/examples/jsm/libs/ktx-parse.module.js";

/** Data format descriptor (KTX2 spec §3.10 / Khronos Data Format 1.3) for ASTC 6x6 blocks. */
const ASTC_6x6_DFD = {
  vendorId: 0,
  descriptorType: 0,
  descriptorBlockSize: 0,
  versionNumber: 2,
  colorModel: KHR_DF_MODEL_ASTC,
  colorPrimaries: KHR_DF_PRIMARIES_UNSPECIFIED,
  transferFunction: KHR_DF_TRANSFER_LINEAR,
  flags: KHR_DF_FLAG_ALPHA_STRAIGHT,
  texelBlockDimension: [5, 5, 0, 0], // dimension - 1
  bytesPlane: [16, 0, 0, 0, 0, 0, 0, 0],
  // one 128-bit sample covering the block (channel 0 = ASTC data)
  samples: [{ bitOffset: 0, bitLength: 127, channelType: 0, samplePosition: [0, 0, 0, 0], sampleLower: 0, sampleUpper: 0xffffffff }],
};

for (const job of JSON.parse(readFileSync(process.argv[2], "utf8"))) {
  const c = new KTX2Container();
  if (job.format !== "astc6x6") throw new Error(`unsupported format ${job.format}`);
  c.vkFormat = VK_FORMAT_ASTC_6x6_UNORM_BLOCK;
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
  c.dataFormatDescriptor = [ASTC_6x6_DFD];
  // rows bottom-up, as Unity stores them ("ru"; the readers ignore it, the shaders flip v instead)
  c.keyValue = { KTXorientation: job.orientation ?? "rd", KTXwriter: "hasu-web-reader export_astc.py (ktx-parse)" };
  writeFileSync(job.out, write(c));
}
