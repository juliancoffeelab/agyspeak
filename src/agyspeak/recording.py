"""Recording a mic clip in the terminal until Enter is pressed."""

from __future__ import annotations

import os
import select
import sys
from pathlib import Path

import numpy as np
from rich.live import Live
from rich.text import Text

from agyspeak.audio import Recorder
from agyspeak.render import console, display_path, show_error
from agyspeak.result import Err

LEVEL_WIDTH = 30


def level_bar(rms: float) -> str:
    """Render an ASCII VU bar from an RMS level in [0, 1]."""
    # Roughly perceptual: -50 dBFS .. 0 dBFS mapped onto the bar.
    db = 20 * np.log10(max(rms, 1e-6))
    frac = min(max((db + 50) / 50, 0.0), 1.0)
    filled = int(frac * LEVEL_WIDTH)
    return "█" * filled + "░" * (LEVEL_WIDTH - filled)


def recording_input(fd: int, timeout: float) -> str | None:
    """Return stop/cancel for terminal input without assuming cooked line mode."""
    ready, _, _ = select.select([fd], [], [], timeout)
    if not ready:
        return None
    data = os.read(fd, 1024)
    if not data or b"\x03" in data:
        return "cancel"
    if b"\r" in data or b"\n" in data:
        return "stop"
    return None


def record(rec: Recorder) -> Path | None:
    """Record until Enter is pressed. Returns the saved path, or None if cancelled/empty."""
    match rec.start():
        case Err(failed):
            show_error(failed)
            return None

    cancelled = False
    try:
        input_fd = sys.stdin.fileno()
        with Live(console=console, refresh_per_second=15, transient=True) as live:
            while True:
                bar = level_bar(rec.rms)
                live.update(
                    Text.assemble(
                        ("● REC ", "bold red"),
                        (f"{rec.elapsed:5.1f}s  ", "bold"),
                        (bar, "green"),
                        ("   Enter to stop, ctrl+c to cancel", "dim"),
                    )
                )
                action = recording_input(input_fd, 0.05)
                if action == "stop":
                    break
                if action == "cancel":
                    cancelled = True
                    break
    except KeyboardInterrupt:
        cancelled = True
    finally:
        samples = rec.stop()
    if cancelled:
        console.print("[dim]recording cancelled[/dim]")
        return None
    if len(samples) < rec.sample_rate // 10:
        console.print("[yellow]recording too short, discarded[/yellow]")
        return None
    path = rec.save(samples)
    secs = len(samples) / rec.sample_rate
    console.print(f"[dim]saved {secs:.1f}s → {display_path(path)}[/dim]")
    return path
