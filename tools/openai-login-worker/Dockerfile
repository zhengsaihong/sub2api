FROM python:3.12-slim-bookworm AS base

ARG TOSUB2_COMMIT=8548397e89bf80e508eda64a87e0d556d43abc84
ARG NODE_VERSION=22.22.2

RUN apt-get update && apt-get install -y --no-install-recommends \
    ca-certificates curl xz-utils && \
    rm -rf /var/lib/apt/lists/*

# Install Node.js (pre-built binary; selects architecture from the platform TARGETARCH).
ARG TARGETARCH
RUN case "${TARGETARCH:-amd64}" in \
      amd64)   NODE_ARCH=x64   ;; \
      arm64)   NODE_ARCH=arm64 ;; \
      *)       echo "Unsupported arch: ${TARGETARCH}" >&2; exit 1 ;; \
    esac && \
    curl -fsSL --retry 3 \
      "https://nodejs.org/dist/v${NODE_VERSION}/node-v${NODE_VERSION}-linux-${NODE_ARCH}.tar.xz" \
      | tar -Jxf - --strip-components=1 -C /usr/local && \
    node --version && npm --version

# Install Python dependencies.
RUN python -m pip install --no-cache-dir "curl_cffi==0.15.0"

# Download and prepare the toSub2 checkout used by the Excel PKCE login flow.
WORKDIR /build/tosub2
RUN curl -fsSL --retry 3 \
    "https://codeload.github.com/poxiao33/toSub2/tar.gz/${TOSUB2_COMMIT}" \
    | tar -xz --strip-components=1

# Install jsdom (and any other runtime Node deps) into the toSub2 checkout.
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts --no-audit --no-fund

# Copy the Python login engine files.
WORKDIR /app
COPY openai_oauth_reauth_worker.py \
     openai_excel_oauth_adapter.py \
     openai_excel_password_flow.mjs \
     openai_excel_2fa_login.py \
     openai_totp_rotation.py \
     openai_totp_journal.mjs \
     server.py \
     ./

ENV TOSUB2_ROOT=/build/tosub2 \
    NODE_EXECUTABLE=node \
    PORT=8080

EXPOSE 8080

# OPENAI_TWO_FA_LOGIN_WORKER_TOKEN: optional bearer token to protect the endpoint.
CMD ["python", "server.py"]
