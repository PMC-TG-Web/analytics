import { createHash } from 'node:crypto';
import sharp from 'sharp';

export const uploadLimit = 2_000_000;
export async function prepareFacebookPhoto(input: Buffer) {
  if (!input.length || input.length > uploadLimit || input[0] !== 0xff || input[1] !== 0xd8)
    throw new Error('Invalid JPEG.');
  const source = sharp(input, { limitInputPixels: 16_000_000, failOn: 'warning' }).rotate();
  const image = await source.clone().resize({ width: 1920, height: 1920, fit: 'inside', withoutEnlargement: true }).jpeg({ quality: 85 }).toBuffer();
  if (image.length > uploadLimit) throw new Error('Image is too large.');
  const thumbnail = await source.resize({ width: 320, height: 320, fit: 'inside', withoutEnlargement: true }).jpeg({ quality: 75 }).toBuffer();
  return { id: createHash('sha256').update(input).digest('hex'), image: new Uint8Array(image), thumbnail: new Uint8Array(thumbnail) };
}
