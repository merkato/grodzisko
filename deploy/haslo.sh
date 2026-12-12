#!/usr/bin/env bash
# Ustawia nazwę i hasło administratora. Uruchom ponownie, żeby je zmienić.
cd "$(dirname "$0")/.." && exec docker compose exec grodzisko python -m app.accounts
