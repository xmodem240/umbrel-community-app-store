FROM python:3.12-slim
ENV PYTHONUNBUFFERED=1 DATA_DIR=/data PORT=8080
# Debian security updates published after the base image (the build's Trivy scan blocks
# any fixable HIGH/CRITICAL left over), as in the AxePool image.
RUN set -eux; \
    apt-get update; \
    apt-get upgrade -y --no-install-recommends; \
    rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt
COPY server.py boards.json models_extra.json ./
COPY static ./static
EXPOSE 8080
CMD ["python", "server.py"]
