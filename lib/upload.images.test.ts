import { describe, expect, test } from "bun:test";
import { fileTypeFromBuffer } from "file-type";

const allowed = new Set(["image/jpeg", "image/png", "image/webp", "image/gif"]);
const namePattern = /^[a-f0-9]{64}\.(jpeg|jpg|png|webp|gif)$/;

describe("uploaded photo safety", () => {
  test("svg and html are not detected as allowed images", async () => {
    for (const text of [
      '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>',
      "<html><body>hi</body></html>",
    ]) {
      const d = await fileTypeFromBuffer(new Uint8Array(Buffer.from(text)));
      expect(!d || !allowed.has(d.mime)).toBe(true);
    }
  });

  test("png is an allowed image", async () => {
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52]);
    const d = await fileTypeFromBuffer(new Uint8Array(png));
    expect(d && allowed.has(d.mime)).toBe(true);
  });

  test("only upload-shaped names are looked up", () => {
    expect(namePattern.test("a".repeat(64) + ".jpeg")).toBe(true);
    expect(namePattern.test("../secret")).toBe(false);
    expect(namePattern.test("a".repeat(64) + ".svg")).toBe(false);
    expect(namePattern.test("user:123")).toBe(false);
  });
});
