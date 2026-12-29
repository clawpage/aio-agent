"""The voice studio (docs/FEATURES.md「配音工作室」): Qwen3-TTS 1.7B on this Mac's GPU, behind one small HTTP server.

Listens on loopback only and wants the token in ~/.config/aio-agent/voice-studio.env on every request,
which only the control plane holds. Two models take turns in a worker process: "design" makes a voice from
a description and a manner, "base" speaks with a given voice. The worker is ended after IDLE_S without a
request, so its memory is free the rest of the time. Nothing said, and no
voice, is written to disk or to the log.

  GET  /health   {"ok":true,"loaded":bool,"busy":bool}
  POST /speak    {"text", "language", "seed"?} and one of -> audio/wav (24 kHz mono 16-bit)
                   {"instruct"}                       who speaks and how, in words
                   {"voice"}                          one of voices/
                   {"reference", "reference_text"}    a base64 WAV and the words said in it
"""
import base64
import hmac
import io
import json
import os
import select
import signal
import subprocess
import sys
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

PORT = int(os.environ.get("PA_VOICE_STUDIO_PORT", "4905"))
SECRETS = os.path.expanduser(os.environ.get("PA_VOICE_STUDIO_SECRETS_FILE", "~/.config/aio-agent/voice-studio.env"))
HERE = os.path.dirname(os.path.abspath(__file__))
MODELS = os.environ.get("PA_VOICE_STUDIO_MODELS") or os.path.join(HERE, "..", "..", "var", "voice-studio", "models")
VOICES = os.path.join(HERE, "voices")
with open(os.path.join(VOICES, "voices.json"), encoding="utf8") as f:
    PRESETS = json.load(f)
RATE = 24000
IDLE_S = 300
REQUEST_S = 240
MAX_BODY = 12 * 1024 * 1024
MAX_CHARS = 200


def log(msg, **extra):
    print(json.dumps({"ts": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()), "svc": "voice-studio", "msg": msg, **extra}), flush=True)


# ---------------------------------------------------------------- the worker: the model, one request a line

def worker(kind):
    out = os.fdopen(os.dup(1), "w")
    os.dup2(2, 1)  # whatever the libraries print goes to the log, not into the answers
    import librosa
    import mlx.core as mx
    import numpy as np
    import soundfile as sf
    from mlx_audio.tts.utils import load_model

    mx.set_cache_limit(int(5e8))
    model = load_model(os.path.join(MODELS, kind))

    def load(source):
        audio, rate = sf.read(source, dtype="float32", always_2d=True)
        mono = audio.mean(axis=1)
        return mx.array(mono if rate == RATE else librosa.resample(mono, orig_sr=rate, target_sr=RATE))

    def make(job):
        if kind == "design":
            return model.generate_voice_design(text=job["text"], language=job["language"], instruct=job["instruct"])
        if job.get("voice"):
            source, said = os.path.join(VOICES, f"{job['voice']}.flac"), PRESETS[job["voice"]]
        else:
            source, said = io.BytesIO(base64.b64decode(job["reference"])), job["reference_text"]
        return model.generate(text=job["text"], ref_audio=load(source), ref_text=said, lang_code=job["language"])

    def speak(job):
        spoken = sum(1 for c in job["text"] if c.isalnum())
        best = None
        # The model now and then stops early or rambles: a length the text cannot have is made again.
        for attempt in range(3):
            mx.random.seed(int(job.get("seed") or 0) + attempt * 1000)
            audio = np.concatenate([np.array(r.audio, dtype=np.float32).reshape(-1) for r in make(job)])
            seconds = len(audio) / RATE
            off = max(spoken / 16 - seconds, seconds - (spoken / 1.6 + 2.5), 0)
            if best is None or off < best[0]:
                best = (off, audio, attempt)
            if off == 0:
                break
        _, audio, attempt = best
        peak = float(np.abs(audio).max()) if len(audio) else 0
        if peak > 0.95:
            audio = audio * (0.95 / peak)
        buf = io.BytesIO()
        sf.write(buf, audio, RATE, format="WAV", subtype="PCM_16")
        return {"wav": base64.b64encode(buf.getvalue()).decode(), "seconds": len(audio) / RATE, "retries": attempt}

    print(json.dumps({"ready": True}), file=out, flush=True)
    for line in sys.stdin:
        try:
            answer = speak(json.loads(line))
        except Exception as err:  # one bad request must not take the model down
            answer = {"error": f"{type(err).__name__}: {err}"[:300]}
        print(json.dumps(answer), file=out, flush=True)


# ---------------------------------------------------------------- the server

class Studio:
    def __init__(self):
        self.lock = threading.Lock()
        self.proc = None
        self.kind = None
        self.used = time.monotonic()

    def _read(self, seconds):
        """One answer line from the worker, or None when it is late or gone."""
        end = time.monotonic() + seconds
        data = b""
        fd = self.proc.stdout.fileno()
        while not data.endswith(b"\n"):
            left = end - time.monotonic()
            if left <= 0 or not select.select([fd], [], [], left)[0]:
                return None
            part = os.read(fd, 1 << 20)
            if not part:
                return None
            data += part
        return json.loads(data)

    def stop(self):
        proc, self.proc = self.proc, None
        if proc:
            proc.kill()
            proc.wait()

    def speak(self, job):
        kind = "design" if job.get("instruct") else "base"
        with self.lock:
            try:
                if self.kind != kind:
                    self.stop()
                if self.proc is None or self.proc.poll() is not None:
                    started = time.monotonic()
                    self.proc = subprocess.Popen([sys.executable, os.path.abspath(__file__), "--worker", kind], stdin=subprocess.PIPE, stdout=subprocess.PIPE)
                    if not self._read(120):
                        self.stop()
                        return {"error": "the voice model did not start"}
                    self.kind = kind
                    log("model loaded", model=kind, ms=int((time.monotonic() - started) * 1000))
                started = time.monotonic()
                self.proc.stdin.write(json.dumps(job).encode() + b"\n")
                self.proc.stdin.flush()
                answer = self._read(REQUEST_S)
                if answer is None:
                    self.stop()
                    return {"error": "the voice model took too long or stopped"}
                log("speech made" if "wav" in answer else "speech failed", chars=len(job["text"]), seconds=round(answer.get("seconds", 0), 1),
                    retries=answer.get("retries"), error=answer.get("error"), ms=int((time.monotonic() - started) * 1000))
                return answer
            except BrokenPipeError:
                self.stop()
                return {"error": "the voice model stopped"}
            finally:
                self.used = time.monotonic()

    def rest(self):
        while True:
            time.sleep(15)
            if self.proc and time.monotonic() - self.used > IDLE_S and self.lock.acquire(blocking=False):
                try:
                    self.stop()
                    log("model unloaded")
                finally:
                    self.lock.release()


def read_token():
    with open(SECRETS, encoding="utf8") as f:
        for line in f:
            if line.startswith("VOICE_STUDIO_TOKEN="):
                return line.split("=", 1)[1].strip()
    raise SystemExit(f"VOICE_STUDIO_TOKEN missing in {SECRETS}; run deploy/voice-studio/setup.sh")


def main():
    token = read_token()
    studio = Studio()

    class Handler(BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"

        def log_message(self, *args):
            pass

        def answer(self, status, body, kind="application/json"):
            data = body if isinstance(body, bytes) else json.dumps(body).encode()
            self.send_response(status)
            self.send_header("content-type", kind)
            self.send_header("content-length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)

        def allowed(self):
            if hmac.compare_digest(self.headers.get("authorization", "").encode(), f"Bearer {token}".encode()):
                return True
            self.close_connection = True
            self.answer(403, {"error": "forbidden"})
            return False

        def do_GET(self):
            if self.allowed():
                self.answer(200, {"ok": True, "loaded": studio.proc is not None, "busy": studio.lock.locked()}) if self.path == "/health" else self.answer(404, {"error": "not found"})

        def do_POST(self):
            if not self.allowed():
                return
            size = int(self.headers.get("content-length") or 0)
            if self.path != "/speak" or not 0 < size <= MAX_BODY:
                self.close_connection = True
                return self.answer(404 if self.path != "/speak" else 413, {"error": "bad request"})
            try:
                job = json.loads(self.rfile.read(size))
                text = job["text"].strip()
                if not text or len(text) > MAX_CHARS:
                    raise ValueError(f"text must be 1 to {MAX_CHARS} characters")
                job["text"] = text
                job["language"] = str(job["language"])
                if not job.get("instruct") and job.get("voice") not in PRESETS and not (job.get("reference") and job.get("reference_text")):
                    raise ValueError("pass instruct, a known voice, or reference with reference_text")
            except (ValueError, KeyError, AttributeError, TypeError) as err:
                return self.answer(400, {"error": str(err)[:200]})
            result = studio.speak(job)
            if "wav" in result:
                return self.answer(200, base64.b64decode(result["wav"]), "audio/wav")
            self.answer(502, {"error": result["error"]})

    def quit_(*_):
        studio.stop()
        os._exit(0)

    signal.signal(signal.SIGTERM, quit_)
    signal.signal(signal.SIGINT, quit_)
    threading.Thread(target=studio.rest, daemon=True).start()
    log("listening", port=PORT)
    ThreadingHTTPServer(("127.0.0.1", PORT), Handler).serve_forever()


if __name__ == "__main__":
    worker(sys.argv[2]) if sys.argv[1:2] == ["--worker"] else main()
