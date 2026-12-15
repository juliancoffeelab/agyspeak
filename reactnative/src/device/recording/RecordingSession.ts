import type { AudioArbiter, AudioClaim } from "../audio.ts";
import { present } from "../../utils/invariant.ts";
import { capture, captureAsync, discard } from "../../utils/result.ts";
import { serial } from "../../utils/serial.ts";

export type RecordingClip = {
  uri: string;
  format: string;
  durationMillis?: number;
  levels?: number[];
};
export type RecordingState = {
  phase: "idle" | "preparing" | "recording";
  durationMillis: number;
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
// Takes a finished clip, its file included, which is the taker's from
// then on. It is given as a recording is begun, so the clip goes where it
// was begun whatever the screen shows by the time it ends.
export type Keep = (clip: RecordingClip) => void;
const empty = (): RecordingState => ({
  phase: "idle",
  durationMillis: 0,
  levels: [],
});

const STOP_FAILED = "Couldn’t stop recording.";

// Own native operations and invalidate awaited work when the screen goes away.
// A recording that ends, by Send, its time limit or the screen going away, is
// handed over at once to what it was begun for: the session never holds a
// finished clip, only the person's discard ends a recording without one.
// The session holds the audio claim while preparing or recording. It leaves
// those phases only after native stop has settled, so a replaced session keeps
// ownership through its teardown, and a newer one waits for it before preparing.
export class RecordingSession {
  private state = empty();
  private readonly listeners = new Set<() => void>();
  private active = true;
  private generation = 0;
  private readonly work = serial();
  private claim: AudioClaim | null = null;
  // The recording is being ended, so a recorder found stopped didn't stop
  // by itself.
  private ending = false;
  // Takes the recording being made, once it ends.
  private keep: Keep | null = null;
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
  // Runs `action` after the work before it, whatever that threw; what it
  // throws is told as `failure`.
  private queue(failure: string, action: () => Promise<boolean>) {
    return this.work.run(action).then((done) => {
      if (done.ok) return done.value;
      this.publish(empty());
      this.port.failed(failure, done.error);
      return false;
    });
  }
  private current(ticket: number) {
    return this.active && ticket === this.generation;
  }

  setActive(active: boolean) {
    this.active = active;
    if (!active) {
      this.generation++;
      void this.finish();
    }
  }

  start(seconds: number, keep: Keep) {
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
        this.keep = keep;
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
        durationMillis: Math.max(
          this.state.durationMillis,
          status.durationMillis,
        ),
        levels:
          status.metering === undefined
            ? this.state.levels
            : [...this.state.levels, Math.pow(10, status.metering / 40)],
      });
      if (!status.isRecording && !this.ending) {
        this.ending = true;
        // Stopped while the screen is away, it was the app that stopped it.
        if (this.active) this.port.stoppedAtLimit();
        void this.finish();
      }
    });
    if (!sampled.ok) {
      this.setActive(false);
      this.port.failed("Recording was interrupted.", sampled.error);
    }
  }

  // Stops the recording being made: its clip, null when none is. A stop that
  // fails is told and doesn't cost the recording: the recorder may have
  // stopped all the same, and an empty file is refused by what takes it.
  private async endCapture(): Promise<RecordingClip | null> {
    if (this.state.phase !== "recording") return null;
    this.ending = true;
    const { durationMillis, levels } = this.state;
    // Stopping a recorder that stopped by itself does nothing to it.
    const stopped = await captureAsync([Error], () => this.port.stop());
    const uri = this.port.uri();
    this.publish(empty());
    if (uri === null || uri === "") {
      if (!stopped.ok) throw stopped.error;
      throw new Error("No recording was saved. Please try again.");
    }
    if (!stopped.ok) this.port.failed(STOP_FAILED, stopped.error);
    return { uri, format: "m4a", durationMillis, levels };
  }

  // Ends the recording being made and hands its clip over; whether one was.
  finish() {
    return this.queue(STOP_FAILED, async () => {
      const clip = await this.endCapture();
      if (clip === null) return false;
      present(this.keep, "A recording is begun with what takes it.")(clip);
      return true;
    });
  }

  // Hands over the clip `select` gives; whether one was.
  pick(select: () => Promise<RecordingClip | null>, keep: Keep) {
    const ticket = this.generation;
    return this.queue("Couldn’t attach the audio file.", async () => {
      if (!this.current(ticket) || this.state.phase !== "idle") return false;
      this.publish({ phase: "preparing" });
      const clip = await select();
      this.publish(empty());
      if (clip === null) return false;
      keep(clip);
      return true;
    });
  }

  // Ends the recording being made without keeping it, as the person
  // discards it.
  discard() {
    this.generation++;
    return this.queue(STOP_FAILED, async () => {
      const clip = await this.endCapture();
      if (clip !== null) this.port.remove(clip.uri);
      return true;
    });
  }
}
