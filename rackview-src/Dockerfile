# RackView - stdlib-only Python server and a static web page; nothing to install.
# Same pinned base and hardening as AxePool (axepool-src/Dockerfile): Debian security updates
# are applied at build time and the weekly scan workflow flags when a rebuild is needed.
FROM python:3.13-slim@sha256:09a17cad02668ae61ece136b4fd36ac3849e14f670ebedb637ea3e15580525bc

RUN set -eux; \
    apt-get update; \
    apt-get upgrade -y --no-install-recommends; \
    rm -rf /var/lib/apt/lists/*; \
    rm -rf /usr/local/lib/python3.13/site-packages/pip \
           /usr/local/lib/python3.13/site-packages/pip-*.dist-info \
           /usr/local/lib/python3.13/site-packages/setuptools \
           /usr/local/lib/python3.13/site-packages/setuptools-*.dist-info \
           /usr/local/lib/python3.13/site-packages/pkg_resources \
           /usr/local/lib/python3.13/site-packages/_distutils_hack \
           /usr/local/lib/python3.13/ensurepip \
           /usr/local/bin/pip /usr/local/bin/pip3 /usr/local/bin/pip3.13; \
    ! python3 -c "import pip" 2>/dev/null

RUN useradd -r -u 10001 -m app

WORKDIR /app
COPY server/ /app/server/
COPY web/ /app/web/

ENV PYTHONUNBUFFERED=1 PYTHONDONTWRITEBYTECODE=1
# The build workflow passes the version from kyle-rackview/umbrel-app.yml.
ARG APP_VERSION=dev
ENV RACKVIEW_VERSION=$APP_VERSION

USER app
EXPOSE 8080 8081

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD python3 -c "import urllib.request; urllib.request.urlopen('http://127.0.0.1:8080/api/health', timeout=3)" || exit 1

CMD ["python3", "/app/server/app.py"]
