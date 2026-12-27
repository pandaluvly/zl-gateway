# App nhận giọng nói cho tin thoại (spec docs/specs/2026-12-27-tin-thoai-thanh-chu.md). Build: docker build -t zl-gateway-stt stt
# Model (CTranslate2) không nằm trong image: gắn chỉ đọc vào /models.
FROM python:3.11-slim-bookworm
WORKDIR /app
COPY requirements.txt ./
RUN pip install --no-cache-dir -r requirements.txt
COPY worker.py ./
ENV PYTHONUNBUFFERED=1 PYTHONDONTWRITEBYTECODE=1 HF_HUB_OFFLINE=1
RUN useradd --system --uid 10001 stt
USER stt
# Một loạt nghe có thể kéo dài tới 20 phút.
HEALTHCHECK --interval=60s --timeout=5s --start-period=120s CMD python -c "import os,time,sys;sys.exit(time.time()-os.path.getmtime('/tmp/alive')>1500)"
CMD ["python", "worker.py"]
