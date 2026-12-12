"""Konta: oglądać może każdy, dodawać i zmieniać obszary tylko zalogowani.

Włącza je GRODZISKO_LOGIN=1. Bez tej zmiennej (program na własnym komputerze) wszystko wolno od razu.
Administrator może wszystko. Wspólne konto „gosc” zarządza tylko obszarami dodanymi przez gości.
"""
from __future__ import annotations

import base64
import getpass
import hashlib
import hmac
import json
import os
import re
import secrets
import threading
import time
from collections import defaultdict, deque

from . import areas

REQUIRED = os.environ.get("GRODZISKO_LOGIN", "") not in ("", "0")
FILE = areas.DATA / "accounts.json"
COOKIE = "grodzisko"
DAYS = 60
GUEST = "gosc"
MIN_ADMIN, MIN_GUEST = 10, 4

# krótkie hasło gościa da się zgadywać, więc liczba prób jest ograniczona: z jednego adresu i łącznie na konto
PER_ADDRESS, PER_ACCOUNT, WINDOW = 8, 100, 900
_failed: dict[str, deque] = defaultdict(deque)
_lock = threading.Lock()


class LoginError(ValueError):
    pass


def _read() -> dict:
    try:
        return json.loads(FILE.read_text("utf8"))
    except FileNotFoundError:
        return {"secret": "", "users": {}}


def _write(data: dict):
    FILE.parent.mkdir(parents=True, exist_ok=True)
    data["secret"] = data["secret"] or secrets.token_hex(32)
    tmp = FILE.with_suffix(".tmp")
    tmp.write_text(json.dumps(data, indent=1), "utf8")
    os.chmod(tmp, 0o600)
    os.replace(tmp, FILE)


def _hash(password: str, salt: bytes) -> str:
    return base64.b64encode(hashlib.scrypt(password.encode(), salt=salt, n=2 ** 14, r=8, p=1)).decode()


def _name(text: str) -> str:
    name = text.strip().lower()
    return GUEST if name in ("gość", "gosć", "gość") else name


def set_password(name: str, role: str, password: str | None):
    """Nowe hasło (None usuwa konto). Wylogowuje wszystkich, którzy korzystali z poprzedniego."""
    with _lock:
        data = _read()
        if role == "admin":            # jest jeden administrator; nowa nazwa zastępuje starą
            data["users"] = {n: u for n, u in data["users"].items() if u["role"] != "admin"}
        data["users"].pop(name, None)
        if password is not None:
            salt = secrets.token_bytes(16)
            data["users"][name] = {"role": role, "salt": salt.hex(), "hash": _hash(password, salt)}
        _write(data)
        _failed.pop("konto " + name, None)


def set_guest(password: str):
    if password and len(password) < MIN_GUEST:
        raise LoginError(f"Hasło gościa musi mieć co najmniej {MIN_GUEST} znaki.")
    set_password(GUEST, "guest", password or None)


def has_guest() -> bool:
    return GUEST in _read()["users"]


def _sign(data: dict, name: str, until: int) -> str:
    # skrót hasła w podpisie sprawia, że zmiana hasła unieważnia stare logowania
    key = (data["secret"] + data["users"][name]["hash"]).encode()
    return hmac.new(key, f"{name}|{until}".encode(), "sha256").hexdigest()


def _blocked(key: str, limit: int) -> bool:
    tries, now = _failed[key], time.time()
    while tries and tries[0] < now - WINDOW:
        tries.popleft()
    if not tries:
        _failed.pop(key)
    return len(tries) >= limit


def login(name: str, password: str, address: str) -> str:
    """Zwraca wartość ciasteczka."""
    name, keys = _name(name), ("adres " + address, "konto " + _name(name))
    data = _read()
    user = data["users"].get(name)
    with _lock:
        if _blocked(keys[0], PER_ADDRESS) or _blocked(keys[1], PER_ACCOUNT):
            raise LoginError("Za dużo nieudanych prób. Spróbuj ponownie za kwadrans.")
        for k in keys[:2 if user else 1]:      # próba liczy się od razu, żeby równoległe nie ominęły limitu
            _failed[k].append(time.time())
    good = _hash(password, bytes.fromhex(user["salt"]) if user else b"-" * 16)
    if not user or not hmac.compare_digest(good, user["hash"]):
        raise LoginError("Zła nazwa użytkownika albo hasło.")
    with _lock:
        _failed.pop(keys[0], None)
        if _failed.get(keys[1]):
            _failed[keys[1]].pop()
    until = int(time.time()) + DAYS * 86400
    return f"{name}|{until}|{_sign(data, name, until)}"


def role(cookie: str | None) -> str | None:
    """„admin”, „guest” albo None (tylko oglądanie)."""
    if not REQUIRED:
        return "admin"
    name, until, sign = (cookie or "").split("|") if (cookie or "").count("|") == 2 else ("", "", "")
    data = _read()
    if name not in data["users"] or not until.isdecimal() or int(until) < time.time():
        return None
    return data["users"][name]["role"] if hmac.compare_digest(sign.encode(), _sign(data, name, int(until)).encode()) else None


def main():
    """`python -m app.accounts` ustawia nazwę i hasło administratora."""
    name = input("Nazwa administratora: ").strip().lower()
    if not re.fullmatch(r"[a-z0-9._-]{2,40}", name) or name == GUEST:
        raise SystemExit(f"Użyj liter bez ogonków, cyfr, kropki, - lub _ (nazwa „{GUEST}” jest zajęta).")
    password = getpass.getpass(f"Hasło (co najmniej {MIN_ADMIN} znaków, nie będzie widoczne): ")
    if len(password) < MIN_ADMIN:
        raise SystemExit("Hasło jest za krótkie. Nic nie zmieniłem.")
    if password != getpass.getpass("Powtórz hasło: "):
        raise SystemExit("Hasła się różnią. Nic nie zmieniłem.")
    set_password(name, "admin", password)
    print("Gotowe. Hasło gościa ustawisz na stronie, po zalogowaniu.")


if __name__ == "__main__":
    main()
