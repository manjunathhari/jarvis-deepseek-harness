"""Fetch the phone's wake phrase detector (docs/voice-sleep.md), pinned by SHA-256.

Usage:
  fetch.py model <dir>                  the keyword spotter's model files (int8) + keywords.txt
  fetch.py android <gen/android> <abi>  model into the app's assets, sherpa-onnx's Kotlin classes
                                        into app/libs and its two native libraries for <abi>

sherpa-onnx 2.0.4 (Apache-2.0, k2-fsa) runs the model on the phone; nothing it hears leaves it.
Only what the keyword spotter needs goes into the app: libsherpa-onnx-jni.so and
libonnxruntime.so (about 29 MB unpacked for arm64-v8a), not the C/C++ API libraries.
"""
import hashlib
import io
import pathlib
import shutil
import sys
import tarfile
import urllib.request
import zipfile

REL = "https://github.com/k2-fsa/sherpa-onnx/releases/download/"
MODEL = "sherpa-onnx-kws-zipformer-gigaspeech-3.3M-2024-01-01"
FILES = {
    "model": (REL + f"kws-models/{MODEL}.tar.bz2", "f170013b4716e41b62b9bfd809687c207cef798ef9bc6534d524e17af9b6561a"),
    "aar": (REL + "v2.0.4/sherpa-onnx-2.0.4.aar", "1a0408dd0b315e20c2f7a340476c56e5581e923f44e0dc38e9f7750640905efc"),
}
# The int8 files: 5.2 MB in all. Renamed to short names the Kotlin side uses.
MODEL_FILES = {
    "encoder-epoch-12-avg-2-chunk-16-left-64.int8.onnx": "encoder.onnx",
    "decoder-epoch-12-avg-2-chunk-16-left-64.int8.onnx": "decoder.onnx",
    "joiner-epoch-12-avg-2-chunk-16-left-64.int8.onnx": "joiner.onnx",
    "tokens.txt": "tokens.txt",
}
ABIS = ("arm64-v8a", "armeabi-v7a", "x86_64", "x86")
HERE = pathlib.Path(__file__).resolve().parent


def get(name: str, cache: pathlib.Path) -> bytes:
    url, want = FILES[name]
    cache.mkdir(parents=True, exist_ok=True)
    path = cache / url.rsplit("/", 1)[1]
    if not path.is_file() or hashlib.sha256(path.read_bytes()).hexdigest() != want:
        print(f"downloading {url}")
        urllib.request.urlretrieve(url, path)  # noqa: S310 (fixed https URL)
    data = path.read_bytes()
    got = hashlib.sha256(data).hexdigest()
    if got != want:
        raise SystemExit(f"{path.name}: sha256 {got}, expected {want}")
    return data


def model(out: pathlib.Path, cache: pathlib.Path) -> None:
    out.mkdir(parents=True, exist_ok=True)
    with tarfile.open(fileobj=io.BytesIO(get("model", cache)), mode="r:bz2") as tar:
        for member in tar.getmembers():
            name = member.name.rsplit("/", 1)[-1]
            if member.isfile() and name in MODEL_FILES:
                (out / MODEL_FILES[name]).write_bytes(tar.extractfile(member).read())
    shutil.copy(HERE / "keywords.txt", out / "keywords.txt")
    missing = [n for n in [*MODEL_FILES.values(), "keywords.txt"] if not (out / n).is_file()]
    if missing:
        raise SystemExit(f"missing from the model: {missing}")
    print(f"wake phrase model in {out}: " + ", ".join(f"{p.name} {p.stat().st_size // 1024} KB" for p in sorted(out.iterdir())))


def android(gen: pathlib.Path, abi: str, cache: pathlib.Path) -> None:
    if abi not in ABIS:
        raise SystemExit(f"abi must be one of {ABIS}")
    app = gen / "app"
    model(app / "src" / "main" / "assets" / "kws", cache)
    with zipfile.ZipFile(io.BytesIO(get("aar", cache))) as aar:
        libs = app / "libs"
        libs.mkdir(parents=True, exist_ok=True)
        (libs / "sherpa-onnx-classes.jar").write_bytes(aar.read("classes.jar"))
        jni = app / "src" / "main" / "jniLibs" / abi
        jni.mkdir(parents=True, exist_ok=True)
        for lib in ("libsherpa-onnx-jni.so", "libonnxruntime.so"):
            (jni / lib).write_bytes(aar.read(f"jni/{abi}/{lib}"))
    print(f"sherpa-onnx classes in {libs}, native libraries in {jni}")


if __name__ == "__main__":
    cache = pathlib.Path.home() / ".cache" / "dan-wake"
    if len(sys.argv) == 3 and sys.argv[1] == "model":
        model(pathlib.Path(sys.argv[2]), cache)
    elif len(sys.argv) == 4 and sys.argv[1] == "android":
        android(pathlib.Path(sys.argv[2]), sys.argv[3], cache)
    else:
        raise SystemExit(__doc__)
