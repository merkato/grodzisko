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

Adres i hasło (to samo polecenie służy później do zmiany hasła):

```bash
ssh -t sophia /opt/grodzisko/deploy/haslo.sh
```

Skrypt pyta o nazwę użytkownika i hasło, zapisuje `proxy/sites/karolina.caddy` w katalogu Sophii i przeładowuje
Caddy. Najpierw sprawdza konfigurację, bo błąd zatrzymałby przy restarcie także Sophię. Do czasu ustawienia hasła
strona nie jest dostępna z internetu.

## Aktualizacja

```bash
cd /opt/grodzisko && git pull && docker compose up -d --build
```

Obszary i pobrane chmury są w wolumenie `grodzisko_grodzisko-data` i przetrwają aktualizację.

## Miejsce i pamięć

Chmury punktów zajmują najwyżej 30 GB. Inny limit: `GRODZISKO_LAZ_GB=20` w `.env`. Program zostawia też
zawsze 2 GB wolnego miejsca na dysku. Kontener dostaje do 5 GB pamięci i 4 rdzenie.
