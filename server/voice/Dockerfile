# Jarvis voice: George (Kokoro v1.0) and streaming hearing (sherpa-onnx), on localhost behind
# jarvis-gate. Runs in the Tailscale container's network next to the brain (see ../compose.yaml).
FROM python:3.12-slim-bookworm

ENV PYTHONDONTWRITEBYTECODE=1 PYTHONUNBUFFERED=1 PIP_NO_CACHE_DIR=1 \
    JARVIS_VOICE_MODELS=/models HF_HUB_OFFLINE=1
WORKDIR /app
COPY requirements.txt .
RUN pip install -r requirements.txt
COPY jarvis_voice ./jarvis_voice
# The model files are part of the image (about 470 MB with SAVA's 51 MB), each checked against a
# pinned SHA-256. PyTorch (for SAVA) is the CPU-only wheel, from requirements.txt.
RUN python -m jarvis_voice.fetch_models /models
RUN useradd --system --uid 10003 --home /app jarvisvoice
USER jarvisvoice
HEALTHCHECK --interval=30s --timeout=5s --start-period=90s --retries=3 \
  CMD python -c "import urllib.request; urllib.request.urlopen('http://127.0.0.1:8792/health', timeout=3)"
CMD ["python", "-m", "jarvis_voice.server"]
