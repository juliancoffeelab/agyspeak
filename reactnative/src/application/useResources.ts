import { useCallback, useEffect, useState } from "react";
import type { QueryClient } from "@tanstack/react-query";
import {
  openResources,
  type AppResources,
  type CoreResources,
} from "./resources";
import { InvariantError, ONLY_ERRORS } from "../utils/invariant";

// Settings opens with `core`; the chat needs every resource. A failure keeps
// the original error, with its stack and causes, for display.
export type Startup =
  | { status: "opening"; core: CoreResources | null }
  | { status: "ready"; core: CoreResources; resources: AppResources }
  | { status: "failed"; error: Error };

const OPENING_STARTUP: Startup = { status: "opening", core: null };

// Resource scopes never overlap: each opening starts after the previous scope,
// including a late or failed opening, has been disposed.
let settled: Promise<unknown> = Promise.resolve();

// The single startup owner: retry by remounting the attempt, and disposal even
// when opening completes after unmount.
export function useResources(queryClient: QueryClient) {
  const [startup, setStartup] = useState<Startup>(OPENING_STARTUP);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let mounted = true;
    const opened = settled.then(() =>
      openResources(queryClient, (core) => {
        if (mounted) setStartup({ status: "opening", core });
      }),
    );
    opened.then(
      ({ resources }) => {
        if (mounted)
          setStartup({
            status: "ready",
            core: {
              connection: resources.connection,
              preferences: resources.preferences,
            },
            resources,
          });
      },
      (error: unknown) => {
        console.error("Could not open app data", error);
        // Anything else thrown is a bug, and escapes, but fails startup
        // first, so it can be retried.
        if (mounted)
          setStartup({
            status: "failed",
            error:
              error instanceof Error
                ? error
                : new InvariantError(ONLY_ERRORS, { cause: error }),
          });
        if (!(error instanceof Error)) throw error;
      },
    );
    return () => {
      mounted = false;
      // The disposed resources never show again, including when the effect
      // restarts under Fast Refresh.
      setStartup(OPENING_STARTUP);
      settled = opened
        .then(
          (scope) => scope.dispose(),
          () => undefined,
        )
        .catch((cause: unknown) => {
          console.error("Could not close app resources", cause);
        });
    };
  }, [queryClient, attempt]);
  const retry = useCallback(() => setAttempt((value) => value + 1), []);
  return { startup, retry };
}
