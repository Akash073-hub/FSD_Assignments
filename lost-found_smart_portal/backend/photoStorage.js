// Item-photo storage. Binary photos live in object storage (S3-compatible: AWS S3,
// Cloudflare R2, MinIO, Backblaze B2, DigitalOcean Spaces, GCS interop) or on local
// disk for development. MongoDB keeps only small metadata ({ key, contentType, name, size }).
import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { DeleteObjectCommand, GetObjectCommand, PutObjectCommand, S3Client } from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";

export const PHOTO_TYPES = { "image/jpeg": "jpg", "image/png": "png", "image/webp": "webp" };
export const MAX_PHOTOS = Number(process.env.PHOTO_MAX_COUNT || 4);
export const MAX_PHOTO_BYTES = Number(process.env.PHOTO_MAX_MB || 8) * 1024 * 1024;
const KEY_PATTERN = /^items\/\d{4}\/\d{2}\/[0-9a-f-]{36}\.(jpg|png|webp)$/;
const SIGNED_URL_SECONDS = Number(process.env.PHOTO_URL_TTL_SECONDS || 3600);

export const isPhotoKey = (key) => typeof key === "string" && KEY_PATTERN.test(key);

/** Checks magic bytes so the stored bytes really match the declared image type. */
export function matchesSignature(bytes, contentType) {
  if (!Buffer.isBuffer(bytes) || bytes.length < 12) return false;
  if (contentType === "image/jpeg") return bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
  if (contentType === "image/png") return bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
  if (contentType === "image/webp") return bytes.toString("ascii", 0, 4) === "RIFF" && bytes.toString("ascii", 8, 12) === "WEBP";
  return false;
}

export function newPhotoKey(contentType, now = new Date()) {
  const month = String(now.getUTCMonth() + 1).padStart(2, "0");
  return `items/${now.getUTCFullYear()}/${month}/${crypto.randomUUID()}.${PHOTO_TYPES[contentType]}`;
}

function createS3Driver() {
  const bucket = process.env.S3_BUCKET;
  if (!bucket) throw new Error("PHOTO_STORAGE=s3 requires S3_BUCKET.");
  const client = new S3Client({
    region: process.env.S3_REGION || "auto",
    ...(process.env.S3_ENDPOINT ? { endpoint: process.env.S3_ENDPOINT } : {}),
    forcePathStyle: process.env.S3_FORCE_PATH_STYLE === "true",
    ...(process.env.S3_ACCESS_KEY_ID ? { credentials: { accessKeyId: process.env.S3_ACCESS_KEY_ID, secretAccessKey: process.env.S3_SECRET_ACCESS_KEY || "" } } : {}),
  });
  const publicBase = (process.env.PHOTO_PUBLIC_BASE_URL || "").replace(/\/+$/, "");
  return {
    name: "s3",
    async put(key, bytes, contentType) {
      await client.send(new PutObjectCommand({ Bucket: bucket, Key: key, Body: bytes, ContentType: contentType, CacheControl: "public, max-age=31536000, immutable" }));
    },
    async remove(key) { await client.send(new DeleteObjectCommand({ Bucket: bucket, Key: key })); },
    // Public bucket/CDN: link directly. Private bucket: API redirects to a short-lived signed URL.
    publicUrl(key) { return publicBase ? `${publicBase}/${key}` : null; },
    async signedUrl(key) { return getSignedUrl(client, new GetObjectCommand({ Bucket: bucket, Key: key }), { expiresIn: SIGNED_URL_SECONDS }); },
  };
}

function createLocalDriver() {
  const backendDir = path.dirname(fileURLToPath(import.meta.url));
  const root = path.resolve(process.env.PHOTO_LOCAL_DIR || path.join(backendDir, "uploads"));
  const resolve = (key) => {
    if (!isPhotoKey(key)) throw new Error("Invalid photo key.");
    const target = path.resolve(root, key);
    if (!target.startsWith(root + path.sep)) throw new Error("Invalid photo key.");
    return target;
  };
  return {
    name: "local",
    root,
    async put(key, bytes) { const target = resolve(key); await fsp.mkdir(path.dirname(target), { recursive: true }); await fsp.writeFile(target, bytes, { flag: "wx" }); },
    async remove(key) { await fsp.rm(resolve(key), { force: true }); },
    publicUrl() { return null; },
    async signedUrl() { return null; },
    async stream(key) { const target = resolve(key); await fsp.access(target); return fs.createReadStream(target); },
  };
}

const driverName = (process.env.PHOTO_STORAGE || (process.env.S3_BUCKET ? "s3" : "local")).toLowerCase();
if (!["s3", "local"].includes(driverName)) throw new Error(`Unknown PHOTO_STORAGE "${driverName}". Use "s3" or "local".`);
if (process.env.NODE_ENV === "production" && driverName === "local" && process.env.ALLOW_LOCAL_PHOTO_STORAGE !== "true") {
  throw new Error("Production photo storage must use object storage. Set PHOTO_STORAGE=s3 with S3_BUCKET (or ALLOW_LOCAL_PHOTO_STORAGE=true for a single persistent server).");
}
export const storage = driverName === "s3" ? createS3Driver() : createLocalDriver();

/** Validates and uploads photos. Each input is { bytes: Buffer, contentType, name }. */
export async function savePhotos(inputs, cleanName) {
  if (inputs.length > MAX_PHOTOS) return { error: `Upload no more than ${MAX_PHOTOS} item photos.` };
  for (const input of inputs) {
    if (!PHOTO_TYPES[input.contentType]) return { error: "Photos must be JPEG, PNG, or WebP images." };
    if (input.bytes.length > MAX_PHOTO_BYTES) return { error: `Each photo must be smaller than ${MAX_PHOTO_BYTES / 1024 / 1024} MB.` };
    if (!matchesSignature(input.bytes, input.contentType)) return { error: "The photo content does not match its image type." };
  }
  const saved = [];
  try {
    for (const input of inputs) {
      const key = newPhotoKey(input.contentType);
      await storage.put(key, input.bytes, input.contentType);
      saved.push({ key, contentType: input.contentType, name: cleanName(input.name) || "item-photo", size: input.bytes.length });
    }
  } catch (error) {
    await removePhotos(saved);
    throw error;
  }
  return { value: saved };
}

export async function removePhotos(photos) {
  await Promise.allSettled((photos || []).filter((photo) => photo?.key).map((photo) => storage.remove(photo.key)));
}

/** Parses a legacy `data:image/...;base64,` URL into bytes, or returns null. */
export function decodeDataUrl(dataUrl, contentType) {
  const prefix = `data:${contentType};base64,`;
  if (typeof dataUrl !== "string" || !dataUrl.startsWith(prefix)) return null;
  const base64 = dataUrl.slice(prefix.length);
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(base64)) return null;
  return Buffer.from(base64, "base64");
}

/** Adds a browser-usable `url` to stored photo metadata. */
export function photoUrl(photo, apiBase) {
  if (photo?.key) return storage.publicUrl(photo.key) || `${apiBase}/api/photos/${photo.key}`;
  return photo?.dataUrl || null; // legacy record not yet migrated
}
