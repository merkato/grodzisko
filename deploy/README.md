# Wdrożenie na OVH: karolina.giswgorach.pl

Serwer, Docker i Caddy są już przygotowane w projekcie Sophia. Grodzisko dołącza do jego sieci `edge`.

## Pierwszy raz

```bash
ssh sophia
git clone https://github.com/merkato/grodzisko.git /opt/grodzisko
cd /opt/grodzisko
echo 'COMPOSE_FILE=docker-compose.yml:docker-compose.server.yml' > .env
docker compose up -d --build
docker compose ps                       # po pół minuty: healthy
```

Adres i hasło:

```bash
cd /opt/sophia
docker compose exec proxy caddy hash-password        # zapyta o hasło i wypisze skrót
cp /opt/grodzisko/deploy/karolina.caddy proxy/sites/
nano proxy/sites/karolina.caddy                      # wpisz nazwę użytkownika i skrót hasła
docker compose exec proxy caddy validate --config /etc/caddy/Caddyfile \
  && docker compose exec proxy caddy reload --config /etc/caddy/Caddyfile
```

`validate` jest ważne: błąd w tym pliku zatrzymałby przy restarcie także Sophię.

## Aktualizacja

```bash
cd /opt/grodzisko && git pull && docker compose up -d --build
```

Obszary i pobrane chmury są w wolumenie `grodzisko_grodzisko-data` i przetrwają aktualizację.

## Miejsce i pamięć

Chmury punktów zajmują najwyżej 30 GB. Inny limit: `GRODZISKO_LAZ_GB=20` w `.env`. Program zostawia też
zawsze 2 GB wolnego miejsca na dysku. Kontener dostaje do 5 GB pamięci i 4 rdzenie.
