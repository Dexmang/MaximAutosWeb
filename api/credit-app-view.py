from http.server import BaseHTTPRequestHandler
import hashlib
import hmac
import html
import json
import os
import urllib.parse
import sys
import urllib.request
from datetime import datetime

from cryptography.fernet import Fernet


def _verify_sig(blob_url: str, sig: str) -> bool:
    key = os.environ["CREDIT_APP_KEY"].encode()
    expected = hmac.new(key, blob_url.encode(), hashlib.sha256).hexdigest()
    return hmac.compare_digest(expected, sig)


def _fetch_and_decrypt(blob_url: str) -> dict:
    token = os.environ.get("BLOB_READ_WRITE_TOKEN", "")
    req = urllib.request.Request(
        blob_url,
        headers={"Authorization": f"Bearer {token}"} if token else {},
    )
    with urllib.request.urlopen(req, timeout=15) as resp:
        raw = resp.read()
    key = os.environ["CREDIT_APP_KEY"].encode()
    return json.loads(Fernet(key).decrypt(raw))


def _fmt_dob(value) -> str:
    # Blob stores ISO YYYY-MM-DD (dc_credit_fill.py depends on it); Jerry reads MMDDYYYY.
    if not value:
        return value
    try:
        return datetime.strptime(str(value), "%Y-%m-%d").strftime("%m%d%Y")
    except ValueError:
        return value


def _esc(value) -> str:
    # Every value here was typed by a website visitor: escape it before it reaches Jerry's browser.
    return html.escape(str(value), quote=True)


def _money(value) -> str:
    try:
        return f"${float(str(value).replace(',', '')):,.0f}"
    except (TypeError, ValueError):
        return str(value)


def _row(label: str, value) -> str:
    v = _esc(value) if value not in (None, "", "None") else "<span style='color:#bbb'>none</span>"
    return f"<tr><td style='color:#666;padding:6px 12px 6px 0;white-space:nowrap;vertical-align:top'>{_esc(label)}</td><td style='padding:6px 0'><b>{v}</b></td></tr>"


def _section(title: str) -> str:
    return f"<tr><td colspan='2' style='padding:18px 0 6px;font-size:13px;font-weight:700;letter-spacing:.08em;text-transform:uppercase;color:#0a2540;border-bottom:2px solid #0a2540'>{_esc(title)}</td></tr>"


def _ssn(value) -> str:
    s = str(value or "").replace("-", "").strip()
    return f"{s[:3]}-{s[3:5]}-{s[5:]}" if len(s) == 9 else str(value or "")


# Field order follows the DealerCenter Credit App tab, top to bottom, so Jerry (or Claude)
# keys it straight down. Names: businesses/maxim-autos/operations/finance/credit-app-fields.md
MONEY = {"monthly_housing", "monthly_income", "other_income", "vehicle_price", "vehicle_down_payment", "trade_payoff"}


def _person(p: str, title: str, data: dict) -> list:
    g = lambda k: data.get(f"{p}_{k}")
    def tm(y, m):
        y, m = g(y), g(m)
        if y in (None, "") and m in (None, ""):
            return ""
        return f"{y or 0} yr {m or 0} mo"
    rows = [_section(f"{title}: personal")]
    if p == "cobuyer":
        rows.append(_row("Relationship to buyer", g("relationship")))
    rows += [
        _row("First name", g("first_name")),
        _row("Middle name", g("middle_name")),
        _row("Last name", g("last_name")),
        _row("Suffix", g("suffix")),
        _row("Date of birth", _fmt_dob(g("dob"))),
        _row("SSN", _ssn(g("ssn"))),
        _row("ID", f"US Driver's License, {g('dl_state') or 'state not given'}"),
        _row("DL number", g("dl_number")),
        _row("Cell phone", g("cell_phone")),
        _row("Home phone (old form)", g("home_phone")) if g("home_phone") else "",
        _row("Email", g("email")),
    ]
    same = p == "cobuyer" and g("same_address") == "yes"
    rows.append(_section(f"{title}: residence"))
    if same:
        rows.append(_row("Address", "Same as buyer"))
    else:
        rows += [
            _row("Street", g("address")),
            _row("Apt or unit", g("unit")),
            _row("City, state, ZIP", ", ".join(x for x in (g("city"), g("state"), g("zip")) if x)),
            _row("Address type", g("housing_type")),
            _row("Rent or mortgage", _money(g("monthly_housing")) if g("monthly_housing") not in (None, "") else ""),
            _row("Living since", tm("years_address", "months_address")),
        ]
    if g("prev_address"):
        rows += [
            _row("Previous street", g("prev_address")),
            _row("Previous apt or unit", g("prev_unit")),
            _row("Previous city, state, ZIP", ", ".join(x for x in (g("prev_city"), g("prev_state"), g("prev_zip")) if x)),
            _row("Previous time there", tm("prev_years_address", "prev_months_address")),
        ]
    rows += [
        _section(f"{title}: employment and income"),
        _row("Employment type", g("employment_status")),
        _row("Employer", g("employer")),
        _row("Occupation", g("title")),
        _row("Employer phone", g("employer_phone")),
        _row("Employer city, state", ", ".join(x for x in (g("employer_city"), g("employer_state")) if x)),
        _row("Employed since", tm("years_job", "months_job")),
        _row("Income type", g("income_type")),
        _row("Gross monthly income", _money(g("monthly_income")) if g("monthly_income") not in (None, "") else ""),
    ]
    if g("prev_employer"):
        rows += [
            _row("Previous employer", g("prev_employer")),
            _row("Previous occupation", g("prev_title")),
            _row("Previous time there", tm("prev_years_job", "prev_months_job")),
        ]
    if g("other_income") or g("other_income_source"):
        rows += [
            _row("Other monthly income", _money(g("other_income")) if g("other_income") else ""),
            _row("Other income source", g("other_income_source")),
        ]
    return [r for r in rows if r]


KNOWN_PREFIXES = ("buyer_", "cobuyer_", "vehicle_", "trade_", "ref1_", "ref2_", "ref3_")
KNOWN_KEYS = {"has_trade", "has_cobuyer", "credit_consent", "privacy_consent", "_meta", "_lang"}
SHOWN_SUFFIXES = {
    "first_name", "middle_name", "last_name", "suffix", "dob", "ssn", "dl_state", "dl_number", "cell_phone", "home_phone",
    "email", "same_address", "relationship", "address", "unit", "city", "state", "zip", "housing_type", "monthly_housing",
    "years_address", "months_address", "prev_address", "prev_unit", "prev_city", "prev_state", "prev_zip",
    "prev_years_address", "prev_months_address", "employment_status", "employer", "title", "employer_phone",
    "employer_city", "employer_state", "years_job", "months_job", "income_type", "monthly_income", "prev_employer",
    "prev_title", "prev_years_job", "prev_months_job", "other_income", "other_income_source",
}
SHOWN_OTHER = {"vehicle_stock", "vehicle_year", "vehicle_make", "vehicle_model", "vehicle_price", "vehicle_down_payment",
               "trade_year", "trade_make", "trade_model", "trade_mileage", "trade_vin", "trade_payoff", "trade_lienholder"}
NEVER_EXPORT = {"buyer_ssn", "cobuyer_ssn", "buyer_dl_number", "cobuyer_dl_number"}


def _render(data: dict, blob_name: str = "") -> str:
    has_co = data.get("has_cobuyer") == "yes" or any(data.get(k) for k in ("cobuyer_first_name", "cobuyer_last_name"))
    rows = _person("buyer", "Buyer", data)
    if has_co:
        rows += _person("cobuyer", "Second applicant", data)

    rows += [
        _section("Vehicle of interest"),
        _row("Stock", data.get("vehicle_stock")),
        _row("Vehicle", " ".join(str(data.get(k) or "") for k in ("vehicle_year", "vehicle_make", "vehicle_model")).strip()),
        _row("Price", _money(data.get("vehicle_price")) if data.get("vehicle_price") else ""),
        _row("Planned down payment", _money(data.get("vehicle_down_payment")) if data.get("vehicle_down_payment") else ""),
    ]
    if data.get("has_trade") == "yes" or any(data.get(k) for k in ("trade_make", "trade_model", "trade_vin")):
        rows += [
            _section("Trade in"),
            _row("Vehicle", " ".join(str(data.get(k) or "") for k in ("trade_year", "trade_make", "trade_model")).strip()),
            _row("Miles", data.get("trade_mileage")),
            _row("VIN", data.get("trade_vin")),
            _row("Payoff", _money(data.get("trade_payoff")) if data.get("trade_payoff") else ""),
            _row("Lienholder", data.get("trade_lienholder")),
        ]
    refs = [(data.get(f"ref{i}_name"), data.get(f"ref{i}_phone"), data.get(f"ref{i}_relationship")) for i in (1, 2, 3)]
    refs = [r for r in refs if r[0]]
    if refs:
        rows.append(_section("References"))
        for n, ph, rel in refs:
            rows.append(_row(rel or "Relationship not given", f"{n}, {ph or 'no phone'}"))

    extras = []
    for k, v in sorted(data.items()):
        if v in (None, "") or k in KNOWN_KEYS or k in SHOWN_OTHER:
            continue
        if k.startswith(("buyer_", "cobuyer_")) and k.split("_", 1)[1] in SHOWN_SUFFIXES:
            continue
        if k.startswith(("ref1_", "ref2_", "ref3_")):
            continue
        extras.append(_row(k, v))
    if extras:
        rows.append(_section("Other fields"))
        rows += extras

    meta = data.get("_meta") or {}
    rows.append(_section("Submission"))
    rows += [
        _row("Received (UTC)", meta.get("submitted_at")),
        _row("Credit pull authorized", "Yes, " + str(meta.get("consent_at") or "") if data.get("credit_consent") == "yes" else ("Old form: privacy box only" if data.get("privacy_consent") or meta else "")),
        _row("Language", data.get("_lang") or meta.get("lang")),
        _row("IP", meta.get("ip")),
        _row("Browser", meta.get("ua")),
        _row("Time on form", f"{int(meta['fill_ms']) // 1000}s" if meta.get("fill_ms") else ""),
    ]

    # Machine readable copy for db_tools/db_credit_apps.py import. SSN and DL numbers never leave the page this way.
    export = {k: v for k, v in data.items() if k not in NEVER_EXPORT and v not in (None, "")}
    export["blob_name"] = blob_name
    export_json = json.dumps(export, ensure_ascii=False).replace("</", "<\\/")

    name = _esc(f"{data.get('buyer_first_name','')} {data.get('buyer_last_name','')}".strip())
    co = _esc(f" and {data.get('cobuyer_first_name','')} {data.get('cobuyer_last_name','')}") if has_co else ""

    return f"""<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex,nofollow">
<title>Credit App: {name}</title>
<style>
  body{{font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;margin:0;background:#f4f6f9;color:#1a1a2e}}
  .wrap{{max-width:680px;margin:32px auto;background:#fff;border-radius:8px;box-shadow:0 2px 12px rgba(0,0,0,.08);overflow:hidden}}
  .hdr{{background:#0a2540;color:#fff;padding:24px 32px}}
  .hdr h1{{margin:0;font-size:20px;font-weight:700}}
  .hdr p{{margin:4px 0 0;font-size:14px;opacity:.7}}
  .body{{padding:24px 32px 32px}}
  table{{width:100%;border-collapse:collapse;font-size:15px}}
  @media(max-width:480px){{.wrap{{margin:0}}.hdr,.body{{padding:20px}}}}
</style>
</head>
<body>
<div class="wrap">
  <div class="hdr">
    <h1>Credit Application</h1>
    <p>{name}{co}</p>
  </div>
  <div class="body">
    <table>{''.join(rows)}</table>
  </div>
</div>
<script type="application/json" id="maxim-app-export">{export_json}</script>
</body>
</html>"""


class handler(BaseHTTPRequestHandler):
    def do_GET(self):
        qs = urllib.parse.parse_qs(urllib.parse.urlparse(self.path).query)
        blob_url = qs.get("blob", [""])[0]
        sig = qs.get("sig", [""])[0]

        if not blob_url or not sig or not _verify_sig(blob_url, sig):
            self.send_response(403)
            self.send_header("Content-Type", "text/plain")
            self.end_headers()
            self.wfile.write(b"Forbidden")
            return

        try:
            data = _fetch_and_decrypt(blob_url)
            blob_name = urllib.parse.urlparse(blob_url).path.rsplit('/', 1)[-1]
            page = _render(data, blob_name)
            self.send_response(200)
            self.send_header("Content-Type", "text/html; charset=utf-8")
            self.send_header("Cache-Control", "no-store")
            self.end_headers()
            self.wfile.write(page.encode())
        except Exception as e:
            self.send_response(500)
            self.send_header("Content-Type", "text/plain")
            self.end_headers()
            self.wfile.write(b"Could not open this application.")
            print(f"CREDIT_APP_VIEW_ERROR: {e}", file=sys.stderr)

    def log_message(self, fmt, *args):
        pass
