// Moves legacy base64 photos (images[].dataUrl) out of MongoDB into the configured
// photo storage, leaving only { key, contentType, name, size } on each item.
// Usage: node scripts/migrate-photos.js [--dry-run]
import "dotenv/config";
import mongoose from "mongoose";
import { decodeDataUrl, matchesSignature, newPhotoKey, removePhotos, storage } from "../photoStorage.js";

const dryRun = process.argv.includes("--dry-run");
if (!process.env.MONGODB_URI) { console.error("Set MONGODB_URI to migrate photos."); process.exit(1); }

await mongoose.connect(process.env.MONGODB_URI, { serverSelectionTimeoutMS: 5000 });
const items = mongoose.connection.collection("items");
const cursor = items.find({ "images.dataUrl": { $exists: true } }, { projection: { registryId: 1, images: 1 } });
let migratedItems = 0, migratedPhotos = 0, skipped = 0, bytesMoved = 0;

console.log(`Migrating legacy photos to "${storage.name}" storage${dryRun ? " (dry run)" : ""}...`);
for await (const item of cursor) {
  const uploaded = [];
  const images = [];
  try {
    for (const image of item.images || []) {
      if (!image?.dataUrl) { images.push(image); continue; }
      const bytes = decodeDataUrl(image.dataUrl, image.contentType);
      if (!bytes || !matchesSignature(bytes, image.contentType)) { skipped += 1; console.warn(`  ${item.registryId}: dropping an invalid legacy photo`); continue; }
      const key = newPhotoKey(image.contentType, item._id.getTimestamp());
      if (!dryRun) { await storage.put(key, bytes, image.contentType); uploaded.push({ key }); }
      images.push({ key, contentType: image.contentType, name: image.name || "item-photo", size: bytes.length });
      migratedPhotos += 1; bytesMoved += bytes.length;
    }
    // Only replace the array if it still holds the dataUrls we read, so concurrent edits are not lost.
    if (!dryRun) {
      const result = await items.updateOne({ _id: item._id, images: item.images }, { $set: { images } });
      if (result.modifiedCount !== 1) throw new Error("item changed during migration; rerun the script");
    }
    migratedItems += 1;
    console.log(`  ${item.registryId}: ${images.length} photo(s) moved`);
  } catch (error) {
    await removePhotos(uploaded);
    console.error(`  ${item.registryId}: failed (${error.message})`);
    process.exitCode = 1;
  }
}

console.log(`Done. Items: ${migratedItems}, photos: ${migratedPhotos}, skipped: ${skipped}, data moved: ${(bytesMoved / 1024 / 1024).toFixed(2)} MB.`);
await mongoose.disconnect();
