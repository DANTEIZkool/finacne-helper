"""School Contracts: local web server, JSON storage, logins, Gmail alerts.

Run: python3 server.py  then open http://127.0.0.1:8765
"""
import hashlib
import hmac
import io
import json
import os
import secrets
import socket
import smtplib
import ssl
import subprocess
import tempfile
import threading
import time
import urllib.request
import xml.etree.ElementTree as ET
import zipfile
from datetime import date, timedelta
from email.message import EmailMessage
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

ROOT = Path(__file__).resolve().parent
STATIC = ROOT / "static"
DATA_DIR = ROOT / "data"
DATA_FILE = DATA_DIR / "data.json"
CONFIG_FILE = DATA_DIR / "config.json"
SAMPLE_FILE = ROOT / "seed" / "sample.json"
PORT = int(os.environ.get("FH_PORT", "8765"))
HOST = os.environ.get("FH_HOST", "0.0.0.0")
CHECK_EVERY_SECONDS = 3600
OLLAMA_URL = os.environ.get("FH_OLLAMA_URL", "http://127.0.0.1:11434")
OLLAMA_MODEL = os.environ.get("FH_OLLAMA_MODEL", "llama3.2:3b")
SCAN_MAX_BYTES = 20 * 1024 * 1024
SCAN_PAGES = 5

lock = threading.Lock()

DEFAULT_DATA = {
    "settings": {"currency": "AED", "dueSoonDays": 3, "reminderDays": 90, "criticalDays": 30},
    "locations": [],
    "items": [],
    "spending": [],
    "sent": {},
    "read": {},
}
DEFAULT_CONFIG = {"gmail": "", "appPassword": "", "emailOn": False, "users": [], "sessions": [], "allowNewLogins": True}
OWNER = {"username": "owner", "name": "Owner", "role": "admin"}
ROLE_RANK = {"view": 0, "edit": 1, "admin": 2}
# Logins can only be made or changed from the main computer, never by someone signed in.
OWNER_ONLY = {"/api/users", "/api/users/delete", "/api/sessions/delete", "/api/access"}


def read_json(path, default):
    if not path.exists():
        return json.loads(json.dumps(default))
    return json.loads(path.read_text())


def write_json(path, value, private=False):
    DATA_DIR.mkdir(exist_ok=True)
    tmp = path.with_suffix(".tmp")
    tmp.write_text(json.dumps(value, indent=2))
    if private:
        os.chmod(tmp, 0o600)
    tmp.replace(path)


def parse_day(s):
    return date.fromisoformat(s) if s else None


def status_of(item, settings, today):
    if item.get("closed"):
        return "closed"
    end = parse_day(item.get("due"))
    if end is None:
        return "noEnd"
    left = (end - today).days
    if left < 0:
        return "expired"
    if item.get("kind") == "bill":
        return "dueSoon" if left <= settings["dueSoonDays"] else "active"
    reminder = item.get("reminderDays") or settings["reminderDays"]
    if left <= settings["criticalDays"]:
        return "critical"
    if left <= reminder:
        return "renewal"
    return "active"


def month_spend(data, today):
    """Spending entries plus bills due this month, per location."""
    prefix = today.isoformat()[:7]
    totals = {}
    for s in data["spending"]:
        if s["date"].startswith(prefix):
            totals[s["location"]] = totals.get(s["location"], 0) + float(s["amount"])
    for it in data["items"]:
        if it.get("kind") == "bill" and not it.get("closed") and (it.get("due") or "").startswith(prefix):
            totals[it["location"]] = totals.get(it["location"], 0) + float(it.get("amount") or 0)
    return totals


def compute_alerts(data, today):
    """Each alert has a key so it is emailed and marked read once, not on every check."""
    st = data["settings"]
    cur = st["currency"]
    alerts = []
    for it in data["items"]:
        status = status_of(it, st, today)
        end = parse_day(it.get("due"))
        if end is None or it.get("closed"):
            continue
        left = (end - today).days
        base = {"itemId": it["id"], "date": it["due"]}
        if 0 <= left <= st["dueSoonDays"]:
            when = "today" if left == 0 else ("tomorrow" if left == 1 else f"in {left} days")
            alerts.append({**base, "type": "due", "key": f"due:{it['id']}:{it['due']}",
                           "title": f"{it['name']} due {when}",
                           "body": f"{fmt(it.get('amount'), cur)} on {nice(end)}"})
        elif status in ("renewal", "critical"):
            alerts.append({**base, "type": status, "key": f"{status}:{it['id']}:{it['due']}",
                           "title": f"{it['name']}: {'critical' if status == 'critical' else 'renewal due'}",
                           "body": f"{it.get('location', '')}, ends {nice(end)}, {left} days left"})
        elif status == "expired":
            alerts.append({**base, "type": "expired", "key": f"expired:{it['id']}:{it['due']}",
                           "title": f"{it['name']} expired",
                           "body": f"{it.get('location', '')}, ended {nice(end)}"})
    spent = month_spend(data, today)
    month = today.isoformat()[:7]
    for loc in data["locations"]:
        budget = loc.get("budget")
        if budget and spent.get(loc["name"], 0) > float(budget):
            alerts.append({"type": "budget", "key": f"budget:{loc['name']}:{month}", "date": today.isoformat(),
                           "title": f"{loc['name']} over budget",
                           "body": f"{fmt(spent[loc['name']], cur)} of {fmt(budget, cur)} this month"})
    return alerts


def hash_password(code, salt=None):
    salt = salt or secrets.token_hex(16)
    return salt + "$" + hashlib.pbkdf2_hmac("sha256", code.encode(), bytes.fromhex(salt), 200_000).hex()


def check_password(code, stored):
    salt, _, _ = stored.partition("$")
    return bool(stored) and hmac.compare_digest(hash_password(code, salt), stored)


def load_config():
    cfg = {**DEFAULT_CONFIG, **read_json(CONFIG_FILE, DEFAULT_CONFIG)}
    # Sessions from the old single-passcode version were plain strings with no user.
    cfg["sessions"] = [x for x in cfg["sessions"] if isinstance(x, dict)]
    return cfg


def device_name(ua):
    os_name = next((n for k, n in (("Windows", "Windows"), ("iPhone", "iPhone"), ("iPad", "iPad"), ("Android", "Android"),
                                   ("Mac OS", "Mac"), ("CrOS", "Chromebook"), ("Linux", "Linux")) if k in ua), "Unknown device")
    browser = next((n for k, n in (("Edg/", "Edge"), ("OPR/", "Opera"), ("Firefox/", "Firefox"), ("Chrome/", "Chrome"),
                                   ("Safari/", "Safari")) if k in ua), "")
    return f"{browser} on {os_name}" if browser else os_name


def lan_url():
    with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as s:
        try:
            s.connect(("192.0.2.1", 9))  # UDP connect sends nothing; it only picks the outgoing interface
            return f"http://{s.getsockname()[0]}:{PORT}"
        except OSError:
            return None


def alerts_view(data):
    """Alerts plus whether each was read in the app or already emailed."""
    read, sent = data.get("read", {}), data.get("sent", {})
    return [{**a, "read": a["key"] in read, "emailed": sent.get(a["key"])} for a in compute_alerts(data, date.today())]


XL_NS = {"m": "http://schemas.openxmlformats.org/spreadsheetml/2006/main"}
XL_DATE_FORMATS = {14, 15, 16, 17, 22}  # built-in Excel date formats; custom ones are checked by pattern


def col_index(ref):
    n = 0
    for ch in ref:
        if not ch.isalpha():
            break
        n = n * 26 + ord(ch.upper()) - 64
    return n - 1


def read_xlsx(raw):
    """First sheet of an .xlsx as a list of rows of strings. Date cells become YYYY-MM-DD."""
    z = zipfile.ZipFile(io.BytesIO(raw))
    shared = []
    if "xl/sharedStrings.xml" in z.namelist():
        for si in ET.fromstring(z.read("xl/sharedStrings.xml")).findall("m:si", XL_NS):
            shared.append("".join(t.text or "" for t in si.iter(f"{{{XL_NS['m']}}}t")))
    date_styles = set()
    if "xl/styles.xml" in z.namelist():
        styles = ET.fromstring(z.read("xl/styles.xml"))
        custom = {int(f.get("numFmtId")): f.get("formatCode", "").lower() for f in styles.findall("m:numFmts/m:numFmt", XL_NS)}
        for i, xf in enumerate(styles.findall("m:cellXfs/m:xf", XL_NS)):
            fid = int(xf.get("numFmtId", 0))
            code = custom.get(fid, "")
            if fid in XL_DATE_FORMATS or ("d" in code and "y" in code):
                date_styles.add(i)
    sheets = sorted(n for n in z.namelist() if n.startswith("xl/worksheets/sheet"))
    sheet = ET.fromstring(z.read(sheets[0]))
    rows = []
    for r in sheet.iter(f"{{{XL_NS['m']}}}row"):
        row = []
        for c in r.findall("m:c", XL_NS):
            i = col_index(c.get("r", ""))
            while len(row) < i:
                row.append("")
            v = c.find("m:v", XL_NS)
            t = c.get("t")
            if t == "s" and v is not None:
                val = shared[int(v.text)]
            elif t == "inlineStr":
                val = "".join(x.text or "" for x in c.iter(f"{{{XL_NS['m']}}}t"))
            elif v is None:
                val = ""
            elif int(c.get("s", 0)) in date_styles:
                val = (date(1899, 12, 30) + timedelta(days=int(float(v.text)))).isoformat()
            else:
                val = v.text
            row.append(val)
        if any(x.strip() for x in row):
            rows.append(row)
    return rows


def ocr(path):
    return subprocess.run(["tesseract", str(path), "stdout"], capture_output=True, timeout=90).stdout.decode("utf-8", "replace")


def file_text(raw):
    with tempfile.TemporaryDirectory() as tmp:
        src = Path(tmp) / "in"
        src.write_bytes(raw)
        if raw[:5] != b"%PDF-":
            return ocr(src)
        pages = ["-l", str(SCAN_PAGES)]
        text = subprocess.run(["pdftotext", "-layout", *pages, str(src), "-"], capture_output=True, timeout=60).stdout.decode("utf-8", "replace")
        if len(text.strip()) >= 40:
            return text
        subprocess.run(["pdftoppm", "-r", "200", "-png", *pages, str(src), str(Path(tmp) / "p")], capture_output=True, timeout=120)
        return "\n".join(ocr(png) for png in sorted(Path(tmp).glob("p*.png")))


def contract_fields(text, locations):
    schema = {"type": "object", "required": ["name", "amount", "startDate", "endDate", "terms"], "properties": {
        "name": {"type": "string"}, "amount": {"type": "number"}, "startDate": {"type": "string"}, "endDate": {"type": "string"}, "terms": {"type": "string"}}}
    prompt = (
        "Below is the text of a contract. Reply with JSON only.\n"
        "name: the supplier or service the contract is for, in a few words.\n"
        "amount: the total contract value as a number, 0 if not stated.\n"
        "startDate: the date the contract starts, as YYYY-MM-DD, empty if not stated.\n"
        "endDate: the date the contract ends or expires, as YYYY-MM-DD, empty if not stated.\n"
        "terms: every major term the contract states, one per line as 'Label: detail'. Cover payment terms and schedule, "
        "notice period, renewal, termination, penalties, scope of work and other key obligations. Leave out what is not stated.\n\n"
        "Contract text:\n" + text[:12000])
    body = {"model": OLLAMA_MODEL, "prompt": prompt, "stream": False, "format": schema, "options": {"temperature": 0, "num_ctx": 8192}}
    req = urllib.request.Request(OLLAMA_URL + "/api/generate", json.dumps(body).encode(), {"Content-Type": "application/json"})
    with urllib.request.urlopen(req, timeout=180) as r:
        out = json.loads(json.loads(r.read())["response"])
    digits = "".join(c for c in text if not c.isspace() and c != ",")
    try:
        amount = float(out.get("amount") or 0)
    except (TypeError, ValueError):
        amount = 0
    if amount <= 0 or str(int(amount)) not in digits:
        amount = None
    days = {}
    for key, field in (("start", "startDate"), ("due", "endDate")):
        try:
            day = date.fromisoformat(str(out.get(field))[:10])
        except ValueError:
            continue
        if str(day.year) in text:
            days[key] = day.isoformat()
    low = text.lower()
    return {
        "name": str(out.get("name") or "").strip()[:120],
        "amount": amount,
        "start": days.get("start"),
        "due": days.get("due"),
        "terms": str(out.get("terms") or "").strip()[:4000],
        "location": next((l["name"] for l in locations if l["name"].lower() in low), None),
    }


def nice(d):
    return f"{d.day} {d:%b %Y}"


def fmt(n, cur):
    return f"{float(n or 0):,.2f} {cur}"


def send_email(cfg, subject, body):
    msg = EmailMessage()
    msg["From"] = cfg["gmail"]
    msg["To"] = cfg["gmail"]
    msg["Subject"] = subject
    msg.set_content(body)
    with smtplib.SMTP_SSL("smtp.gmail.com", 465, context=ssl.create_default_context(), timeout=20) as s:
        s.login(cfg["gmail"], cfg["appPassword"].replace(" ", ""))
        s.send_message(msg)


def check_and_email():
    with lock:
        if not DATA_FILE.exists():
            return 0
        data = read_json(DATA_FILE, DEFAULT_DATA)
        cfg = load_config()
        if not (cfg["emailOn"] and cfg["gmail"] and cfg["appPassword"]):
            return 0
        new = [a for a in compute_alerts(data, date.today()) if a["key"] not in data["sent"]]
        if not new:
            return 0
        subject = new[0]["title"] if len(new) == 1 else f"{len(new)} finance alerts"
        body = "\n\n".join(f"{a['title']}\n{a['body']}" for a in new)
        send_email(cfg, subject, body)
        stamp = date.today().isoformat()
        for a in new:
            data["sent"][a["key"]] = stamp
        # Drop old keys so the file does not grow forever.
        cutoff = (date.today() - timedelta(days=400)).isoformat()
        for log in ("sent", "read"):
            data[log] = {k: v for k, v in data.get(log, {}).items() if v >= cutoff}
        write_json(DATA_FILE, data)
        return len(new)


def checker_loop():
    while True:
        try:
            check_and_email()
        except (OSError, smtplib.SMTPException) as e:
            print(f"email check failed: {e}", flush=True)
        time.sleep(CHECK_EVERY_SECONDS)


class Handler(SimpleHTTPRequestHandler):
    user = None

    def __init__(self, *a, **kw):
        super().__init__(*a, directory=str(STATIC), **kw)

    def log_message(self, *a):
        pass

    def end_headers(self):
        # Revalidate every file so an update shows up on a normal reload.
        self.send_header("Cache-Control", "no-cache")
        super().end_headers()

    def send_json(self, value, code=200, cookie=None):
        body = json.dumps(value).encode()
        self.send_response(code)
        if cookie:
            self.send_header("Set-Cookie", cookie)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def read_body(self):
        n = int(self.headers.get("Content-Length") or 0)
        return json.loads(self.rfile.read(n) or b"{}")

    def public_config(self):
        cfg = load_config()
        return {"gmail": cfg["gmail"], "emailOn": cfg["emailOn"], "hasPassword": bool(cfg["appPassword"]),
                "isLocal": self.is_local(), "lanUrl": lan_url()}

    def is_local(self):
        # A tunnel would also connect from localhost, so forwarded requests count as remote.
        forwarded = any(h in self.headers for h in ("X-Forwarded-For", "Cf-Connecting-Ip", "Forwarded"))
        return self.client_address[0] in ("127.0.0.1", "::1") and not forwarded

    def session_id(self):
        jar = dict(c.strip().split("=", 1) for c in self.headers.get("Cookie", "").split(";") if "=" in c)
        token = jar.get("fh_session", "")
        return hashlib.sha256(token.encode()).hexdigest() if token else ""

    def current_user(self):
        """The owner on this computer needs no login; other devices need a session from /api/login."""
        if self.is_local():
            return OWNER
        sid = self.session_id()
        cfg = load_config()
        for sess in cfg["sessions"]:
            if sess["id"] == sid:
                user = next((u for u in cfg["users"] if u["username"] == sess["user"]), None)
                if user and sess.get("seen") != date.today().isoformat():
                    with lock:
                        sess["seen"] = date.today().isoformat()
                        write_json(CONFIG_FILE, cfg, private=True)
                return user
        return None

    def allowed(self, need="view"):
        """Static files are public; every /api call checks the user's role."""
        if not self.path.startswith("/api/") or self.path == "/api/login":
            return True
        self.user = self.current_user()
        if self.user is None:
            self.send_json({"error": "Login needed", "login": True}, 401)
            return False
        if ROLE_RANK[self.user["role"]] < ROLE_RANK[need]:
            self.send_json({"error": "You do not have access to that"}, 403)
            return False
        return True

    def me(self):
        return {"username": self.user["username"], "name": self.user["name"], "role": self.user["role"], "isLocal": self.is_local()}

    def people(self):
        cfg = load_config()
        mine = self.session_id()
        return {
            "users": [{k: u[k] for k in ("username", "name", "role")} for u in cfg["users"]],
            "sessions": [{"id": x["id"][:12], "user": x["user"], "device": x.get("device", ""), "since": x.get("since"),
                          "seen": x.get("seen"), "current": x["id"] == mine} for x in cfg["sessions"]],
            "allowNewLogins": cfg["allowNewLogins"],
        }

    def do_GET(self):
        if not self.allowed():
            return
        if self.path == "/api/data":
            if not DATA_FILE.exists():
                return self.send_json({"setup": True, "me": self.me(), "email": self.public_config()})
            with lock:
                data = read_json(DATA_FILE, DEFAULT_DATA)
            data["alerts"] = alerts_view(data)
            data["me"] = self.me()
            if self.user["role"] == "admin":
                data["email"] = self.public_config()
                if self.is_local():
                    data["people"] = self.people()
            data.pop("sent", None)
            data.pop("read", None)
            return self.send_json(data)
        return super().do_GET()

    def do_PUT(self):
        if not self.allowed("edit"):
            return
        if self.path != "/api/data":
            return self.send_json({"error": "Not found"}, 404)
        incoming = self.read_body()
        with lock:
            data = read_json(DATA_FILE, DEFAULT_DATA)
            keys = ("settings", "locations", "items", "spending") if self.user["role"] == "admin" else ("locations", "items", "spending")
            for k in keys:
                if k in incoming:
                    data[k] = incoming[k]
            write_json(DATA_FILE, data)
        self.send_json({"ok": True, "alerts": alerts_view(data)})

    def do_POST(self):
        need = {"/api/alerts/read": "view", "/api/logout": "view", "/api/xlsx": "edit", "/api/scan": "edit"}.get(self.path, "admin")
        if not self.allowed(need):
            return
        if self.path in OWNER_ONLY and not self.is_local():
            return self.send_json({"error": "Only the main computer can manage people"}, 403)
        if self.path == "/api/login":
            body = self.read_body()
            username = str(body.get("username", "")).strip().lower()
            with lock:
                cfg = load_config()
                user = next((u for u in cfg["users"] if u["username"] == username), None)
                if not user or not check_password(str(body.get("password", "")), user["password"]):
                    time.sleep(1)  # slows down guessing
                    return self.send_json({"error": "Wrong username or password"}, 401)
                if not cfg["allowNewLogins"]:
                    return self.send_json({"error": "New sign-ins are turned off. Ask the owner to allow them."}, 403)
                token = secrets.token_urlsafe(32)
                today = date.today().isoformat()
                cfg["sessions"] = cfg["sessions"][-49:] + [{"id": hashlib.sha256(token.encode()).hexdigest(), "user": username,
                                                            "device": device_name(self.headers.get("User-Agent", "")), "since": today, "seen": today}]
                write_json(CONFIG_FILE, cfg, private=True)
            secure = "; Secure" if self.headers.get("X-Forwarded-Proto") == "https" else ""
            return self.send_json({"ok": True}, cookie=f"fh_session={token}; Path=/; Max-Age=31536000; HttpOnly; SameSite=Lax{secure}")
        if self.path == "/api/logout":
            sid = self.session_id()
            with lock:
                cfg = load_config()
                cfg["sessions"] = [x for x in cfg["sessions"] if x["id"] != sid]
                write_json(CONFIG_FILE, cfg, private=True)
            return self.send_json({"ok": True}, cookie="fh_session=; Path=/; Max-Age=0")
        if self.path == "/api/users":
            body = self.read_body()
            username = str(body.get("username", "")).strip().lower()
            if not username.replace(".", "").replace("_", "").isalnum() or body.get("role") not in ROLE_RANK:
                return self.send_json({"error": "Use letters and numbers for the username"}, 400)
            with lock:
                cfg = load_config()
                user = next((u for u in cfg["users"] if u["username"] == username), None)
                password = str(body.get("password", ""))
                if (password or not user) and len(password) < 10:
                    return self.send_json({"error": "Password needs at least 10 characters"}, 400)
                if not user:
                    user = {"username": username}
                    cfg["users"].append(user)
                user["name"] = str(body.get("name") or username).strip()
                user["role"] = body["role"]
                if password:
                    user["password"] = hash_password(password)
                    cfg["sessions"] = [x for x in cfg["sessions"] if x["user"] != username]  # new password signs them out
                write_json(CONFIG_FILE, cfg, private=True)
            return self.send_json(self.people())
        if self.path == "/api/users/delete":
            username = self.read_body().get("username")
            with lock:
                cfg = load_config()
                cfg["users"] = [u for u in cfg["users"] if u["username"] != username]
                cfg["sessions"] = [x for x in cfg["sessions"] if x["user"] != username]
                write_json(CONFIG_FILE, cfg, private=True)
            return self.send_json(self.people())
        if self.path == "/api/sessions/delete":
            sid = self.read_body().get("id", "")
            with lock:
                cfg = load_config()
                cfg["sessions"] = [x for x in cfg["sessions"] if not x["id"].startswith(sid) or not sid]
                write_json(CONFIG_FILE, cfg, private=True)
            return self.send_json(self.people())
        if self.path == "/api/access":
            with lock:
                cfg = load_config()
                cfg["allowNewLogins"] = bool(self.read_body().get("allowNewLogins"))
                write_json(CONFIG_FILE, cfg, private=True)
            return self.send_json(self.people())
        if self.path == "/api/setup":
            body = self.read_body()
            with lock:
                data = read_json(SAMPLE_FILE, DEFAULT_DATA) if body.get("sample") else read_json(DATA_FILE, DEFAULT_DATA)
                if not body.get("sample"):
                    data["settings"].update(body.get("settings", {}))
                    data["locations"] = [{"name": n, "budget": None} for n in body.get("locations", [])]
                data.setdefault("sent", {})
                data.setdefault("read", {})
                write_json(DATA_FILE, data)
            return self.send_json({"ok": True})
        if self.path == "/api/reset":
            with lock:
                DATA_FILE.unlink(missing_ok=True)
                CONFIG_FILE.unlink(missing_ok=True)
            return self.send_json({"ok": True})
        if self.path == "/api/alerts/read":
            keys = self.read_body().get("keys", [])
            with lock:
                data = read_json(DATA_FILE, DEFAULT_DATA)
                stamp = date.today().isoformat()
                read = data.setdefault("read", {})
                for k in keys:
                    read[k] = stamp
                write_json(DATA_FILE, data)
            return self.send_json({"alerts": alerts_view(data)})
        if self.path == "/api/xlsx":
            n = int(self.headers.get("Content-Length") or 0)
            try:
                return self.send_json({"rows": read_xlsx(self.rfile.read(n))})
            except (zipfile.BadZipFile, KeyError, ET.ParseError):
                return self.send_json({"error": "Could not read that file. Save it as .xlsx or .csv and try again."}, 400)
        if self.path == "/api/scan":
            n = int(self.headers.get("Content-Length") or 0)
            if n > SCAN_MAX_BYTES:
                return self.send_json({"error": "File is too large (20 MB at most)"}, 413)
            try:
                text = file_text(self.rfile.read(n))
            except (OSError, subprocess.SubprocessError):
                return self.send_json({"error": "Could not read that file"}, 400)
            if len(text.strip()) < 40:
                return self.send_json({"error": "No text found in that file"}, 400)
            with lock:
                locations = read_json(DATA_FILE, DEFAULT_DATA)["locations"]
            try:
                return self.send_json({"fields": contract_fields(text, locations)})
            except (OSError, ValueError, KeyError):
                return self.send_json({"error": "Could not pick out the details"}, 502)
        if self.path == "/api/email":
            body = self.read_body()
            with lock:
                cfg = load_config()
                cfg["gmail"] = body.get("gmail", cfg["gmail"]).strip()
                if body.get("appPassword"):
                    cfg["appPassword"] = body["appPassword"].strip()
                cfg["emailOn"] = bool(body.get("emailOn", cfg["emailOn"]))
                write_json(CONFIG_FILE, cfg, private=True)
            return self.send_json(self.public_config())
        if self.path == "/api/email/test":
            cfg = load_config()
            if not (cfg["gmail"] and cfg["appPassword"]):
                return self.send_json({"error": "Add your Gmail and app password first"}, 400)
            try:
                send_email(cfg, "School Contracts test", "Email alerts are working.")
            except smtplib.SMTPAuthenticationError:
                return self.send_json({"error": "Gmail refused the login. Check the app password."}, 400)
            except (OSError, smtplib.SMTPException) as e:
                return self.send_json({"error": f"Failed: {e}"}, 502)
            return self.send_json({"ok": True})
        if self.path == "/api/email/check":
            try:
                return self.send_json({"sent": check_and_email()})
            except (OSError, smtplib.SMTPException) as e:
                return self.send_json({"error": f"Failed: {e}"}, 502)
        self.send_json({"error": "Not found"}, 404)


if __name__ == "__main__":
    threading.Thread(target=checker_loop, daemon=True).start()
    print(f"Running on http://127.0.0.1:{PORT} (other devices: {lan_url()})", flush=True)
    ThreadingHTTPServer((HOST, PORT), Handler).serve_forever()
