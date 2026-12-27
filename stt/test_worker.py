import json
import unittest
import urllib.error
from types import SimpleNamespace

import worker


class FakeGateway:
    def __init__(self, ids=(), broken=()):
        self.ids, self.broken, self.saved = list(ids), set(broken), []

    def pending(self):
        return self.ids

    def audio(self, msg_id):
        if msg_id in self.broken:
            raise urllib.error.URLError("x")
        return msg_id.encode()

    def save(self, msg_id, body):
        self.saved.append((msg_id, body))


class FakeModel:
    def transcribe(self, audio, **options):
        assert options["language"] == "vi"
        data = audio.read()
        if data == b"3":
            raise RuntimeError("bad audio")
        return iter([SimpleNamespace(text=" xin "), SimpleNamespace(text="chào")] if data != b"4" else []), None


MEM = "MemTotal: 1 kB\nMemAvailable:   5120000 kB\n"


class WorkerTest(unittest.TestCase):
    def test_batch_saves_text_silence_and_errors_and_goes_on(self):
        gateway = FakeGateway(broken={"2"})
        worker.run_batch(gateway, ["1", "2", "3", "4"], FakeModel)
        self.assertEqual(gateway.saved, [("1", {"text": "xin chào"}), ("2", {"error": "download_failed"}), ("3", {"error": "transcribe_failed"}), ("4", {"text": ""})])

    def test_tick_does_not_load_the_model_without_work_or_memory(self):
        def never(_ids):
            raise AssertionError("must not run")

        self.assertEqual(worker.tick(FakeGateway(), min_free_mb=1, read_meminfo=lambda: MEM, run=never), "idle")
        self.assertEqual(worker.tick(FakeGateway(["1"]), min_free_mb=6000, read_meminfo=lambda: MEM, run=never), "no_memory")
        self.assertEqual(worker.free_mb("garbage"), 0)

    def test_tick_blames_only_the_message_that_killed_the_batch(self):
        gateway = FakeGateway(["1", "2", "3"])
        self.assertEqual(worker.tick(gateway, min_free_mb=1, read_meminfo=lambda: MEM, run=lambda _: "ok 1\n"), "incomplete")
        self.assertEqual(gateway.saved, [("2", {"error": "worker_crashed"})])
        self.assertEqual(worker.tick(gateway, min_free_mb=1, read_meminfo=lambda: MEM, run=lambda _: "ok 1\nok 2\nok 3\n"), "done")

    def test_gateway_ignores_odd_ids_and_a_recalled_message(self):
        gateway = worker.Gateway("http://x/", "k")
        gateway._call = lambda *a, **k: json.dumps({"data": [{"msg_id": "12"}, {"msg_id": "../1"}]}).encode()
        self.assertEqual(gateway.pending(), ["12"])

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
