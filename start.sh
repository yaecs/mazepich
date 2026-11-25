#!/usr/bin/env bash
set -e
cd "$(dirname "$0")"
echo "Почта·Энерго → http://localhost:8080"
exec node server.js
