import type { AudioArbiter, AudioClaim } from "../audio.ts";
import { present } from "../../utils/invariant.ts";
import { capture, captureAsync, discard } from "../../utils/result.ts";

export type RecordingClip = {
  uri: string;
  format: string;
  durationMillis?: number;
  levels?: number[];
};
export type RecordingState = {
  phase: "idle" | "preparing" | "recording" | "ready" | "sending";
  clip: RecordingClip | null;
  // Null when unknown, as a picked file's is.
  durationMillis: number | null;
  levels: number[];
};
export type RecordingPort = {
  permission: () => Promise<boolean>;
  prepare: () => Promise<void>;
  // Records until stopped or for this many seconds, whichever is first.
  record: (seconds: number) => void;
  stop: () => Promise<void>;
  status: () => {
    isRecording: boolean;
    durationMillis: number;
    metering?: number;
  };
  uri: () => string | null;
  remove: (uri: string) => void;
  // Shared by every session, including ones being replaced.
  audio: AudioArbiter;
  // What the session tells the person: a refusal, a failure with the error
  // behind it, and the recorder stopping by itself, at its time limit.
  refused: (reason: string) => void;
  failed: (message: string, cause: Error) => void;
  stoppedAtLimit: () => void;
};
type Submit = (clip: RecordingClip, signal: AbortSignal) => Promise<boolean>;
const empty = (): RecordingState => ({
  phase: "idle",
  clip: null,
  durationMillis: 0,
  levels: [],
});

// How long the recording being made is so far.
const recorded = (state: RecordingState) =>
  present(state.durationMillis, "A recording starts from empty, at 0.");

const STOP_FAILED = "Couldn’t stop recording.";

// Own native operations and invalidate awaited work when the screen goes away.
// The session holds the audio claim while preparing or recording. It leaves
// those phases only after native stop has settled, so a replaced session keeps
// ownership through its teardown, and a newer one waits for it before preparing.
export class RecordingSession {
  private state = empty();
  private readonly listeners = new Set<() => void>();
  private active = true;
  private generation = 0;
  private work: Promise<unknown> = Promise.resolve();
  private sending: AbortController | null = null;
  private claim: AudioClaim | null = null;
  // The recording is being ended, so a recorder found stopped didn't stop
  // by itself.
  private ending = false;
  private readonly port: RecordingPort;
  constructor(port: RecordingPort) {
    this.port = port;
  }

  getSnapshot = () => this.state;
  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };
  private publish(update: Partial<RecordingState>) {
    this.state = { ...this.state, ...update };
    const capturing =
      this.state.phase === "preparing" || this.state.phase === "recording";
    if (capturing && this.claim === null) this.claim = this.port.audio.claim();
    else if (!capturing && this.claim !== null) {
      this.port.audio.release(this.claim);
      this.claim = null;
    }
    this.listeners.forEach((listener) => listener());
  }
  // Runs `action` after the work before it; what it throws is told as
  // `failure`.
  private queue(failure: string, action: () => Promise<boolean>) {
    const task = captureAsync([Error], () => this.work.then(action)).then(
      (done) => {
        if (done.ok) return done.value;
        this.publish({ phase: this.state.clip !== null ? "ready" : "idle" });
        this.port.failed(failure, done.error);
        return false;
      },
    );
    // The next work runs whatever this one threw.
    // eslint-disable-next-line local/catch-clause -- A queue tail spelled otherwise, left as it is while the tails are discussed.
    this.work = task.catch(() => false);
    return task;
  }
  private current(ticket: number) {
    return this.active && ticket === this.generation;
  }

  setActive(active: boolean) {
    this.active = active;
    if (!active) {
      this.generation++;
      this.sending?.abort();
      void this.queue(STOP_FAILED, async () => {
        await this.finishCapture();
        return true;
      });
    }
  }

  start(seconds: number) {
    const ticket = this.generation;
    return this.queue("Couldn’t start recording.", async () => {
      if (!this.current(ticket) || this.state.phase !== "idle") return false;
      this.publish({ ...empty(), phase: "preparing" });
      if (!(await this.port.permission())) {
        this.publish(empty());
        this.port.refused(
          "Allow microphone access in Android settings to record a voice message.",
        );
        return false;
      }
      if (!this.current(ticket)) {
        this.publish(empty());
        return false;
      }
      await this.claim?.ready;
      if (!this.current(ticket)) {
        this.publish(empty());
        return false;
      }
      let started = false;
      try {
        await this.port.prepare();
        if (!this.current(ticket)) return false;
        this.port.record(seconds);
        started = true;
        this.ending = false;
        this.publish({ phase: "recording" });
        return true;
      } finally {
        if (!started) {
          // Preparation may finish after navigation or unmount. Never start it.
          discard(
            await captureAsync([Error], () => this.port.stop()),
            "Native lifetime may already have ended.",
          );
          const uri = this.port.uri();
          if (uri !== null && uri !== "") this.port.remove(uri);
          this.publish(empty());
        }
      }
    });
  }

  sample() {
    if (this.state.phase !== "recording") return;
    const sampled = capture([Error], () => {
      const status = this.port.status();
      this.publish({
        durationMillis: Math.max(recorded(this.state), status.durationMillis),
        levels:
          status.metering === undefined
            ? this.state.levels
            : [...this.state.levels, Math.pow(10, status.metering / 40)],
      });
      if (!status.isRecording && !this.ending) {
        this.ending = true;
        // Stopped while the screen is away, it was the app that stopped it.
        if (this.active) this.port.stoppedAtLimit();
        void this.queue(STOP_FAILED, async () => {
          await this.finishCapture();
          return true;
        });
      }
    });
    if (!sampled.ok) {
      this.setActive(false);
      this.port.failed("Recording was interrupted.", sampled.error);
    }
  }

  private async finishCapture() {
    if (this.state.phase !== "recording") return;
    this.ending = true;
    const status = this.port.status();
    const durationMillis = Math.max(
      recorded(this.state),
      status.durationMillis,
    );
    if (status.isRecording) await this.port.stop();
    const uri = this.port.uri();
    if (uri === null || uri === "")
      throw new Error("No recording was saved. Please try again.");
    this.publish({
      phase: "ready",
      durationMillis,
      clip: { uri, format: "m4a", durationMillis, levels: this.state.levels },
    });
  }

  pick(select: () => Promise<RecordingClip | null>) {
    const ticket = this.generation;
    return this.queue("Couldn’t attach the audio file.", async () => {
      if (!this.current(ticket) || this.state.phase !== "idle") return false;
      this.publish({ phase: "preparing" });
      const clip = await select();
      if (clip === null) {
        this.publish(empty());
        return false;
      }
      if (!this.current(ticket)) {
        this.port.remove(clip.uri);
        this.publish(empty());
        return false;
      }
      this.publish({
        phase: "ready",
        clip,
        durationMillis: clip.durationMillis ?? null,
        levels: clip.levels ?? [],
      });
      return true;
    });
  }

  send(submit: Submit) {
    const ticket = this.generation;
    return this.queue("Couldn’t save the recording.", async () => {
      if (!this.current(ticket)) return false;
      await this.finishCapture();
      const clip = this.state.clip;
      if (clip === null || !this.current(ticket)) return false;
      const abort = new AbortController();
      this.sending = abort;
      this.publish({ phase: "sending" });
      try {
        const accepted = await submit(clip, abort.signal);
        if (accepted) {
          this.publish(empty());
          discard(
            capture([Error], () => this.port.remove(clip.uri)),
            "Accepted turns own their durable audio.",
          );
        } else this.publish({ phase: "ready" });
        return accepted;
      } finally {
        this.sending = null;
      }
    });
  }

  discard() {
    this.generation++;
    this.sending?.abort();
    return this.queue(STOP_FAILED, async () => {
      await this.finishCapture();
      const uri = this.state.clip?.uri;
      if (uri !== undefined) this.port.remove(uri);
      this.publish(empty());
      return true;
    });
  }
}
