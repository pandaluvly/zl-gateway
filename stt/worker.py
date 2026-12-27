"""Nghe tin thoại Zalo rồi ghi chữ về gateway (spec 2026-12-27 tin thoại thành chữ).

Tiến trình chính chỉ hỏi việc mỗi phút. Có việc thì mở một tiến trình con nạp model, nghe hết loạt rồi thoát, để trả lại
khoảng 3 GB RAM. Âm thanh chỉ nằm trong bộ nhớ, không ghi ra đĩa. Log không có chữ nghe được, không có key.
"""

from __future__ import annotations

import io
import json
import os
import re
import subprocess
import sys
import time
import urllib.error
import urllib.request
from pathlib import Path

ALIVE = Path("/tmp/alive")
MAX_AUDIO_BYTES = 30 * 1024 * 1024
MSG_ID = re.compile(r"\d{1,30}")
BATCH = 5
BATCH_TIMEOUT_S = 1200


def log(event: str, **fields: object) -> None:
    print(json.dumps({"event": event, **fields}), flush=True)


class Gateway:
    def __init__(self, base_url: str, key: str) -> None:
        self._base = base_url.rstrip("/")
        self._key = key

    def _call(self, method: str, path: str, body: dict[str, str] | None = None, limit: int = 1024 * 1024) -> bytes:
        request = urllib.request.Request(
            f"{self._base}/v1{path}",
            method=method,
            data=None if body is None else json.dumps(body).encode(),
            headers={"Authorization": f"Bearer {self._key}", "Content-Type": "application/json"},
        )
        with urllib.request.urlopen(request, timeout=60) as response:
            data = response.read(limit + 1)
        if len(data) > limit:
            raise ValueError("too_large")
        return data

    def pending(self) -> list[str]:
        rows = json.loads(self._call("GET", f"/transcripts/pending?limit={BATCH}"))["data"]
        return [row["msg_id"] for row in rows if MSG_ID.fullmatch(row["msg_id"])]

    def audio(self, msg_id: str) -> bytes:
        return self._call("GET", f"/messages/{msg_id}/file", limit=MAX_AUDIO_BYTES)

    def save(self, msg_id: str, body: dict[str, str]) -> None:
        try:
            self._call("PUT", f"/messages/{msg_id}/transcript", body)
        except urllib.error.HTTPError as error:
            # Tin vừa bị thu hồi: không còn gì để ghi.
            if error.code != 404:
                raise


def load_model():  # noqa: ANN201 - kiểu của thư viện nặng, chỉ nạp ở tiến trình con
    from faster_whisper import WhisperModel

    return WhisperModel(os.environ.get("STT_MODEL_DIR", "/models"), device="cpu", compute_type="int8", cpu_threads=int(os.environ.get("STT_CPU_THREADS", "4")))


def transcribe(model, audio: bytes) -> str:  # noqa: ANN001
    segments, _ = model.transcribe(io.BytesIO(audio), language=os.environ.get("STT_LANGUAGE", "vi"), beam_size=5, vad_filter=True, condition_on_previous_text=False)
    return " ".join(segment.text.strip() for segment in segments).strip()[:20_000]


def run_batch(gateway: Gateway, ids: list[str], model_factory=load_model) -> None:  # noqa: ANN001
    """Tiến trình con. In `ok <mã>` sau mỗi tin đã ghi kết quả, để tiến trình chính biết tin nào làm nó chết."""
    model = model_factory()
    for msg_id in ids:
        started = time.monotonic()
        try:
            audio = gateway.audio(msg_id)
        except (OSError, ValueError):
            gateway.save(msg_id, {"error": "download_failed"})
            print(f"ok {msg_id}", flush=True)
            continue
        try:
            body = {"text": transcribe(model, audio)}
        except Exception:  # noqa: BLE001 - file hỏng ném đủ loại lỗi; chỉ ghi mã, không ghi chi tiết
            body = {"error": "transcribe_failed"}
        gateway.save(msg_id, body)
        print(f"ok {msg_id}", flush=True)
        print(json.dumps({"event": "voice", "result": body.get("error", "ok"), "seconds": round(time.monotonic() - started, 1)}), file=sys.stderr, flush=True)


def free_mb(meminfo: str) -> int:
    match = re.search(r"^MemAvailable:\s+(\d+) kB$", meminfo, re.M)
    return int(match.group(1)) // 1024 if match else 0


def spawn(ids: list[str]) -> str:
    """Trả phần đã in ra stdout, kể cả khi tiến trình con chết hay quá giờ."""
    try:
        done = subprocess.run([sys.executable, __file__, "--batch", *ids], stdout=subprocess.PIPE, timeout=BATCH_TIMEOUT_S, text=True, check=False)
        return done.stdout
    except subprocess.TimeoutExpired as error:
        out = error.stdout or b""
        return out.decode() if isinstance(out, bytes) else out


def tick(gateway: Gateway, *, min_free_mb: int, read_meminfo=lambda: Path("/proc/meminfo").read_text(), run=spawn) -> str:  # noqa: ANN001
    ids = gateway.pending()
    if not ids:
        return "idle"
    free = free_mb(read_meminfo())
    if free < min_free_mb:
        log("waiting_for_memory", free_mb=free, pending=len(ids))
        return "no_memory"
    finished = {line[3:] for line in run(ids).splitlines() if line.startswith("ok ")}
    left = [msg_id for msg_id in ids if msg_id not in finished]
    if left:
        # Tin đầu chưa xong là tin đang nghe lúc chết: tính một lần hỏng, không thì nó chặn mãi các tin sau.
        gateway.save(left[0], {"error": "worker_crashed"})
        log("batch_incomplete", done=len(finished), left=len(left))
        return "incomplete"
    log("batch_done", done=len(finished))
    return "done"


def main() -> None:
    gateway = Gateway(os.environ["GATEWAY_URL"], os.environ["STT_GATEWAY_API_KEY"])
    if sys.argv[1:2] == ["--batch"]:
        run_batch(gateway, sys.argv[2:])
        return
    min_free = int(os.environ.get("STT_MIN_FREE_MB", "4000"))
    while True:
        try:
            tick(gateway, min_free_mb=min_free)
            ALIVE.touch()
        except Exception as error:  # noqa: BLE001 - mạng hay gateway lỗi thì lượt sau thử lại; không log địa chỉ hay key
            log("tick_failed", error=type(error).__name__, status=getattr(error, "code", None))
        time.sleep(60)


if __name__ == "__main__":
    main()
