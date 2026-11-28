import { File } from "expo-file-system";
import { capture, discard } from "../utils/result.ts";

// Deletes a temporary file this app made. A file that is already gone or
// can't be deleted is left for the system to reclaim with the cache.
export function removeFile(uri: string) {
  discard(
    capture([Error], () => {
      const file = new File(uri);
      if (file.exists) file.delete();
    }),
    "Cache cleanup is best effort.",
  );
}
