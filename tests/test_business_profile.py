from datetime import datetime, timedelta, timezone
import json

from calculator.business_profile import business_match, extract, fund_match, resolve
from calculator.pipeline import stock_industry, stock_trend_themes
from calculator.portfolio_risk import risk_group_for_stock
from scripts import refresh_web_caches as refresh


ROW = dict(ticker="ZTEST", market="US", name="Example Materials", industry="광산")
NOW = datetime(2026, 12, 21, tzinfo=timezone.utc)
FINVIZ = """<title>ZTEST - Example Materials</title>
<a href="/screener/stocks?v=111&f=industry_semiconductor">Semiconductor Equipment &amp; Materials</a>
<div class="quote_profile-bio">Example engages in the manufacture of semiconductor equipment.</div>"""
OTHER = """<title>Example (ZTEST) Company Profile</title>
<td>Industry</td><td><a href="/stocks/industry/banks/">Banks</a></td>
<h1>Company Description</h1><div><p>It provides commercial banking services and deposits.</p></div>"""


def unavailable(*args, **kwargs):
    raise TimeoutError()


def test_profile_needs_products_sector_and_correct_listing():
    assert not extract("OTHER", "finviz", FINVIZ)
    assert not business_match("Industrial Machinery", "Materials and construction")
    assert not business_match("Semiconductors", "The company operates a retail store")
    assert not business_match("Banks", "Industrial robots used by a customer")
    assert business_match("Farm & Heavy Construction Machinery",
                          "construction and mining equipment, generators")["themes"] == []
    kr = '<dt>WICS : 전기제품</dt><li data-cd="123456">전기차용 이차전지 제조 및 배터리 소재를 생산함</li>'
    assert not extract("111111", "wise", kr)
    assert business_match(*extract("123456", "wise", kr))["themes"] == ["전기차·배터리"]


def test_conflicting_sources_and_expired_sources_defer():
    profile = resolve(ROW, now=NOW, fetch=lambda *a, **k: FINVIZ)
    assert profile["themes"] == ["AI 반도체"]
    assert "description" not in profile
    prior = dict(ROW, businessProfile=profile)
    assert resolve(ROW, prior, now=NOW + timedelta(days=8), fetch=unavailable) == profile
    assert resolve(ROW, prior, now=NOW + timedelta(days=10), fetch=unavailable)["status"] == "pending"
    assert resolve(dict(ROW, name="New issuer"), prior, now=NOW, fetch=unavailable)["status"] == "pending"
    conflict = resolve(ROW, prior, now=NOW + timedelta(days=8),
                       fetch=lambda url, **kw: FINVIZ if 'finviz' in url else OTHER)
    assert conflict["status"] == "pending"
    stock = dict(ROW, riskGroup="원자재", businessProfile=conflict)
    assert stock_trend_themes(stock) == []
    assert risk_group_for_stock(stock) == "분류 확인 필요"


def test_fund_requires_an_objective_and_inverse_does_not_match_bullish_theme():
    assert fund_match("No benchmark specified", "Chip ETF") is None
    assert fund_match("KRX Semicon 지수를 추종합니다", "반도체")["themes"] == ["AI 반도체"]
    assert fund_match("일간 KRX Semicon 지수 음의 2배수", "반도체")["themes"] == []
    assert not fund_match("나스닥100 지수 채권 혼합", "혼합 ETF")


def test_refresh_propagates_evidence_before_valuation_and_technical(tmp_path, monkeypatch):
    path = tmp_path / "search_universe.json"
    path.write_text(json.dumps({"rows": [ROW]}))
    read = lambda: json.loads(path.read_text())["rows"]
    monkeypatch.setattr(refresh.build_stock_universe, "OUTPUT_PATH", path)
    monkeypatch.setattr(refresh, "read_search_universe", read)
    monkeypatch.setattr(refresh, "refresh_tickers", lambda: ["ZTEST"])
    monkeypatch.setattr(refresh, "resolve", lambda row, old: resolve(row, old, now=NOW, fetch=lambda *a, **k: FINVIZ))
    monkeypatch.setattr(refresh, "build_stock_search_cache", lambda: {"rows": read()})
    monkeypatch.setattr(refresh, "write_cache", lambda *args: None)
    seen = []
    def check(task, universe):
        row, = universe
        assert "반도체" in stock_industry(row)
        assert stock_trend_themes(row) == ["AI 반도체"]
        assert risk_group_for_stock(row) == "반도체·AI 인프라"
        seen.append(task)

    monkeypatch.setattr(refresh, "run", check)
    for task in ("valuation", "technical"):
        monkeypatch.setattr(refresh.sys, "argv", ["refresh_web_caches.py", task])
        refresh.main()
    assert seen == ["valuation", "stocks", "technical", "stocks"]
