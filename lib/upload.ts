import { createHash } from "crypto";
import { writeFileSync, mkdirSync, existsSync } from "fs";
import { join } from "path";
import { err } from "./logging";
import { bail, fail } from "./utils";
import { db } from "./db";
import { fileTypeFromBuffer } from "file-type";

// Image types that may be stored and served.
const ALLOWED_IMAGE_MIMES = new Set([
  "image/jpeg",
  "image/png",
  "image/webp",
  "image/gif",
]);

// Redis copy limits, so uploads cannot grow Redis without bound.
// A copy bigger than this is kept on disk only.
export const MAX_REDIS_UPLOAD_BYTES = 2 * 1024 * 1024;
// At most this many copies are kept in Redis. The oldest is removed first.
export const MAX_REDIS_UPLOADS = 200;
export const REDIS_UPLOAD_INDEX = "upload:index";

// Temporarily disable sharp - has issues with Bun runtime
let sharp: any = null;
// const sharp = require("sharp");

export default async (req, res) => {
  try {
    const {
      params: { type },
    } = req;

    const data = await req.file();
    if (!data) fail("no file uploaded");
    let buf = await data.toBuffer();

    // Only real raster images are accepted. The type comes from the file's
    // own bytes, not from the name or the header the browser sent. SVG and
    // HTML can carry scripts, so they are refused.
    const detected = buf.length ? await fileTypeFromBuffer(buf) : undefined;
    if (!detected || !ALLOWED_IMAGE_MIMES.has(detected.mime))
      fail("unsupported file type");
    const ext = detected!.ext === "jpg" ? "jpeg" : detected!.ext;

    // Skip image processing if sharp is not available
    let processedBuf = buf;
    let fileExt = ext;
    
    if (sharp) {
      const w = type === "banner" ? 1920 : 240;
      processedBuf = await sharp(buf, { failOnError: false })
        .rotate()
        .resize(w)
        .webp()
        .toBuffer();
      fileExt = "webp";
    }

    const hash = createHash("sha256").update(processedBuf).digest("hex");

    // Ensure upload directory exists
    const uploadDir = join(process.cwd(), "data", "uploads");
    if (!existsSync(uploadDir)) {
      mkdirSync(uploadDir, { recursive: true });
    }

    const filePath = join(uploadDir, `${hash}.${fileExt}`);
    writeFileSync(filePath, processedBuf);

    // The server disk is wiped on every redeploy or restart, so also keep a
    // copy in Redis. /public/:filename falls back to this copy.
    if (processedBuf.length <= MAX_REDIS_UPLOAD_BYTES) {
      try {
        const key = `upload:${hash}.${fileExt}`;
        await db.set(key, processedBuf.toString("base64"));
        await db.zAdd(REDIS_UPLOAD_INDEX, { score: Date.now(), value: key });
        const count = Number(await db.zCard(REDIS_UPLOAD_INDEX));
        if (count > MAX_REDIS_UPLOADS) {
          const oldest = await db.zRange(
            REDIS_UPLOAD_INDEX,
            0,
            count - MAX_REDIS_UPLOADS - 1,
          );
          for (const oldKey of oldest) {
            await db.del(oldKey);
            await db.zRem(REDIS_UPLOAD_INDEX, oldKey);
          }
        }
      } catch (e: any) {
        err("could not store upload in redis", e?.message || e);
      }
    }

    res.send({ hash, ext: fileExt });
  } catch (e) {
    err("problem uploading", e.message);
    bail(res, e.message);
  }
};
