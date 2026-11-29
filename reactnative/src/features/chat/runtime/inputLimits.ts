import {
  encodedLength,
  megabytes,
  MAX_PHOTOS,
  MAX_PHOTO_BYTES,
  validatePhotoPayloads,
} from "../../../providers/openrouter/transport.ts";
import type { PhotoAttachment, PhotoInput } from "../storage/contracts";

// Photos attached to a draft also need the preview data chat stores beside them.
export function validatePhotos(photos: PhotoInput[]) {
  validatePhotoPayloads(photos);
  for (const photo of photos)
    if (
      !photo.thumbnail ||
      !Number.isFinite(photo.width) ||
      !Number.isFinite(photo.height) ||
      photo.width <= 0 ||
      photo.height <= 0
    )
      throw new Error("Couldn’t read that photo. Choose it again.");
}

// Why a message can't take the draft's `photos`, as saved, or null.
export function photosIssue(photos: readonly PhotoAttachment[]): string | null {
  return photos.length > MAX_PHOTOS ||
    photos.reduce((sum, photo) => sum + photo.encodedLength, 0) >
      encodedLength(MAX_PHOTO_BYTES)
    ? `Choose up to ${MAX_PHOTOS} photos under ${megabytes(MAX_PHOTO_BYTES)} combined.`
    : null;
}
