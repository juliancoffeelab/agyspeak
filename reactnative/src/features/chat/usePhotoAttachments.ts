import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import * as ImagePicker from "expo-image-picker";
import { ImageManipulator, SaveFormat } from "expo-image-manipulator";
import { File } from "expo-file-system";
import {
  encodedLength,
  megabytes,
  MAX_PHOTOS,
  MAX_PHOTO_BYTES,
} from "../../providers/openrouter/transport";
import type { CameraCapturedPicture } from "expo-camera";
import type { PhotoInput } from "./storage/contracts";
import type { EditFailure, PersistentDraft } from "./runtime/PersistentDraft";
import { removeFile } from "../../device/files";
import { err, ok, type Result } from "../../utils/result";
import { showToast } from "../../ui/notice/Toast";

// A draft edit's outcome, told: a storage failure as `failure`, with its
// error. Whether the edit was made.
export function edited(
  result: Result<void, EditFailure>,
  failure: string,
): boolean {
  if (result.ok) return true;
  const refused = result.error;
  switch (refused.kind) {
    case "storage":
      showToast({ kind: "failure", message: failure, cause: refused.cause });
      return false;
    case "sending":
      // The composer is locked while a message is sent: not reached from it.
      return false;
    default:
      return refused satisfies never;
  }
}

const AWAY = "Return to the chat to attach your photo.";
const ATTACH_FAILED = "Couldn’t attach the photos.";

function note(text: string) {
  showToast({ kind: "note", text });
}

export function usePhotoAttachments(active: boolean, draft: PersistentDraft) {
  const photos = useSyncExternalStore(draft.subscribe, draft.getPhotos);
  const [cameraOpen, setCameraOpen] = useState(false);
  const [picking, setPicking] = useState(false);
  const ownedRef = useRef(new Set<string>());
  const activeRef = useRef(false);
  const mountedRef = useRef(false);
  const lockedRef = useRef(false);
  useEffect(() => {
    activeRef.current = active;
    return () => {
      activeRef.current = false;
    };
  }, [active]);
  useEffect(() => {
    mountedRef.current = true;
    const files = ownedRef.current;
    return () => {
      mountedRef.current = false;
      for (const uri of files) removeFile(uri);
      files.clear();
    };
  }, []);

  function release(uri: string) {
    ownedRef.current.delete(uri);
    removeFile(uri);
  }
  // The photo as the draft takes it, or why it can't be attached.
  async function normalize(
    asset: Pick<ImagePicker.ImagePickerAsset, "uri" | "width" | "height">,
  ): Promise<Result<PhotoInput, string>> {
    const context = ImageManipulator.manipulate(asset.uri, {
      maxWidth: 2048,
      maxHeight: 2048,
    });
    // Preserve aspect ratio and avoid upscaling; JPEG normalizes HEIC and orientation.
    if (Math.max(asset.width, asset.height) > 2048)
      context.resize(
        asset.width >= asset.height ? { width: 2048 } : { height: 2048 },
      );
    const image = await context.renderAsync();
    let uri: string | undefined;
    try {
      const full = await image.saveAsync({
        format: SaveFormat.JPEG,
        compress: 0.85,
      });
      uri = full.uri;
      ownedRef.current.add(uri);
      if (new File(uri).size > MAX_PHOTO_BYTES)
        return err(
          `Choose a smaller photo (under ${megabytes(MAX_PHOTO_BYTES)}).`,
        );
      const thumbContext = ImageManipulator.manipulate(image);
      thumbContext.resize(
        full.width >= full.height ? { width: 240 } : { height: 240 },
      );
      const thumbImage = await thumbContext.renderAsync();
      try {
        const thumbnail = await thumbImage.saveAsync({
          format: SaveFormat.JPEG,
          compress: 0.7,
          base64: true,
        });
        removeFile(thumbnail.uri);
        if (thumbnail.base64 === undefined || thumbnail.base64 === "")
          throw new Error("Couldn’t create a photo preview.");
        return ok({
          data: await new File(uri).base64(),
          width: full.width,
          height: full.height,
          thumbnail: thumbnail.base64,
        });
      } finally {
        thumbImage.release();
        thumbContext.release();
      }
    } finally {
      if (uri !== undefined) release(uri);
      image.release();
      context.release();
    }
  }
  async function pick(source: "camera" | "photos") {
    if (lockedRef.current || !activeRef.current) return;
    if (photos.length >= MAX_PHOTOS) {
      note(`You can attach up to ${MAX_PHOTOS} photos. Remove one first.`);
      return;
    }
    lockedRef.current = true;
    setPicking(true);
    const added: PhotoInput[] = [];
    try {
      if (source === "camera") {
        const permission = await ImagePicker.requestCameraPermissionsAsync();
        if (!permission.granted) {
          note(
            "Allow camera access to take a photo. You can change this in your device settings.",
          );
          return;
        }
        if (!activeRef.current) return;
        setCameraOpen(true);
        return;
      }
      const result = await ImagePicker.launchImageLibraryAsync({
        mediaTypes: ["images"],
        allowsMultipleSelection: true,
        selectionLimit: MAX_PHOTOS - photos.length,
        quality: 1,
      });
      if (result.canceled || !activeRef.current) return;
      for (const asset of result.assets.slice(0, MAX_PHOTOS - photos.length)) {
        const photo = await normalize(asset);
        if (!activeRef.current) return;
        if (!photo.ok) {
          note(photo.error);
          return;
        }
        added.push(photo.value);
      }
      if (
        photos.reduce((sum, photo) => sum + photo.encodedLength, 0) +
          added.reduce((sum, photo) => sum + photo.data.length, 0) >
        encodedLength(MAX_PHOTO_BYTES)
      ) {
        note(`Keep photos under ${megabytes(MAX_PHOTO_BYTES)} per message.`);
        return;
      }
      if (activeRef.current && !draft.suspended)
        edited(await draft.addPhotos(added), ATTACH_FAILED);
    } finally {
      lockedRef.current = false;
      if (mountedRef.current) setPicking(false);
    }
  }
  // Whether the photo taken was attached; why not is told.
  async function attachCamera(photo: CameraCapturedPicture) {
    if (!activeRef.current || draft.suspended) {
      note(AWAY);
      return false;
    }
    const input = await normalize(photo);
    if (!activeRef.current || draft.suspended) {
      note(AWAY);
      return false;
    }
    if (!input.ok) {
      note(input.error);
      return false;
    }
    return edited(await draft.addPhotos([input.value]), ATTACH_FAILED);
  }
  return {
    cameraOpen,
    closeCamera: () => setCameraOpen(false),
    attachCamera,
    photos,
    picking,
    pick,
    remove: async (key: string) => {
      edited(await draft.removePhoto(key), "Couldn’t remove the photo.");
    },
  };
}
