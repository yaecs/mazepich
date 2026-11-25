#!/usr/bin/env bash
set -e
cd "$(dirname "$0")"
echo "Почта·Энерго → http://localhost:8080"
echo "API → http://localhost:8080/api/health"
echo "Хранилище → data/store.json"
exec node server.js
