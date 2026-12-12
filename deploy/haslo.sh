#!/usr/bin/env bash
# Ustawia nazwę użytkownika i hasło do strony, a potem przeładowuje Caddy. Uruchom ponownie, żeby zmienić hasło.
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
site=${SOPHIA_DIR:-/opt/sophia}/proxy/sites/karolina.caddy
cd "${SOPHIA_DIR:-/opt/sophia}"

read -rp "Nazwa użytkownika: " user
[[ $user =~ ^[A-Za-z0-9._-]+$ ]] || { echo "Użyj liter bez ogonków, cyfr, kropki, - lub _."; exit 1; }
read -rsp "Hasło (co najmniej 10 znaków, nie będzie widoczne): " pass; echo
read -rsp "Powtórz hasło: " again; echo
[[ $pass == "$again" ]] || { echo "Hasła się różnią. Nic nie zmieniłem."; exit 1; }
[[ ${#pass} -ge 10 ]] || { echo "Hasło jest za krótkie. Nic nie zmieniłem."; exit 1; }

hash=$(docker compose exec -T proxy caddy hash-password <<<"$pass" | tr -d '\r\n')
[[ $hash == '$2'* ]] || { echo "Caddy nie utworzył skrótu hasła. Nic nie zmieniłem."; exit 1; }

old=$(mktemp); trap 'rm -f "$old"' EXIT
[[ -f $site ]] && cp "$site" "$old"
text=$(<"$here/karolina.caddy")
printf '%s\n' "${text//WSTAW_NAZWE WSTAW_SKROT_HASLA/$user $hash}" > "$site"
chmod 640 "$site"

# błędny plik zatrzymałby przy restarcie także Sophię, więc najpierw sprawdzenie
if docker compose exec -T proxy caddy validate --config /etc/caddy/Caddyfile >/dev/null 2>&1 &&
   docker compose exec -T proxy caddy reload --config /etc/caddy/Caddyfile >/dev/null 2>&1; then
  echo "Gotowe: https://karolina.giswgorach.pl (certyfikat może potrzebować minuty)."
else
  if [[ -s $old ]]; then cat "$old" > "$site"; else rm -f "$site"; fi
  echo "Caddy odrzucił konfigurację. Przywróciłem poprzedni stan."; exit 1
fi
