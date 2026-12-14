"""Compare Antigravity ACP Medium with the saved API eval: .venv/bin/python scripts/evaluate_recordings_cli.py PATH"""

import argparse
import ast
from concurrent.futures import ThreadPoolExecutor, as_completed
import json
from pathlib import Path
import shutil
import tempfile

from agyspeak import speech
from agyspeak.providers.antigravity import AgyClient, resolve_binary
from agyspeak.result import Err, Ok
from agyspeak.providers.contract import Conversation, McpServer, Selection


def _client(turn_timeout: float) -> AgyClient:
    """A one-off client with no preamble. Its speech tools have no harness to
    reach, so they fail if the model calls them."""
    command, args, env = speech.mcp_launch(Path(tempfile.gettempdir()) / "agyspeak-no-speech.sock")
    match resolve_binary(None):
        case Err(missing):
            raise SystemExit(missing.message)
        case Ok(binary):
            pass
    return AgyClient(
        binary=binary, speech_tools=McpServer(speech.MCP_SERVER, command, tuple(args), env),
        preamble=None, yolo=False, turn_timeout=turn_timeout, on_force_stop=None,
    )


def _send(client: AgyClient, prompt: str, audio: Path | None):
    """The turn, or its failure's cause raised."""
    return client.send(
        Conversation(Selection(client.name, None, None), None, False), prompt, audio,
        on_event=lambda event: None, on_permission=lambda call: False,
    ).map_err(lambda failed: failed.cause).or_raise()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("report", type=Path, help="JSON report from evaluate_recordings.py; results are appended")
    report_path = parser.parse_args().report
    report = json.loads(report_path.read_text())
    source = ast.parse(Path(__file__).with_name("evaluate_recordings.py").read_text())
    tasks = next(ast.literal_eval(node.value) for node in source.body
                 if isinstance(node, ast.Assign) and any(isinstance(t, ast.Name) and t.id == "TASKS" for t in node.targets))
    jobs = [(case, 1) for case in report["selected"]]
    jobs += [(case, repeat) for case in report["selected"] if case["slug"] in {"th-normal", "garden-first"}
             for repeat in (2, 3)]
    # Native file tools expose filenames to the model. Hide intended labels.
    anonymous = Path(tempfile.mkdtemp(prefix="agyspeak-listening-"))
    audio_paths = {}
    for number, case in enumerate(report["selected"], 1):
        path = anonymous / f"clip-{number:02d}.wav"
        shutil.copyfile(case["path"], path)
        audio_paths[case["slug"]] = path

    def run(case, repeat):
        prompt = ("Listen to the audio. Transcribe exactly what is spoken, preserving mistakes and false starts; "
                  "use [unclear] for unintelligible words. " + tasks[case["task"]] +
                  " Give brief acoustic evidence for the observation; do not invent details. "
                  "If the target word is absent or unintelligible, answer unclear. "
                  "Return only a JSON object with three string fields: transcript, observation, evidence.")
        result = dict(slug=case["slug"], route="Antigravity ACP", repeat=repeat)
        try:
            with _client(90) as client:
                turn = _send(client, prompt, audio_paths[case["slug"]])
                text = turn.response.strip()
                if text.startswith("```"):
                    text = "\n".join(text.splitlines()[1:-1])
                result.update(model=turn.conversation.selection.model, effort=turn.conversation.selection.effort)
                result.update(answer=json.loads(text), total_seconds=turn.duration,
                              status=turn.status, log=str(turn.log_path))
        except Exception as exc:
            result["error"] = type(exc).__name__
        return result

    with ThreadPoolExecutor(max_workers=2) as pool:
        futures = [pool.submit(run, case, repeat) for case, repeat in jobs]
        for number, future in enumerate(as_completed(futures), 1):
            result = future.result()
            report["results"].append(result)
            report_path.write_text(json.dumps(report, indent=2, ensure_ascii=False))
            print(f"{number}/{len(jobs)} {result['slug']} r{result['repeat']}: "
                  f"{result.get('answer', {}).get('observation', result.get('error'))}", flush=True)
    print(f"Results: {report_path}", flush=True)


if __name__ == "__main__":
    main()
