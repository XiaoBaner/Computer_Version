FROM python:3.11-slim

ENV PYTHONUNBUFFERED=1 \
    PIP_NO_CACHE_DIR=1 \
    PSYCHE_NO_OPEN=1

RUN apt-get update && apt-get install -y --no-install-recommends \
      ffmpeg libsndfile1 curl \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app
COPY requirements-live.txt ./
RUN pip install -r requirements-live.txt
COPY . .

EXPOSE 8421
HEALTHCHECK --interval=20s --timeout=3s --retries=5 \
  CMD curl -fsS http://127.0.0.1:8421/api/session/bootstrap -H 'X-Page-ID: health' || exit 1
CMD ["python", "start-psyche.py", "--port", "8421", "--no-open", "--no-creds"]
