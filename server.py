"""
Taiwan Mandarin Studio - Local Backend Server
YouTube 자막 추출(번체자 우선) 및 정적 웹 앱 서빙용 FastAPI 서버.
외부 선택 패키지(youtube-transcript-api)가 없어도 기본 내장 urllib 파서로 시도합니다.
"""

from __future__ import annotations

import html
import json
import re
import urllib.error
import urllib.parse
import urllib.request
import xml.etree.ElementTree as ET
from pathlib import Path
from typing import Any, Optional

from fastapi import FastAPI, HTTPException
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel

BASE_DIR = Path(__file__).resolve().parent
USER_AGENT = (
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) "
    "AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36"
)
YOUTUBE_ID_RE = re.compile(r"^[A-Za-z0-9_-]{11}$")
LANG_PRIORITY = ["zh-TW", "zh-Hant", "zh-HK", "zh-SG", "zh", "zh-CN", "zh-Hans"]

try:
    from youtube_transcript_api import YouTubeTranscriptApi  # type: ignore

    HAS_YT_API = True
except Exception:
    YouTubeTranscriptApi = None
    HAS_YT_API = False

app = FastAPI(title="Taiwan Mandarin Studio API", version="1.0.0")

app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_methods=["GET", "POST", "OPTIONS"],
    allow_headers=["*"],
)


class ExtractRequest(BaseModel):
    url: str
    title: Optional[str] = None
    level: str = "초급"


def extract_video_id(url: str) -> Optional[str]:
    """다양한 YouTube URL 형식에서 11자리 영상 ID를 안전하게 추출합니다."""
    raw = (url or "").strip()
    if YOUTUBE_ID_RE.match(raw):
        return raw

    try:
        parsed = urllib.parse.urlparse(raw)
    except Exception:
        return None

    host = (parsed.hostname or "").lower()
    if host.startswith("www."):
        host = host[4:]
    if host.startswith("m."):
        host = host[2:]

    candidate = None
    if host == "youtu.be":
        parts = [p for p in parsed.path.split("/") if p]
        if parts:
            candidate = parts[0]
    elif host in ("youtube.com", "youtube-nocookie.com"):
        if parsed.path == "/watch":
            qs = urllib.parse.parse_qs(parsed.query)
            candidate = (qs.get("v") or [None])[0]
        else:
            m = re.match(r"^/(?:shorts|embed|live|v)/([A-Za-z0-9_-]{11})", parsed.path)
            if m:
                candidate = m.group(1)

    if candidate and YOUTUBE_ID_RE.match(candidate):
        return candidate
    return None


def http_get_text(url: str, timeout: int = 12, accept_lang: str = "zh-TW,zh;q=0.9,en;q=0.7") -> str:
    req = urllib.request.Request(
        url,
        headers={
            "User-Agent": USER_AGENT,
            "Accept-Language": accept_lang,
        },
    )
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        charset = resp.headers.get_content_charset() or "utf-8"
        return resp.read().decode(charset, errors="replace")


def fetch_oembed(video_id: str) -> dict[str, Any]:
    target = f"https://www.youtube.com/watch?v={video_id}"
    oembed_url = f"https://www.youtube.com/oembed?url={urllib.parse.quote(target, safe='')}&format=json"
    try:
        data = json.loads(http_get_text(oembed_url, timeout=8))
        return {
            "title": data.get("title") or "",
            "author": data.get("author_name") or "",
            "thumbnail": data.get("thumbnail_url") or f"https://i.ytimg.com/vi/{video_id}/hqdefault.jpg",
        }
    except Exception:
        return {
            "title": "",
            "author": "",
            "thumbnail": f"https://i.ytimg.com/vi/{video_id}/hqdefault.jpg",
        }


def clean_caption_text(text: str) -> str:
    s = html.unescape(text or "")
    s = re.sub(r"<[^>]+>", "", s)
    s = re.sub(r"\s+", " ", s).strip()
    return s


def merge_caption_segments(raw_segments: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """너무 짧게 끊긴 자동 자막을 자연스러운 문장 단위로 병합합니다."""
    cleaned = []
    for seg in raw_segments:
        txt = clean_caption_text(str(seg.get("text", "")))
        if not txt or txt in ("[音樂]", "[音楽]", "[Music]", "♪"):
            continue
        start = max(0.0, float(seg.get("start", 0.0)))
        dur = max(0.8, float(seg.get("duration", 2.5)))
        cleaned.append({"start": start, "end": start + dur, "text": txt})

    if not cleaned:
        return []

    merged: list[dict[str, Any]] = []
    buf: Optional[dict[str, Any]] = None

    for item in cleaned:
        if buf is None:
            buf = dict(item)
            continue

        gap = item["start"] - buf["end"]
        ends_sentence = bool(re.search(r"[。！？!?；;…]$", buf["text"]))
        combined_len = len(buf["text"]) + len(item["text"])

        if not ends_sentence and gap < 1.2 and combined_len <= 32 and (item["end"] - buf["start"]) <= 9.0:
            sep = "" if re.search(r"[\u4e00-\u9fff]$", buf["text"]) else " "
            buf["text"] = f"{buf['text']}{sep}{item['text']}".strip()
            buf["end"] = max(buf["end"], item["end"])
        else:
            merged.append(
                {
                    "start": round(buf["start"], 2),
                    "end": round(max(buf["end"], buf["start"] + 1.5), 2),
                    "zh": buf["text"],
                }
            )
            buf = dict(item)

    if buf is not None:
        merged.append(
            {
                "start": round(buf["start"], 2),
                "end": round(max(buf["end"], buf["start"] + 1.5), 2),
                "zh": buf["text"],
            }
        )

    return merged


def fetch_via_yt_api(video_id: str) -> tuple[list[dict[str, Any]], str]:
    """youtube-transcript-api 패키지를 사용해 자막을 추출합니다."""
    if not HAS_YT_API or YouTubeTranscriptApi is None:
        raise RuntimeError("youtube-transcript-api not installed")

    # v1.x 인스턴스 API와 v0.x 클래스 메서드 API 모두 지원
    if hasattr(YouTubeTranscriptApi, "list_transcripts"):
        tlist = YouTubeTranscriptApi.list_transcripts(video_id)
    else:
        api = YouTubeTranscriptApi()
        tlist = api.list(video_id)

    chosen = None
    for code in LANG_PRIORITY:
        try:
            chosen = tlist.find_manually_created_transcript([code])
            break
        except Exception:
            pass
    if chosen is None:
        for code in LANG_PRIORITY:
            try:
                chosen = tlist.find_generated_transcript([code])
                break
            except Exception:
                pass
    if chosen is None:
        # 중국어 계열 아무거나 탐색
        for tr in tlist:
            lang = getattr(tr, "language_code", "")
            if lang.startswith("zh"):
                chosen = tr
                break
    if chosen is None:
        raise RuntimeError("중국어 자막 트랙을 찾지 못했습니다.")

    fetched = chosen.fetch()
    segments = []
    for row in fetched:
        if isinstance(row, dict):
            segments.append(row)
        else:
            segments.append(
                {
                    "start": getattr(row, "start", 0.0),
                    "duration": getattr(row, "duration", 2.5),
                    "text": getattr(row, "text", ""),
                }
            )
    lang_code = getattr(chosen, "language_code", "zh")
    return merge_caption_segments(segments), lang_code


def _extract_player_response(page_html: str) -> Optional[dict[str, Any]]:
    patterns = [
        r"ytInitialPlayerResponse\s*=\s*(\{.+?\})\s*;\s*(?:var\s|const\s|let\s|</script>)",
        r"var\s+ytInitialPlayerResponse\s*=\s*(\{.+?\})\s*;",
    ]
    for pat in patterns:
        m = re.search(pat, page_html, re.DOTALL)
        if m:
            try:
                return json.loads(m.group(1))
            except Exception:
                continue
    return None


def _pick_track(tracks: list[dict[str, Any]]) -> Optional[dict[str, Any]]:
    def score(t: dict[str, Any]) -> tuple[int, int]:
        lang = t.get("languageCode", "")
        is_asr = 1 if t.get("kind") == "asr" else 0
        for idx, code in enumerate(LANG_PRIORITY):
            if lang.lower() == code.lower():
                return (idx, is_asr)
        if lang.lower().startswith("zh"):
            return (len(LANG_PRIORITY), is_asr)
        return (999, is_asr)

    zh_tracks = [t for t in tracks if (t.get("languageCode", "").lower().startswith("zh"))]
    if not zh_tracks:
        return None
    zh_tracks.sort(key=score)
    return zh_tracks[0]


def fetch_via_timedtext(video_id: str) -> tuple[list[dict[str, Any]], str]:
    """외부 라이브러리 없이 YouTube 페이지의 captionTracks에서 자막을 추출합니다."""
    watch_url = f"https://www.youtube.com/watch?v={video_id}&hl=zh-TW"
    page_html = http_get_text(watch_url, timeout=12)
    player = _extract_player_response(page_html)
    if not player:
        raise RuntimeError("영상 메타데이터를 읽지 못했습니다.")

    tracks = (
        player.get("captions", {})
        .get("playerCaptionsTracklistRenderer", {})
        .get("captionTracks", [])
    )
    if not tracks:
        raise RuntimeError("이 영상에는 공개된 자막 트랙이 없습니다.")

    track = _pick_track(tracks)
    if not track:
        avail = ", ".join(sorted({t.get("languageCode", "?") for t in tracks}))
        raise RuntimeError(f"중국어 자막이 없습니다. (현재 자막 언어: {avail})")

    base_url = track["baseUrl"]
    sep = "&" if "?" in base_url else "?"
    json3_url = f"{base_url}{sep}fmt=json3"

    raw_segments: list[dict[str, Any]] = []
    try:
        payload = json.loads(http_get_text(json3_url, timeout=10))
        for ev in payload.get("events", []):
            segs = ev.get("segs")
            if not segs:
                continue
            txt = "".join(s.get("utf8", "") for s in segs).replace("\n", " ").strip()
            if not txt:
                continue
            raw_segments.append(
                {
                    "start": ev.get("tStartMs", 0) / 1000.0,
                    "duration": max(ev.get("dDurationMs", 2500) / 1000.0, 0.8),
                    "text": txt,
                }
            )
    except Exception:
        xml_text = http_get_text(base_url, timeout=10)
        root = ET.fromstring(xml_text)
        for node in root.findall("text"):
            txt = "".join(node.itertext())
            raw_segments.append(
                {
                    "start": float(node.attrib.get("start", 0.0)),
                    "duration": float(node.attrib.get("dur", 2.5)),
                    "text": txt,
                }
            )

    merged = merge_caption_segments(raw_segments)
    if not merged:
        raise RuntimeError("자막 내용을 파싱하지 못했습니다.")
    return merged, track.get("languageCode", "zh")


@app.get("/api/health")
def health() -> dict[str, Any]:
    return {
        "ok": True,
        "youtubeTranscriptApi": HAS_YT_API,
        "mode": "backend",
    }


@app.post("/api/extract")
def extract_youtube(req: ExtractRequest) -> dict[str, Any]:
    video_id = extract_video_id(req.url)
    if not video_id:
        raise HTTPException(status_code=400, detail="올바른 YouTube 링크(또는 11자리 영상 ID)를 입력해 주세요.")

    meta = fetch_oembed(video_id)
    title = (req.title or "").strip() or meta["title"] or f"YouTube 챕터 ({video_id})"

    segments: list[dict[str, Any]] = []
    lang = ""
    errors: list[str] = []

    if HAS_YT_API:
        try:
            segments, lang = fetch_via_yt_api(video_id)
        except Exception as exc:
            errors.append(str(exc))

    if not segments:
        try:
            segments, lang = fetch_via_timedtext(video_id)
        except Exception as exc:
            errors.append(str(exc))

    return {
        "ok": bool(segments),
        "videoId": video_id,
        "url": f"https://www.youtube.com/watch?v={video_id}",
        "title": title,
        "author": meta["author"],
        "thumbnail": meta["thumbnail"],
        "level": req.level,
        "language": lang,
        "sentences": segments,
        "message": (
            f"{lang} 자막 {len(segments)}개 문장을 자동으로 추출했습니다."
            if segments
            else (
                "자동 자막 추출에 실패했습니다. 아래에서 스크립트/SRT/VTT를 직접 붙여넣어 챕터를 만들 수 있습니다. "
                f"({errors[-1] if errors else '자막 없음'})"
            )
        ),
    }


@app.get("/")
def serve_index() -> FileResponse:
    return FileResponse(BASE_DIR / "index.html")


app.mount("/", StaticFiles(directory=str(BASE_DIR)), name="static")


if __name__ == "__main__":
    import os
    import uvicorn

    port = int(os.environ.get("PORT", "8770"))
    uvicorn.run(app, host="127.0.0.1", port=port)
