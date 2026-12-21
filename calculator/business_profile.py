"""Evidence for new watchlist entries. Maintain with the allocation engine while in use.

Only retain the source, classification and evidence digest. Recheck after seven
days, expire after ten. Drop the cache when the listing identity changes.
"""
from __future__ import annotations

import hashlib
import json
import re
from datetime import datetime, timedelta, timezone
from html import unescape
from http.client import HTTPException
from urllib.parse import quote

from .sheet_sources import fetch_text

PENDING = "사업 내용 확인 필요"
VERSION = 2
CHIP = "반도체·AI 인프라"
POWER = "전력·에너지"
TECH = "소프트웨어·클라우드"
HEALTH = "바이오·헬스케어"
INDUSTRIAL = "산업재·건설"
FINANCE = "금융·가상자산"
DEFENSE = "방산·우주"
EV = "자동차·배터리"

# Each rule requires BOTH a provider industry and a product/service in the
# business description. Never scan company names, prior guesses or news ranks.
# More specific product lines precede their broader industry.
RULES = (
    (r"복합기업|conglomerate", r"반도체용 (?:PKG )?CCL|copper.clad laminates for semiconductor", "지주회사·반도체 기판 소재", CHIP, ["AI 반도체"]),
    (r"반도체|semiconductor|computerhardware", r"NAND flash|DRAM", "메모리·저장장치", CHIP, ["AI 반도체"]),
    (r"consumerelectronics", r"smartphones.{0,45}personal computers", "스마트폰·개인용 전자기기", "소비재", []),
    (r"semiconductor", r"systems IP|CPU intellectual property", "반도체 설계 IP", CHIP, ["AI 반도체"]),
    (r"semiconductor", r"semiconductor manufacturing services.{0,150}packaging", "반도체 패키징·제조 서비스", CHIP, ["AI 반도체"]),
    (r"semiconductor", r"active electrical cables.{0,80}SerDes|high.speed connectivity solutions for optical and electrical Ethernet", "데이터센터 인터커넥트 반도체·케이블", CHIP, ["AI 반도체", "AI 인프라", "광통신·네트워크"]),
    (r"semiconductor", r"AI infrastructure.{0,65}connectivity solutions|connectivity solutions.{0,60}AI infrastructure", "AI 인프라 연결 반도체", CHIP, ["AI 반도체", "AI 인프라"]),
    (r"semiconductorequipment", r"wafer fabrication tools|burn-in|test systems|semiconductor processing equipment|materials engineering solutions.{0,70}equipment", "반도체 제조장비·부품", CHIP, ["AI 반도체"]),
    (r"communicationequipment|electroniccomponents|scientifictechnicalinstruments", r"transceivers.{0,250}datacenter|optical and photonic products.{0,600}cloud|data centers?.{0,100}optical fibers", "데이터센터 광통신 부품", CHIP, ["광통신·네트워크", "AI 인프라"]),
    (r"computerhardware", r"hyperscale and cloud solution|hard disk drives.{0,300}data centers", "데이터센터 스토리지", CHIP, ["AI 인프라"]),
    (r"electrical", r"critical digital infrastructure.{0,60}data centers.{0,500}(?:power management|thermal management)", "데이터센터 전력·열관리", CHIP, ["AI 인프라", "전력 인프라"]),
    (r"software|internetcontent", r"AI hyperscaler|GPU clusters|AI.centric cloud|artificial intelligence [(]AI[)] infrastructure at scale", "AI 컴퓨팅·데이터센터", CHIP, ["AI 인프라"]),
    (r"software", r"platforms for defense offerings|software platforms for defense|government segment.{0,250}defense", "국방·정보 분석 소프트웨어", TECH, ["방산·드론"]),
    (r"software", r"ride services|ridesharing|ride.hailing", "모빌리티 플랫폼", TECH, []),
    (r"aerospace", r"rocket launch.{0,60}defense", "발사체·방산 우주 시스템", DEFENSE, ["우주항공", "방산·드론"]),
    (r"전자장비|electroniccomponents", r"반도체.{0,4}기판|semiconductor substrates|package substrates|semiconductor pkg boards", "반도체 기판·전자부품", CHIP, ["AI 반도체"]),
    (r"computerhardware|전자장비|컴퓨터", r"quantum computers?|quantum computing hardware|양자컴퓨터|양자컴퓨팅", "양자컴퓨팅", "양자컴퓨팅", ["양자컴퓨팅"]),
    (r"cosmetic|화장품|개인용품", r"화장품|스킨케어|뷰티 디바이스", "화장품·뷰티", "소비재", ["글로벌 K-뷰티"]),
    (r"mining|metals|비철금속", r"rare earth|lithium mining|희토류|리튬 광산", "희토류·광물", "원자재", ["원자재·희토류"]),
    (r"semiconductor|반도체", r"반도체.{0,10}(장비|기판)|증착 장비|반도체 레이저마커|laser processing equipment|semiconductor equipment|wafer fabrication equipment|process control|deposition systems|atomic layer deposition|ALD systems", "반도체 제조장비·부품", CHIP, ["AI 반도체"]),
    (r"semiconductor|반도체", r"semiconductors?|integrated circuits?|microprocessors?|graphics processors|graphics processing unit|foundry|반도체|메모리|파운드리", "반도체 설계·제조", CHIP, ["AI 반도체"]),
    (r"electroniccomponents|communicationequipment|전자장비", r"optical (transceivers?|fiber)|fiber optic|광통신|광트랜시버", "광통신 부품", CHIP, ["광통신·네트워크"]),
    (r"computerhardware|컴퓨터", r"servers|data center storage|서버|데이터센터", "서버·스토리지", CHIP, ["AI 인프라"]),
    (r"communicationequipment|computerhardware|통신장비", r"networking (products|solutions)|ethernet switch|data center switching|네트워크 장비", "네트워크 장비", CHIP, ["광통신·네트워크"]),
    (r"software|informationtechnology|capitalmarkets|it서비스", r"gpu (cloud|computing)|ai (cloud|infrastructure)|high.performance computing data centers|GPU 클라우드", "AI 컴퓨팅·데이터센터", CHIP, ["AI 인프라"]),
    (r"internetcontent|softwareinfrastructure|양방향미디어", r"cloud segment|cloud service management|hybrid server products|클라우드.{0,10}기업용|cloud infrastructure", "클라우드·인터넷 서비스", TECH, ["AI 인프라"]),
    (r"software|it서비스", r"cybersecurity|network security|사이버보안", "사이버 보안", TECH, []),
    (r"software|informationtechnology|it서비스", r"software|consulting|information technology|professional services|commerce platform|commerce company|commerce technology|customer relationship management|소프트웨어|IT 서비스", "소프트웨어·IT 서비스", TECH, []),
    (r"internetcontent|양방향미디어|인터넷", r"search|online platforms|social media|advertising|검색|광고|메신저", "인터넷 플랫폼·광고", TECH, []),
    (r"electrical|specialtyindustrialmachinery|utilities|전기장비|전기유틸리티|기계", r"발전설비|전력기기|변압기|전력공급|power management|electric power|power generation|electricity|electric utility|generators", "발전·전력 인프라", POWER, ["전력 인프라"]),
    (r"solar|에너지|전기장비", r"photovoltaic|solar modules|태양광 모듈", "태양광 발전 소재·장비", POWER, ["전력 인프라"]),
    (r"oilgas|석유와가스", r"petrochemical|crude oil|natural gas|정유|석유", "석유·가스", POWER, []),
    (r"automanu|자동차", r"eco vehicles.{0,180}Electric\b|electric(?:, and hybrid)? vehicles?|전동화 차량|전기차", "자동차·전기차", EV, ["전기차·배터리"]),
    (r"automanu|자동차", r"automobiles?|완성차|automotive", "자동차", EV, []),
    (r"electrical|battery|전기제품|화학", r"이차전지|2차전지|배터리|양극(재|소재)|lithium.ion|battery cells|manufactures and sells batteries|cathode materials used in batteries", "이차전지·소재", EV, ["전기차·배터리"]),
    (r"우주항공|국방|railroads", r"무기체계.{0,120}철도차량|railway vehicles.{0,50}defense", "방산·철도차량", DEFENSE, ["방산·드론"]),
    (r"aerospace|defense|우주항공|국방", r"defen[cs]e|missile|unmanned aerial vehicles|방산|무기체계|군수장비", "방산·항공 장비", DEFENSE, ["방산·드론"]),
    (r"aerospace|communicationequipment|우주항공", r"satellite|space launch|spacecraft|인공위성|발사체", "우주·위성", DEFENSE, ["우주항공"]),
    (r"machinery|기계|전자장비", r"industrial robots?|collaborative robots?|협동로봇|산업용 로봇", "산업용 로봇", INDUSTRIAL, ["로봇·자동화"]),
    (r"machinery|기계", r"construction (and mining )?equipment|heavy machinery|건설기계", "건설·산업 기계", INDUSTRIAL, []),
    (r"drugmanufacturer|biotech|제약|생물공학", r"pharma|therapeutic|의약품|바이오시밀러|CDMO", "제약·바이오", HEALTH, [HEALTH]),
    (r"healthcareplans|건강관리업체", r"health care coverage|insurance|건강보험", "건강보험 서비스", HEALTH, []),
    (r"medicaldevice|건강관리장비", r"medical devices?|의료기기|의료장비", "의료기기", HEALTH, [HEALTH]),
    (r"capitalmarkets|financialdata|informationtechnologyservices|it서비스", r"bitcoin|crypto assets|cryptocurrenc|비트코인|가상자산", "디지털 자산", FINANCE, ["암호화폐·핀테크"]),
    (r"creditservices|financialdata|전자결제", r"digital payments?|payments technology|payment (processing|solutions)|transaction processing|전자결제", "전자결제", FINANCE, ["암호화폐·핀테크"]),
    (r"banks|은행|증권|capitalmarkets", r"banking|financial services|deposits|은행|증권|금융투자", "은행·증권", FINANCE, []),
    (r"insurance|보험", r"insurance (products|services|policies)|보험사|손해보험|보험상품", "보험", FINANCE, []),
    (r"tobacco|담배", r"cigarettes|tobacco products|궐련|전자담배", "담배·소비재", "소비재", []),
    (r"reit|부동산", r"real estate|properties|logistics|부동산", "부동산·리츠", "부동산", []),
    (r"discountstores|retail|grocerystores|백화점|일반상점", r"membership warehouses|convenience stores|retail|편의점|유통", "소매·유통", "소비재", []),
    (r"gaming|게임", r"games|interactive entertainment|게임 개발|게임 퍼블리싱", "게임·디지털 콘텐츠", "소비재", []),
    (r"freight|logistics|물류", r"package delivery|supply chain management|물류|택배", "운송·물류", "운송·물류", []),
    (r"entertainment|엔터테인먼트", r"entertainment|streaming|아티스트|음악|레이블", "미디어·엔터테인먼트", "소비재", []),
    (r"steel|철강", r"철강|제철|steel", "철강", INDUSTRIAL, []),
    (r"조선|shipbuilding", r"선박|조선사업|조선해양|shipbuilding", "조선·해양", INDUSTRIAL, []),
    (r"해운|항공사|airlines|marineshipping", r"운송|항공|해운|air transport|shipping", "운송·물류", "운송·물류", []),
    (r"복합기업|construction", r"건설.{0,60}사업부문|construction, trading and investment", "복합기업·건설·상사", INDUSTRIAL, []),
    (r"건설|construction", r"토목|건축|construction", "건설", INDUSTRIAL, []),
    (r"통신서비스|telecom", r"이동통신|wireless|mobile services", "통신 서비스", "통신", []),
    (r"화학|chemicals", r"석유화학|chemical products|chemical company", "화학·소재", "원자재", []),
    (r"복합기업|conglomerate", r"지주회사|holding company", "복합기업·지주회사", "복합기업", []),
)


def business_match(industry, description):
    sector = re.sub(r"[^a-z0-9가-힣]", "", industry.lower())
    # A sector alone is insufficient. If the supplied sector conflicts with
    # the actual product (for example, a shipbuilder tagged as aerospace),
    # leave it unconfirmed instead of inferring a theme from that sector.
    for field, product, label, group, themes in RULES:
        if re.search(field, sector) and re.search(product, description, re.I):
            if label == "반도체 제조장비·부품" and re.search(r"robotics (products|segment)|collaborative robots", description, re.I):
                themes = [*themes, "로봇·자동화"]
            if group == DEFENSE and "우주항공" not in themes and re.search(r"우주발사체|위성시스템|satellites\b|space launch", description, re.I):
                themes = [*themes, "우주항공"]
            return dict(industry=label, riskGroup=group, themes=themes)
    return None


def fund_match(description, name):
    # Use the mandate, not the ETF issuer, holdings list or an incidental example.
    objective = description[:850]
    if not re.search(r"지수|기초자산|index|benchmark|daily (?:performance|returns)", objective, re.I):
        return None
    if re.search(r"(나스닥\s*100|S&P\s*500)채권혼합 지수", objective) and "국채" in objective and not re.search(
            r"인버스|커버드콜|레버리지|음의", name + objective):
        return dict(industry="주식·국채 혼합 ETF", riskGroup="주식·채권 혼합", themes=[])
    choices = [
        (r"semicon|반도체", "반도체", CHIP, ["AI 반도체"]),
        (r"나스닥\s*100|nasdaq[- ]?100", "나스닥100", "나스닥100", []),
        (r"s\s*&\s*p\s*500", "S&P500", "S&P500", []),
        (r"코스피\s*200|kospi\s*200", "코스피200", "코스피200", []),
        (r"코스닥\s*150|kosdaq\s*150", "코스닥150", "코스닥150", []),
        (r"2차전지|이차전지|배터리|battery", "이차전지", EV, ["전기차·배터리"]),
        (r"KRX Autos|자동차산업", "자동차", EV, []),
        (r"biotech|바이오", "바이오", HEALTH, [HEALTH]),
        (r"방산|aerospace .{0,6}defense", "방산", DEFENSE, ["방산·드론"]),
        (r"robotics|로봇", "로봇", INDUSTRIAL, ["로봇·자동화"]),
    ]
    matches = [(label, group, themes) for pattern, label, group, themes in choices if re.search(pattern, objective, re.I)]
    if len(matches) != 1 or re.search(r"혼합|covered call|커버드콜|채권|bond|single.stock", name + ' ' + objective, re.I):
        return None
    label, group, themes = matches[0]
    text = name + ' ' + objective
    inverse = re.search(r"인버스|음의|inverse|\bbear\b|\bshort\b|-[123]x", text, re.I)
    leveraged = re.search(r"레버리지|[23]배|[23]x|leveraged|twice|three times|\bultra", text, re.I)
    suffix = " 인버스" if inverse else ""
    if leveraged:
        suffix += " 레버리지"
    return dict(industry=label + suffix + " ETF", riskGroup=group, themes=[] if inverse else themes)


def plain(fragment):
    return " ".join(unescape(re.sub(r"<[^>]+>", " ", fragment)).split())


def extract(ticker, provider, body):
    symbol = re.escape(ticker)
    if provider == "wise":
        industry = re.search(r"WICS\s*:\s*([^<]+)", body)
        lines = re.findall(r'<li[^>]*data-cd="' + symbol + r'"[^>]*>(.*?)</li>', body, re.S)
        return (plain(industry[1]), plain(" ".join(lines))) if industry and lines else None
    if provider == "naver":
        data = json.loads(body)
        if data.get("itemCode") == ticker and data.get("stockEndType") == "etf":
            return "ETF", str(data.get("description") or "")
    if provider == "finviz" and re.search(r"<title>" + symbol + r" - ", body, re.I):
        desc = re.search(r'class="quote_profile-bio"[^>]*>(.*?)</(?:div|p)>', body, re.S)
        field = re.search(r'f=(?:industry|ind)_[^"]+"[^>]*>(.*?)</a>', body, re.S)
        if desc:
            summary = plain(desc[1])
            if re.search(r"\bETF\b|exchange.traded fund", summary[:150], re.I) and not field:
                return "ETF", summary
            if field:
                # Keep the issuer's name out of the product test.
                return plain(field[1]), re.sub(r"^.{1,120}?\b(?:engages in|is a[n]? |provides |designs )", "", summary, count=1, flags=re.I)
    if provider == "fund":
        if not re.search(r"<title>(?:" + symbol + r" ETF |[^<]*\(KRX:" + symbol + r"\))", body, re.I):
            return None
        paragraph = re.search(r"<p>([^<]{65,})</p>", body)
        if paragraph:
            return "ETF", plain(paragraph[1])
    if provider == "stockanalysis":
        if not re.search(r"<title>[^<]*\((?:(?:KRX|KOSDAQ):)?" + symbol + r"\) Company Profile", body, re.I):
            return None
        field = re.search(r'Industry</td>.*?/industry/[^"]+">([^<]+)', body, re.S)
        desc = re.search(r"Company Description</h1>.*?<p>(.*?)</div>", body, re.S)
        if field and desc:
            return plain(field[1]), plain(desc[1])
    return None


def sources(row):
    ticker = row["ticker"]
    code = quote(ticker, safe="")
    if row["market"] == "KR":
        if row.get("instrumentType") == "ETN":
            return
        if row.get("instrumentType") == "ETF" or row.get("etfFlag"):
            yield "naver", f"https://m.stock.naver.com/api/stock/{code}/integration"
            yield "fund", f"https://stockanalysis.com/quote/krx/{code}/"
            return
        yield "wise", f"https://navercomp.wisereport.co.kr/v2/company/c1010001.aspx?cmp_cd={code}"
        for exchange in ("krx", "kosdaq"):
            yield "stockanalysis", f"https://stockanalysis.com/quote/{exchange}/{code}/company/"
    elif row["market"] == "US":
        yield "finviz", f"https://finviz.com/quote.ashx?t={code}&p=d"
        if row.get("etfFlag") or row.get("instrumentType") == "ETF":
            yield "fund", f"https://stockanalysis.com/etf/{code.lower()}/"
        else:
            yield "stockanalysis", f"https://stockanalysis.com/stocks/{code.lower()}/company/"


def long_equity_target(description):
    """Require an explicit positive daily multiple and an identified common stock."""
    if re.search(r"inverse|short|bear\b|covered call|single.day loss|negative|[-−]2x", description, re.I):
        return None
    if not re.search(r"\bdaily\b", description, re.I) or not re.search(
            r"\b2x leveraged exposure|two times \(200%\)", description, re.I):
        return None
    match = re.search(r"common stock of ([A-Z]{1,5})[., ]|\(([A-Z]{1,5})\) stock\b", description)
    return (match[1] or match[2]) if match else None


def resolve(row, previous=None, *, now=None, fetch=fetch_text, _equity_only=False):
    ticker = row["ticker"]
    started = now or datetime.now(timezone.utc)
    identity = [VERSION, row["market"], ticker, row["name"], row.get("instrumentType"), bool(row.get("etfFlag"))]
    old = (previous or {}).get("businessProfile") or {}
    if old.get("identity") != identity:
        old = {}
    stamp = started.isoformat()
    if old.get("retryAt", "") > stamp and old.get("expiresAt", "") > stamp:
        return old
    candidates = []
    mixed_compute = False
    targets = {}
    reason = "자료 조회 불가"
    for provider, url in sources(row):
        try:
            parsed = extract(ticker, provider, fetch(url, timeout=8))
        except (OSError, HTTPException, ValueError, KeyError, TypeError, AttributeError):
            continue
        if not parsed or len(parsed[1]) < 20:
            continue
        field, description = parsed
        if (row.get("instrumentType") == "ETN" or
                (field != "ETF" and (row.get("etfFlag") or row.get("instrumentType") == "ETF"))):
            reason = "상품 유형 불일치"
            candidates.clear()
            break
        if field == "ETF":
            if _equity_only:
                break
            if row["market"] == "US" and (target := long_equity_target(description)):
                targets[url] = target
                continue
        if field != "ETF" and re.search(r"bitcoin mining", description, re.I) and re.search(
                r"high.performance comput|AI cloud services", description, re.I):
            # Mining vs compute revenue cannot be inferred from the order of words.
            mixed_compute = True
        result = fund_match(description, row["name"]) if field == "ETF" else business_match(field, description)
        reason = "사업 근거 부족"
        if result:
            candidates.append(dict(**result, source=url, sector=field,
                                   digest=hashlib.sha256(description.encode()).hexdigest()))
        # Korean stocks have two possible Stock Analysis listing paths.
        if provider == "stockanalysis":
            break

    checked = now or datetime.now(timezone.utc)
    if targets:
        # Both fund mandates must name the same security. Resolve the underlying
        # independently, with no curated profile and no nested fund traversal.
        reason = "단일종목 ETF 기초자산 확인 필요"
        if (len(targets) == 2 and len(set(targets.values())) == 1 and ticker not in targets.values()
                and not re.search(r"inverse|short|bear\b|covered call|[-−]2x", row["name"], re.I)):
            symbol = next(iter(targets.values()))
            equity = resolve(dict(ticker=symbol, name=symbol, market="US"),
                             now=now, fetch=fetch, _equity_only=True)
            if equity.get("crossSource"):
                primary, secondary = targets
                return dict(equity, identity=identity, industry=f"{symbol} 단일종목 2배 레버리지 ETF",
                            source=primary, crossSource=secondary,
                            underlyingSources=[equity["source"], equity["crossSource"]])
    elif mixed_compute:
        reason = "채굴·컴퓨팅 부문별 매출 확인 필요"
    elif candidates:
        first = candidates[0]
        second = candidates[1] if len(candidates) > 1 else None
        # One description may give more detail on a second business line.
        # Disjoint themes or conflicting risk limits need another review.
        conflict = second and (
            first["riskGroup"] != second["riskGroup"]
            or (first["sector"] == "ETF") != (second["sector"] == "ETF")
            or (first["sector"] == "ETF" and first["industry"] != second["industry"])
            or not (set(second["themes"]) <= set(first["themes"]) or set(first["themes"]) <= set(second["themes"]))
            or (bool(first["themes"]) != bool(second["themes"]))
        )
        if not conflict:
            if second and len(second["themes"]) > len(first["themes"]):
                first, second = second, first
            return dict(**first, identity=identity, status="verified", checkedAt=checked.isoformat(),
                        crossSource=second["source"] if second else None,
                        retryAt=(checked + timedelta(days=7 if second else 1)).isoformat(),
                        expiresAt=(checked + timedelta(days=10)).isoformat())
        reason = "출처별 분류 불일치"
    if reason == "자료 조회 불가" and old.get("status") == "verified" and old.get("expiresAt", "") > checked.isoformat():
        return old
    retry = (checked + timedelta(hours=2)).isoformat()
    return dict(identity=identity, status="pending", industry=PENDING, themes=[], riskGroup="분류 확인 필요",
                checkedAt=checked.isoformat(), retryAt=retry, expiresAt=retry, reason=reason)
