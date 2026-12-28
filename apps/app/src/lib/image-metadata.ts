/** Remove camera metadata from image bytes before they leave the device. */

const JPEG_SOI = 0xffd8;
const JPEG_SOS = 0xffda;
const JPEG_EOI = 0xffd9;

function hasAsciiPrefix(bytes: Uint8Array, offset: number, prefix: string): boolean {
  if (offset + prefix.length > bytes.length) return false;
  for (let index = 0; index < prefix.length; index += 1) {
    if (bytes[offset + index] !== prefix.charCodeAt(index)) return false;
  }
  return true;
}

function readUint16(bytes: Uint8Array, offset: number): number {
  return (bytes[offset] << 8) | bytes[offset + 1];
}

function concat(parts: Uint8Array[]): Uint8Array {
  const length = parts.reduce((sum, part) => sum + part.length, 0);
  const output = new Uint8Array(length);
  let offset = 0;
  for (const part of parts) {
    output.set(part, offset);
    offset += part.length;
  }
  return output;
}

/** True when a JPEG still carries EXIF, XMP, IPTC/APP13, or APP12 metadata segments. */
export function jpegHasExif(bytes: Uint8Array): boolean {
  if (bytes.length < 4 || readUint16(bytes, 0) !== JPEG_SOI) return false;
  let offset = 2;
  while (offset + 1 < bytes.length) {
    if (bytes[offset] !== 0xff) return false;
    if (bytes[offset + 1] === 0xff) {
      offset += 1;
      continue;
    }
    const marker = readUint16(bytes, offset);
    if (marker === JPEG_SOS || marker === JPEG_EOI) return false;
    if (offset + 4 > bytes.length) return true;
    const size = readUint16(bytes, offset + 2);
    if (size < 2 || offset + 2 + size > bytes.length) return true;
    if (marker === 0xffe1) {
      if (hasAsciiPrefix(bytes, offset + 4, 'Exif\0') ||
        hasAsciiPrefix(bytes, offset + 4, 'http://ns.adobe.com/xap/1.0/\0')) {
        return true;
      }
    }
    if (marker === 0xffed || marker === 0xffec) return true;
    offset += 2 + size;
  }
  return false;
}

/**
 * Drop EXIF/XMP/APP1, APP2 (non-ICC MPF thumbnails), APP12, APP13 (IPTC/Photoshop),
 * and comment segments from a JPEG. Malformed marker lengths fail closed.
 * Non-JPEG bytes are returned unchanged.
 */
export function stripJpegMetadata(bytes: Uint8Array): Uint8Array {
  if (bytes.length < 4 || readUint16(bytes, 0) !== JPEG_SOI) return bytes;
  const parts: Uint8Array[] = [bytes.subarray(0, 2)];
  let offset = 2;
  while (offset + 1 < bytes.length) {
    if (bytes[offset] !== 0xff) {
      parts.push(bytes.subarray(offset));
      break;
    }
    if (bytes[offset + 1] === 0xff) {
      offset += 1;
      continue;
    }
    if (offset + 2 > bytes.length) break;
    const marker = readUint16(bytes, offset);
    if (marker === JPEG_SOS || marker === JPEG_EOI) {
      parts.push(bytes.subarray(offset));
      break;
    }
    if (offset + 4 > bytes.length) throw new Error('Malformed JPEG metadata');
    const size = readUint16(bytes, offset + 2);
    if (size < 2 || offset + 2 + size > bytes.length) throw new Error('Malformed JPEG metadata');
    const dropApp2 = marker === 0xffe2 && !hasAsciiPrefix(bytes, offset + 4, 'ICC_PROFILE\0');
    const drop = marker === 0xffe1 || marker === 0xfffe || marker === 0xffed || marker === 0xffec || dropApp2;
    if (!drop) parts.push(bytes.subarray(offset, offset + 2 + size));
    offset += 2 + size;
  }
  return concat(parts);
}

/** Remove text and EXIF chunks from a PNG. Other chunks stay intact. */
export function stripPngMetadata(bytes: Uint8Array): Uint8Array {
  const signature = [137, 80, 78, 71, 13, 10, 26, 10];
  if (bytes.length < 8 || signature.some((value, index) => bytes[index] !== value)) return bytes;
  const parts: Uint8Array[] = [bytes.subarray(0, 8)];
  let offset = 8;
  const dropped = new Set(['eXIf', 'tEXt', 'zTXt', 'iTXt']);
  while (offset + 12 <= bytes.length) {
    const length = ((bytes[offset] << 24) | (bytes[offset + 1] << 16) | (bytes[offset + 2] << 8) | bytes[offset + 3]) >>> 0;
    const type = String.fromCharCode(bytes[offset + 4], bytes[offset + 5], bytes[offset + 6], bytes[offset + 7]);
    const chunkEnd = offset + 12 + length;
    if (chunkEnd > bytes.length) return bytes;
    if (!dropped.has(type)) parts.push(bytes.subarray(offset, chunkEnd));
    offset = chunkEnd;
    if (type === 'IEND') break;
  }
  return concat(parts);
}

export function stripImageMetadata(bytes: Uint8Array): Uint8Array {
  if (bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xd8) return stripJpegMetadata(bytes);
  if (bytes.length >= 8 && bytes[0] === 137 && bytes[1] === 80) return stripPngMetadata(bytes);
  return bytes;
}

/**
 * JPEG bytes ready to leave the device. EXIF and GPS live in APP1 and are
 * removed here, on the client, before upload. The server stores these bytes
 * as-is and does not see the original file.
 */
export function preparedChildPhotoBytes(bytes: Uint8Array): Uint8Array {
  let stripped: Uint8Array;
  try {
    stripped = stripJpegMetadata(bytes);
  } catch {
    throw new Error('This photo could not be prepared. Try another one.');
  }
  if (stripped.length < 4 || stripped[0] !== 0xff || stripped[1] !== 0xd8 || jpegHasExif(stripped)) {
    throw new Error('This photo could not be prepared. Try another one.');
  }
  return stripped;
}
