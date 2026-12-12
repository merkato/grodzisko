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

Hasło administratora (to samo polecenie służy do jego zmiany):

```bash
ssh -t sophia /opt/grodzisko/deploy/haslo.sh
```

Adres:

```bash
cd /opt/sophia
cp /opt/grodzisko/deploy/karolina.caddy proxy/sites/
docker compose exec proxy caddy validate --config /etc/caddy/Caddyfile \
  && docker compose exec proxy caddy reload --config /etc/caddy/Caddyfile
```

`validate` jest ważne: błąd w tym pliku zatrzymałby przy restarcie także Sophię.

## Konta

Gotowe obszary ogląda każdy, bez logowania, oprócz oznaczonych jako ukryte: te widzą tylko zalogowani, także goście. Administrator może wszystko. Konto `gosc` ma krótsze hasło, które
administrator ustawia i zmienia na stronie głównej; gość dodaje obszary, a zmienia i usuwa tylko te dodane przez gości.
Nowe hasło wylogowuje wszystkich gości. Konta są w `accounts.json` w wolumenie z danymi (same skróty haseł).

## Aktualizacja

```bash
cd /opt/grodzisko && git pull && docker compose up -d --build
```

Obszary i pobrane chmury są w wolumenie `grodzisko_grodzisko-data` i przetrwają aktualizację.

## Miejsce i pamięć

Chmury punktów zajmują najwyżej 30 GB. Inny limit: `GRODZISKO_LAZ_GB=20` w `.env`. Program zostawia też
zawsze 2 GB wolnego miejsca na dysku. Kontener dostaje do 5 GB pamięci i 4 rdzenie.
