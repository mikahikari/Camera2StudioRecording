# Security Policy

## Scope & Threat Model

Camera2StudioRecording runs a local HTTP/HTTPS LAN companion server (`server/lanServer.js`) for pairing with an iPhone on the user's private Wi-Fi network, plus a loopback-only local media streaming server (`electron/main.js`) bound strictly to `127.0.0.1` with a per-session random token.

## Reporting a Vulnerability

If you discover a security issue (such as path traversal in media streaming, upload filename injection, unsafe IPC exposure, or command injection), please open a private issue in this repository with reproduction steps and affected `file:line`.
