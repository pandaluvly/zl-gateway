"""Nghe tin thoại Zalo rồi ghi chữ về gateway (spec 2026-12-27 tin thoại thành chữ).

Tiến trình chính chỉ hỏi việc mỗi phút. Có việc thì mở một tiến trình con nạp model, nghe hết loạt rồi thoát, để trả lại
khoảng 3 GB RAM. Âm thanh chỉ nằm trong bộ nhớ, không ghi ra đĩa. Log không có chữ nghe được, không có key.
"""

from __future__ import annotations

import ctypes
import http.client
import io
import json
import os
import re
import signal
import subprocess
import sys
import threading
import time
import urllib.error
import urllib.request
from pathlib import Path

ALIVE = Path("/tmp/alive")
MAX_AUDIO_BYTES = 30 * 1024 * 1024
MSG_ID = re.compile(r"\d{1,30}")
BATCH = 5
MAX_SECONDS = 300
ITEM_TIMEOUT_S = 600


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

    def pending(self) -> list[tuple[str, int | None]]:
        rows = json.loads(self._call("GET", f"/transcripts/pending?limit={BATCH}"))["data"]
        return [(row["msg_id"], row.get("duration")) for row in rows if MSG_ID.fullmatch(row["msg_id"])]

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
    return " ".join(segment.text.strip() for segment in segments).strip()[:10_000]


def read_exactly(stream, size: int) -> bytes:  # noqa: ANN001
    data = b""
    while len(data) < size:
        chunk = stream.read(size - len(data))
        if not chunk:
            raise EOFError
        data += chunk
    return data


def listen(source, sink, model_factory=load_model) -> None:  # noqa: ANN001
    """Tiến trình con: đọc `<4 byte độ dài><âm thanh>`, trả một dòng JSON mỗi tin. Không có key, không gọi mạng."""
    model = model_factory()
    while header := source.read(4):
        audio = read_exactly(source, int.from_bytes(header, "big"))
        try:
            body = {"text": transcribe(model, audio)}
        except Exception:  # noqa: BLE001 - file hỏng ném đủ loại lỗi; chỉ trả mã, không trả chi tiết
            body = {"error": "transcribe_failed"}
        sink.write(json.dumps(body) + "\n")
        sink.flush()


def parse_answer(line: bytes) -> dict[str, str] | None:
    """Chỉ nhận đúng `{"text": …}` hay `{"error": …}`; thứ khác coi như tiến trình con đã hỏng."""
    try:
        body = json.loads(line)
    except ValueError:
        return None
    if isinstance(body, dict) and len(body) == 1 and isinstance(body.get("text", body.get("error")), str):
        return body
    return None


def hide_environment() -> None:
    """Tiến trình con cùng người dùng đọc được /proc/<cha>/environ, nơi có key. PR_SET_DUMPABLE = 0 chặn việc đó."""
    if sys.platform == "linux" and ctypes.CDLL(None, use_errno=True).prctl(4, 0, 0, 0, 0) != 0:
        raise OSError(ctypes.get_errno(), "prctl failed")


class Listener:
    """Giữ một tiến trình con cho cả loạt. Tin làm nó chết hay quá giờ chỉ hỏng tin đó; tin sau mở tiến trình mới."""

    def __init__(self, command: list[str] | None = None, timeout_s: float = ITEM_TIMEOUT_S) -> None:
        self._command = command or [sys.executable, __file__, "--listen"]
        self._timeout = timeout_s
        self._child: subprocess.Popen[bytes] | None = None

    def hear(self, audio: bytes) -> dict[str, str]:
        if self._child is not None and self._child.poll() is not None:
            # Chết lúc đang rảnh (hết RAM): không đổ lỗi cho tin sắp nghe.
            self.close()
        if self._child is None:
            # Âm thanh do người lạ gửi được giải mã ở đây: không đưa key của gateway vào môi trường.
            env = {name: value for name, value in os.environ.items() if name != "STT_GATEWAY_API_KEY"}
            self._child = subprocess.Popen(self._command, stdin=subprocess.PIPE, stdout=subprocess.PIPE, env=env)
        child = self._child
        assert child.stdin and child.stdout
        timer = threading.Timer(self._timeout, child.kill)
        timer.start()
        try:
            child.stdin.write(len(audio).to_bytes(4, "big") + audio)
            child.stdin.flush()
            line = child.stdout.readline()
        except OSError:
            line = b""
        finally:
            timer.cancel()
        body = parse_answer(line)
        if body is None:
            self.close()
            return {"error": "worker_crashed"}
        return body

    def close(self) -> None:
        child, self._child = self._child, None
        if child is None:
            return
        child.kill()
        child.wait()
        for pipe in (child.stdin, child.stdout):
            try:
                if pipe:
                    pipe.close()
            except OSError:
                pass


def free_mb(meminfo: str) -> int:
    match = re.search(r"^MemAvailable:\s+(\d+) kB$", meminfo, re.M)
    return int(match.group(1)) // 1024 if match else 0


def tick(gateway: Gateway, *, min_free_mb: int, read_meminfo=lambda: Path("/proc/meminfo").read_text(), listener_factory=Listener, alive=lambda: None) -> str:  # noqa: ANN001
    items = gateway.pending()
    if not items:
        return "idle"
    free = free_mb(read_meminfo())
    if free < min_free_mb:
        log("waiting_for_memory", free_mb=free, pending=len(items))
        return "no_memory"
    listener = listener_factory()
    try:
        for msg_id, duration in items:
            started = time.monotonic()
            if duration is not None and duration > MAX_SECONDS:
                body = {"error": "too_long"}
            else:
                try:
                    audio = gateway.audio(msg_id)
                except (OSError, ValueError, http.client.HTTPException):
                    body = {"error": "download_failed"}
                else:
                    body = listener.hear(audio)
            gateway.save(msg_id, body)
            alive()
            log("voice", result=body.get("error", "ok"), audio_s=duration, took_s=round(time.monotonic() - started, 1))
    finally:
        listener.close()
    return "done"


def main() -> None:
    if sys.argv[1:2] == ["--listen"]:
        listen(sys.stdin.buffer, sys.stdout)
        return
    # Là tiến trình số 1 trong container: không tự đặt thì SIGTERM bị bỏ qua, dừng app phải chờ bị giết.
    signal.signal(signal.SIGTERM, lambda *_: sys.exit(0))
    hide_environment()
    gateway = Gateway(os.environ["GATEWAY_URL"], os.environ["STT_GATEWAY_API_KEY"])
    min_free = int(os.environ.get("STT_MIN_FREE_MB", "4000"))
    while True:
        try:
            tick(gateway, min_free_mb=min_free, alive=ALIVE.touch)
            ALIVE.touch()
        except Exception as error:  # noqa: BLE001 - mạng hay gateway lỗi thì lượt sau thử lại; không log địa chỉ hay key
            log("tick_failed", error=type(error).__name__, status=getattr(error, "code", None))
        time.sleep(60)


if __name__ == "__main__":
    main()
