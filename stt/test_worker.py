import http.client
import io
import json
import os
import subprocess
import sys
import unittest
import urllib.error
from types import SimpleNamespace
from unittest import mock

import worker


class FakeGateway:
    def __init__(self, items=(), broken=None):
        self.items, self.broken, self.saved = list(items), broken or {}, []

    def pending(self):
        return self.items

    def audio(self, msg_id):
        if msg_id in self.broken:
            raise self.broken[msg_id]
        return msg_id.encode()

    def save(self, msg_id, body):
        self.saved.append((msg_id, body))


class FakeListener:
    closed = 0

    def hear(self, audio):
        return {"text": f"nghe {audio.decode()}"}

    def close(self):
        FakeListener.closed += 1


class FakeModel:
    def transcribe(self, audio, **options):
        assert options["language"] == "vi"
        data = audio.read()
        if data == b"bad":
            raise RuntimeError("bad audio")
        return iter([SimpleNamespace(text=" xin "), SimpleNamespace(text="chào")] if data != b"quiet" else []), None


def frame(data):
    return len(data).to_bytes(4, "big") + data


MEM = "MemTotal: 1 kB\nMemAvailable:   5120000 kB\n"
# Tiến trình con giả: chết với "die", treo với "hang", còn lại trả chữ và cho biết có thấy key không.
CHILD = """
import json,os,sys,time
while h:=sys.stdin.buffer.read(4):
    d=sys.stdin.buffer.read(int.from_bytes(h,'big'))
    if d==b'die': os._exit(9)
    if d==b'hang': time.sleep(60)
    print(json.dumps({'text':d.decode()+str('STT_GATEWAY_API_KEY' in os.environ)}),flush=True)
"""


class WorkerTest(unittest.TestCase):
    def setUp(self):
        patcher = mock.patch.object(worker, "log")
        patcher.start()
        self.addCleanup(patcher.stop)

    def tick(self, gateway, **options):
        return worker.tick(gateway, **{"min_free_mb": 1, "read_meminfo": lambda: MEM, "listener_factory": FakeListener, **options})

    def test_child_answers_every_message_in_order(self):
        sink = io.StringIO()
        worker.listen(io.BytesIO(frame(b"1") + frame(b"bad") + frame(b"quiet")), sink, FakeModel)
        self.assertEqual([json.loads(line) for line in sink.getvalue().splitlines()], [{"text": "xin chào"}, {"error": "transcribe_failed"}, {"text": ""}])

    def test_a_crash_or_a_hang_costs_only_that_message_and_the_child_never_sees_the_key(self):
        with mock.patch.dict(os.environ, {"STT_GATEWAY_API_KEY": "zg_x"}):
            listener = worker.Listener([sys.executable, "-c", CHILD], timeout_s=1.5)
            self.addCleanup(listener.close)
            self.assertEqual([listener.hear(data) for data in (b"a", b"die", b"b", b"hang", b"c")],
                             [{"text": "aFalse"}, {"error": "worker_crashed"}, {"text": "bFalse"}, {"error": "worker_crashed"}, {"text": "cFalse"}])

    def test_a_child_that_died_while_idle_is_replaced(self):
        listener = worker.Listener([sys.executable, "-c", CHILD], timeout_s=5)
        self.addCleanup(listener.close)
        listener.hear(b"a")
        listener._child.kill()
        listener._child.wait()
        self.assertEqual(listener.hear(b"b"), {"text": "bFalse"})

    def test_odd_answers_are_not_passed_on(self):
        self.assertEqual(worker.parse_answer(b'{"text": ""}'), {"text": ""})
        for line in (b"", b"{", b"[]", b'{"text": 1}', b'{"text": "a", "error": "b"}', b'{"x": "a"}'):
            self.assertIsNone(worker.parse_answer(line), line)

    @unittest.skipUnless(sys.platform == "linux", "needs /proc")
    def test_the_child_cannot_read_the_key_from_the_parent(self):
        code = ("import os,subprocess,sys,worker\nif os.getuid()==0: os.setuid(65534)\nworker.hide_environment()\n"
                "r=subprocess.run(['cat',f'/proc/{os.getpid()}/environ'],capture_output=True)\nsys.exit(0 if r.returncode and b'zg_x' not in r.stdout else 1)")
        self.assertEqual(subprocess.run([sys.executable, "-c", code], env={**os.environ, "STT_GATEWAY_API_KEY": "zg_x"}, check=False).returncode, 0)

    def test_tick_goes_on_after_a_broken_download_and_skips_long_audio(self):
        gateway = FakeGateway([("1", 5), ("2", 5), ("3", 301), ("4", None)], {"1": http.client.IncompleteRead(b"x"), "2": urllib.error.URLError("x"), "3": AssertionError("must not download")})
        before = FakeListener.closed
        self.assertEqual(self.tick(gateway), "done")
        self.assertEqual(gateway.saved, [("1", {"error": "download_failed"}), ("2", {"error": "download_failed"}), ("3", {"error": "too_long"}), ("4", {"text": "nghe 4"})])
        self.assertEqual(FakeListener.closed, before + 1)

    def test_tick_starts_nothing_without_work_or_memory(self):
        def never():
            raise AssertionError("must not start")

        self.assertEqual(self.tick(FakeGateway(), listener_factory=never), "idle")
        self.assertEqual(self.tick(FakeGateway([("1", 5)]), min_free_mb=6000, listener_factory=never), "no_memory")
        self.assertEqual(worker.free_mb("garbage"), 0)

    def test_gateway_ignores_odd_ids_and_a_recalled_message(self):
        gateway = worker.Gateway("http://x/", "k")
        gateway._call = lambda *a, **k: json.dumps({"data": [{"msg_id": "12", "duration": 3}, {"msg_id": "../1"}]}).encode()
        self.assertEqual(gateway.pending(), [("12", 3)])

        def fail(code):
            def call(*_a, **_k):
                raise urllib.error.HTTPError("u", code, "m", None, None)
            return call

        gateway._call = fail(404)
        gateway.save("1", {"text": "x"})
        gateway._call = fail(500)
        with self.assertRaises(urllib.error.HTTPError):
            gateway.save("1", {"text": "x"})


if __name__ == "__main__":
    unittest.main()
