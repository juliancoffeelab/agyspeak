"""Microphone capture into saved recordings."""

from __future__ import annotations

import threading
import time
from dataclasses import dataclass
from pathlib import Path

import numpy as np
import sounddevice as sd
import soundfile as sf

from agyspeak.result import Err, Ok, Result

SAMPLE_RATE = 16_000
CHANNELS = 1
RECORDINGS_DIR = Path.home() / ".cache" / "agyspeak" / "recordings"


@dataclass(frozen=True)
class MicrophoneFailed:
    message: str
    cause: Exception | None


class Recorder:
    """Records from one input device until `stop()` is called; one per run,
    since a recording can't start before the last one released the device."""

    def __init__(self, device: int | None):
        self.device = device
        self.sample_rate = SAMPLE_RATE
        self.rms = 0.0
        self._chunks: list[np.ndarray] = []
        self._lock = threading.Lock()
        self._stream: sd.InputStream | None = None
        self._started_at = 0.0
        # The previous recording's device release.
        self._releasing: threading.Thread | None = None

    def _callback(self, indata, frames, time_info, status) -> None:  # noqa: ANN001
        block = indata[:, 0].copy()
        with self._lock:
            self._chunks.append(block)
            self.rms = float(np.sqrt(np.mean(block**2))) if len(block) else 0.0

    def start(self) -> Result[None, MicrophoneFailed]:
        if self._releasing is not None and self._releasing.is_alive():
            return Err(MicrophoneFailed(
                "the microphone never stopped after the last recording; restart agyspeak", None,
            ))
        with self._lock:
            self._chunks = []
            self.rms = 0.0
        try:
            self._stream = sd.InputStream(
                samplerate=self.sample_rate,
                channels=CHANNELS,
                dtype="float32",
                device=self.device,
                blocksize=int(self.sample_rate * 0.05),
                callback=self._callback,
            )
            self._stream.start()
        except (sd.PortAudioError, ValueError) as exc:  # a missing, busy or mismatched device
            return Err(MicrophoneFailed(f"Could not open microphone: {exc}", exc))
        self._started_at = time.monotonic()
        return Ok(None)

    @property
    def elapsed(self) -> float:
        return time.monotonic() - self._started_at if self._started_at else 0.0

    def stop(self) -> np.ndarray:
        """Return what was recorded. The device is released behind it: CoreAudio
        can deadlock stopping a stream, and the recording doesn't depend on that."""
        with self._lock:
            recorded = np.concatenate(self._chunks) if self._chunks else np.zeros(0, dtype="float32")
        stream, self._stream = self._stream, None
        if stream is not None:
            def release() -> None:
                stream.stop()
                stream.close()

            self._releasing = threading.Thread(target=release, daemon=True)
            self._releasing.start()
        return recorded

    def save(self, audio: np.ndarray) -> Path:
        RECORDINGS_DIR.mkdir(parents=True, exist_ok=True)
        stamp = time.strftime("%Y%m%d-%H%M%S")
        path = RECORDINGS_DIR / f"clip_{stamp}.wav"
        sf.write(path, audio, self.sample_rate, subtype="PCM_16")
        latest = RECORDINGS_DIR / "latest.wav"
        if latest.is_symlink() or latest.exists():
            latest.unlink()
        latest.symlink_to(path.name)
        return path


def list_input_devices() -> list[tuple[int, str]]:
    devices = sd.query_devices()
    return [(i, d["name"]) for i, d in enumerate(devices) if d["max_input_channels"] > 0]
