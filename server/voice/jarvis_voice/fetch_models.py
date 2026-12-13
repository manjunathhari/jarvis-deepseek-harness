"""Download the voice's model files and check each against a pinned SHA-256. Run once, at image
build:

    python -m jarvis_voice.fetch_models /models

A file that does not match is deleted and the build fails, so a changed or tampered download
never reaches the server. The service itself never downloads anything.

- Kokoro v1.0: the same files and hashes the old JARVIS helper and web-assistant pin.
- Kroko streaming English Zipformer (sherpa-onnx build), Banafo's Kroko-ASR, for hearing.
- Silero VAD (sherpa-onnx build), for the classic end of a turn.
- SAVA (Inworld, Apache-2.0), speech and end of turn in one model: the release weights at a
  pinned Hugging Face revision, with the SHA-256 the inworld-sava package registers.
"""

import hashlib
import shutil
import sys
import tarfile
import urllib.request
from pathlib import Path

KOKORO = "https://github.com/thewh1teagle/kokoro-onnx/releases/download/model-files-v1.0/"
SHERPA = "https://github.com/k2-fsa/sherpa-onnx/releases/download/asr-models/"
ASR = "sherpa-onnx-streaming-zipformer-en-kroko-2025-08-06"
SAVA = "https://huggingface.co/inworld/sava/resolve/1beae7c1dd0df6b0f92030644fc905eb087dc6a0/"
FILES = {
    "kokoro-v1.0.onnx": (KOKORO + "kokoro-v1.0.onnx",
                         "7d5df8ecf7d4b1878015a32686053fd0eebe2bc377234608764cc0ef3636a6c5"),
    "voices-v1.0.bin": (KOKORO + "voices-v1.0.bin",
                        "bca610b8308e8d99f32e6fe4197e7ec01679264efed0cac9140fe9c29f1fbf7d"),
    "silero_vad.onnx": (SHERPA + "silero_vad.onnx",
                        "9e2449e1087496d8d4caba907f23e0bd3f78d91fa552479bb9c23ac09cbb1fd6"),
    "sava.safetensors": (SAVA + "sava.safetensors",
                         "aa610ee9b5d3d1be96f70581a8a3affe7cf20d06816b4ada1efdd8ab6274be34"),
    f"{ASR}.tar.bz2": (SHERPA + f"{ASR}.tar.bz2",
                       "c8676e5ff9ac2a85296e53ee0fd4d5fb1db6770e7a7647166eeafe349ade6834"),
}
ASR_FILES = ("encoder.onnx", "decoder.onnx", "joiner.onnx", "tokens.txt")


def sha256(path: Path) -> str:
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for block in iter(lambda: f.read(1 << 20), b""):
            h.update(block)
    return h.hexdigest()


def fetch(folder: Path) -> None:
    folder.mkdir(parents=True, exist_ok=True)
    for name, (url, want) in FILES.items():
        dest = folder / name
        if not dest.is_file() or sha256(dest) != want:
            print(f"downloading {name}", flush=True)
            urllib.request.urlretrieve(url, dest)  # noqa: S310 (fixed https URL)
        got = sha256(dest)
        if got != want:
            dest.unlink()
            raise SystemExit(f"{name}: SHA-256 {got} does not match the pinned {want}")
        print(f"{name}: ok", flush=True)
    # Unpack only the four files the recognizer needs, by exact name (never paths from the archive).
    asr = folder / "asr"
    asr.mkdir(exist_ok=True)
    with tarfile.open(folder / f"{ASR}.tar.bz2", "r:bz2") as tar:
        for member in tar.getmembers():
            name = member.name.rsplit("/", 1)[-1]
            if member.isfile() and member.name == f"{ASR}/{name}" and name in ASR_FILES:
                with tar.extractfile(member) as src, open(asr / name, "wb") as out:
                    shutil.copyfileobj(src, out)
    missing = [n for n in ASR_FILES if not (asr / n).is_file()]
    if missing:
        raise SystemExit(f"recognizer files missing from the archive: {missing}")
    (folder / f"{ASR}.tar.bz2").unlink()
    print("asr: ok", flush=True)


if __name__ == "__main__":
    fetch(Path(sys.argv[1] if len(sys.argv) > 1 else "/models"))
