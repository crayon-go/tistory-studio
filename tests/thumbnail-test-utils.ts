import fs from "node:fs/promises";
import path from "node:path";
import sharp from "sharp";

let fixture: Promise<Buffer> | null = null;

export function validThumbnailBuffer(): Promise<Buffer> {
  fixture ??= buildFixture();
  return fixture;
}

export async function writeValidThumbnail(dataDir: string, draftId: number): Promise<Buffer> {
  const buffer = await validThumbnailBuffer();
  const dir = path.join(dataDir, "thumbnails", String(draftId));
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(path.join(dir, "main.jpg"), buffer);
  return buffer;
}

async function buildFixture(): Promise<Buffer> {
  const width = 1536;
  const height = 1024;
  const pixels = Buffer.allocUnsafe(width * height * 3);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const offset = (y * width + x) * 3;
      pixels[offset] = (x * 13 + y * 3) % 256;
      pixels[offset + 1] = (x * 5 + y * 11) % 256;
      pixels[offset + 2] = (x * 7 + y * 17) % 256;
    }
  }
  return sharp(pixels, { raw: { width, height, channels: 3 } })
    .jpeg({ quality: 90, mozjpeg: true })
    .toBuffer();
}
