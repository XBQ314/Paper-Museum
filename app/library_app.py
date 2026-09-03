#!/usr/bin/env python3
"""Paper Library: one paper per folder, with durable paper.json metadata."""

from __future__ import annotations

import json
import html as html_module
import mimetypes
import os
import re
import shutil
import subprocess
import sys
import threading
import time
import urllib.parse
import webbrowser
from collections import Counter
from datetime import date, datetime
from html.parser import HTMLParser
from http import HTTPStatus
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any


APP_DIR = Path(__file__).resolve().parent
CONFIG_PATH = APP_DIR / "config.json"
STATIC_DIR = APP_DIR / "static"
CACHE_PATH = APP_DIR / "catalog-cache.json"
SCHEMA_VERSION = 1


class HeadMetadataParser(HTMLParser):
    def __init__(self) -> None:
        super().__init__(convert_charrefs=True)
        self.in_title = False
        self.in_h1 = False
        self.title_parts: list[str] = []
        self.h1_parts: list[str] = []
        self.meta: dict[str, list[str]] = {}

    def handle_starttag(self, tag: str, attrs: list[tuple[str, str | None]]) -> None:
        values = {str(k).lower(): (v or "") for k, v in attrs}
        if tag.lower() == "title":
            self.in_title = True
        elif tag.lower() == "h1" and not self.h1_parts:
            self.in_h1 = True
        elif tag.lower() == "meta":
            key = (values.get("name") or values.get("property") or "").lower()
            value = values.get("content", "").strip()
            if key and value:
                self.meta.setdefault(key, []).append(value)

    def handle_endtag(self, tag: str) -> None:
        if tag.lower() == "title":
            self.in_title = False
        elif tag.lower() == "h1":
            self.in_h1 = False

    def handle_data(self, data: str) -> None:
        value = data.strip()
        if not value:
            return
        if self.in_title:
            self.title_parts.append(value)
        elif self.in_h1:
            self.h1_parts.append(value)


def load_config() -> dict[str, Any]:
    defaults: dict[str, Any] = {
        "scan_roots": ["../papers"],
        "port": 8765,
    }
    try:
        user = json.loads(CONFIG_PATH.read_text(encoding="utf-8"))
        if isinstance(user, dict):
            defaults.update(user)
    except (OSError, json.JSONDecodeError):
        pass
    return defaults


def clean_text(value: Any, limit: int = 500) -> str:
    text = re.sub(r"\s+", " ", str(value or "")).strip()
    return text[:limit]


def clean_multiline(value: Any, limit: int = 200_000) -> str:
    return str(value or "").replace("\r\n", "\n").replace("\r", "\n")[:limit]


def human_size(size: int) -> str:
    number = float(size)
    for unit in ("B", "KB", "MB", "GB"):
        if number < 1024 or unit == "GB":
            return f"{number:.0f} {unit}" if unit == "B" else f"{number:.1f} {unit}"
        number /= 1024
    return f"{size} B"


def infer_tags(text: str) -> list[str]:
    # Tags are deliberately user-maintained. New papers start without inferred tags.
    return []


def read_head(path: Path, limit: int = 1_200_000) -> str:
    try:
        with path.open("rb") as handle:
            return handle.read(limit).decode("utf-8", errors="replace")
    except OSError:
        return ""


def extract_html_metadata(path: Path) -> dict[str, Any]:
    snippet = read_head(path)
    parser = HeadMetadataParser()
    try:
        parser.feed(snippet)
    except Exception:
        pass
    title = clean_text(
        (parser.meta.get("citation_title") or parser.meta.get("dc.title") or [""])[0]
        or " ".join(parser.title_parts)
        or " ".join(parser.h1_parts)
        or path.parent.name
    )
    authors = parser.meta.get("citation_author", [])
    year_match = re.search(r"\b(19|20)\d{2}\b", title + " " + snippet[:100_000])
    return {
        "title": title,
        "authors": [clean_text(item, 160) for item in authors[:12]],
        "year": int(year_match.group(0)) if year_match else None,
        "tags": infer_tags(title + " " + snippet[:120_000]),
    }


def safe_id(value: Any, fallback: str) -> str:
    candidate = str(value or "").strip().lower()
    if re.fullmatch(r"[a-z0-9][a-z0-9._-]{0,79}", candidate):
        return candidate
    fallback = re.sub(r"[^a-z0-9._-]+", "-", fallback.lower()).strip("-.")
    return fallback[:80] or "paper"


def normalize_string_list(value: Any, limit: int = 40) -> list[str]:
    if not isinstance(value, list):
        return []
    result: list[str] = []
    for item in value:
        text = clean_text(item, 160)
        if text and text not in result:
            result.append(text)
    return result[:limit]


def normalize_annotation_blocks(value: Any) -> list[dict[str, str]]:
    if not isinstance(value, list):
        return []
    blocks: list[dict[str, str]] = []
    seen_ids: set[str] = set()
    for index, item in enumerate(value[:500]):
        if not isinstance(item, dict):
            continue
        block_id = clean_text(item.get("id"), 80)
        if not re.fullmatch(r"[A-Za-z0-9._-]{1,80}", block_id) or block_id in seen_ids:
            block_id = f"note-{index + 1}"
            while block_id in seen_ids:
                block_id += "-copy"
        seen_ids.add(block_id)
        blocks.append({
            "id": block_id,
            "content": clean_multiline(item.get("content"), 20_000),
            "anchor_id": clean_text(item.get("anchor_id"), 160),
            "anchor_excerpt": clean_text(item.get("anchor_excerpt"), 500),
            "created_at": clean_text(item.get("created_at"), 80),
            "updated_at": clean_text(item.get("updated_at"), 80),
        })
    return blocks


def atomic_write_json(path: Path, payload: dict[str, Any]) -> None:
    temporary = path.with_name(path.name + ".tmp")
    temporary.write_text(json.dumps(payload, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    temporary.replace(path)


def reveal_in_file_manager(path: Path) -> None:
    target = path.resolve()
    if sys.platform == "darwin":
        subprocess.Popen(["open", "-R", str(target)])
    elif os.name == "nt":
        subprocess.Popen(["explorer.exe", "/select,", str(target)])
    elif sys.platform.startswith("linux"):
        subprocess.Popen(["xdg-open", str(target.parent)])
    else:
        raise OSError(f"Unsupported platform: {sys.platform}")


class LibraryScanner:
    def __init__(self, config: dict[str, Any]) -> None:
        self.config = config
        self.records: list[dict[str, Any]] = []
        self.records_by_id: dict[str, dict[str, Any]] = {}
        self.last_scan = 0.0
        self.errors: list[str] = []
        self.lock = threading.RLock()

    def _bootstrap_metadata(self, folder: Path) -> Path | None:
        candidates = [folder / "reader.html", folder / "reader-ipad.html"]
        candidates += sorted(folder.glob("*.html"))
        reader = next((path for path in candidates if path.is_file()), None)
        if not reader:
            return None
        extracted = extract_html_metadata(reader)
        readers: list[dict[str, Any]] = [{"label": "标准版", "path": reader.name, "primary": True}]
        ipad = folder / "reader-ipad.html"
        if ipad.exists() and ipad != reader:
            readers.append({"label": "iPad 版", "path": ipad.name, "primary": False})
        sources = []
        for pdf in sorted(folder.glob("source/*.pdf")) + sorted(folder.glob("*.pdf")):
            sources.append({"type": "pdf", "path": pdf.relative_to(folder).as_posix(), "label": pdf.name})
        metadata = {
            "schema_version": SCHEMA_VERSION,
            "id": safe_id(folder.name, folder.name),
            "title_zh": extracted["title"],
            "title_original": "",
            "authors": extracted["authors"],
            "year": extracted["year"],
            "venue": "",
            "doi": "",
            "arxiv": "",
            "url": "",
            "tags": extracted["tags"],
            "abstract_zh": "",
            "translation": {"status": "已完成", "scope": "待确认", "notes": ""},
            "reading_status": "未读",
            "favorite": False,
            "readers": readers,
            "sources": sources,
            "notes": "",
            "created_at": str(date.today()),
            "updated_at": str(date.today()),
        }
        metadata_path = folder / "paper.json"
        atomic_write_json(metadata_path, metadata)
        return metadata_path

    def _safe_relative_file(self, folder: Path, value: Any) -> Path | None:
        relative = clean_text(value, 800)
        if not relative:
            return None
        target = (folder / relative).resolve()
        try:
            target.relative_to(folder.resolve())
        except ValueError:
            return None
        return target

    def _load_paper(self, folder: Path, metadata_path: Path) -> dict[str, Any] | None:
        try:
            metadata = json.loads(metadata_path.read_text(encoding="utf-8"))
        except (OSError, json.JSONDecodeError) as exc:
            self.errors.append(f"{metadata_path}: {exc}")
            return None
        if not isinstance(metadata, dict):
            self.errors.append(f"{metadata_path}: root must be an object")
            return None

        paper_id = safe_id(metadata.get("id"), folder.name)
        readers: list[dict[str, Any]] = []
        missing_files: list[str] = []
        for index, item in enumerate(metadata.get("readers", [])):
            if not isinstance(item, dict):
                continue
            relative = clean_text(item.get("path"), 800)
            target = self._safe_relative_file(folder, relative)
            if not target:
                continue
            exists = target.is_file()
            if not exists:
                missing_files.append(relative)
            readers.append({
                "label": clean_text(item.get("label") or f"版本 {index + 1}", 80),
                "path": relative,
                "primary": bool(item.get("primary")),
                "exists": exists,
            })
        if not readers:
            self.errors.append(f"{metadata_path}: no readers declared")
            return None
        primary = next((item for item in readers if item["primary"] and item["exists"]), None)
        primary = primary or next((item for item in readers if item["exists"]), readers[0])

        sources: list[dict[str, Any]] = []
        for item in metadata.get("sources", []):
            if not isinstance(item, dict):
                continue
            relative = clean_text(item.get("path"), 800)
            target = self._safe_relative_file(folder, relative)
            if not target:
                continue
            exists = target.is_file()
            if not exists:
                missing_files.append(relative)
            sources.append({
                "type": clean_text(item.get("type") or "file", 40),
                "path": relative,
                "label": clean_text(item.get("label") or Path(relative).name, 120),
                "exists": exists,
            })
        pdf = next((item["path"] for item in sources if item["type"] == "pdf" and item["exists"]), None)
        primary_target = self._safe_relative_file(folder, primary["path"])
        primary_size = primary_target.stat().st_size if primary_target and primary_target.exists() else 0
        mtimes = [metadata_path.stat().st_mtime]
        mtimes += [
            target.stat().st_mtime
            for item in readers
            if (target := self._safe_relative_file(folder, item["path"])) and target.exists()
        ]
        modified = max(mtimes)
        translation = metadata.get("translation") if isinstance(metadata.get("translation"), dict) else {}
        tags = normalize_string_list(metadata.get("tags"), 200)
        title = clean_text(metadata.get("title_zh") or metadata.get("title_original") or folder.name, 500)
        authors = normalize_string_list(metadata.get("authors"), 30)
        year_value = metadata.get("year")
        year = int(year_value) if isinstance(year_value, int) or (isinstance(year_value, str) and year_value.isdigit()) else None
        variants = {item["label"]: item["path"] for item in readers if item["exists"]}
        complete = bool(title and readers and not missing_files)

        return {
            "id": paper_id,
            "folder_name": folder.name,
            "folder": str(folder.resolve()),
            "metadata_file": str(metadata_path.resolve()),
            "title": title,
            "title_original": clean_text(metadata.get("title_original"), 500),
            "authors": authors,
            "year": year,
            "venue": clean_text(metadata.get("venue"), 160),
            "doi": clean_text(metadata.get("doi"), 160),
            "arxiv": clean_text(metadata.get("arxiv"), 80),
            "url": clean_text(metadata.get("url"), 800),
            "description": clean_text(metadata.get("abstract_zh"), 1200),
            "tags": tags,
            "scope": clean_text(translation.get("scope") or "待确认", 120),
            "translation_status": clean_text(translation.get("status") or "待确认", 80),
            "translation_notes": clean_text(translation.get("notes"), 1200),
            "reading_status": clean_text(metadata.get("reading_status") or "未读", 40),
            "favorite": bool(metadata.get("favorite")),
            "notes": clean_text(metadata.get("notes"), 4000),
            "readers": readers,
            "sources": sources,
            "variants": variants,
            "reader_count": len(readers),
            "source_count": len(sources),
            "missing_files": missing_files,
            "metadata_complete": complete,
            "path": str(primary_target.resolve()) if primary_target else "",
            "base_dir": str(folder.resolve()),
            "main_file": primary["path"],
            "kind": "论文",
            "pdf": pdf,
            "modified": modified,
            "modified_label": datetime.fromtimestamp(modified).strftime("%Y-%m-%d"),
            "size": primary_size,
            "size_label": human_size(primary_size),
            "duplicate_count": 1,
            "metadata": metadata,
        }

    def scan(self) -> list[dict[str, Any]]:
        with self.lock:
            self.errors = []
            records: list[dict[str, Any]] = []
            seen_ids: set[str] = set()
            for root_value in self.config.get("scan_roots", []):
                configured_root = Path(os.path.expanduser(str(root_value)))
                if not configured_root.is_absolute():
                    configured_root = APP_DIR / configured_root
                root = configured_root.resolve()
                if not root.is_dir():
                    self.errors.append(f"Missing root: {root}")
                    continue
                for folder in sorted(path for path in root.iterdir() if path.is_dir() and not path.name.startswith(".")):
                    metadata_path = folder / "paper.json"
                    if not metadata_path.exists():
                        metadata_path = self._bootstrap_metadata(folder) or metadata_path
                    if not metadata_path.exists():
                        continue
                    record = self._load_paper(folder, metadata_path)
                    if not record:
                        continue
                    if record["id"] in seen_ids:
                        self.errors.append(f"Duplicate paper id: {record['id']}")
                        continue
                    seen_ids.add(record["id"])
                    records.append(record)
            records.sort(key=lambda item: item["modified"], reverse=True)
            self.records = records
            self.records_by_id = {item["id"]: item for item in records}
            self.last_scan = time.time()
            payload = self.payload()
            try:
                atomic_write_json(CACHE_PATH, payload)
            except OSError:
                pass
            return records

    def payload(self) -> dict[str, Any]:
        tag_counts = Counter(tag for record in self.records for tag in record["tags"])
        return {
            "papers": self.records,
            "roots": self.config.get("scan_roots", []),
            "last_scan": self.last_scan,
            "last_scan_label": datetime.fromtimestamp(self.last_scan).strftime("%Y-%m-%d %H:%M:%S") if self.last_scan else "尚未扫描",
            "errors": self.errors,
            "stats": {
                "total": len(self.records),
                "with_pdf": sum(bool(item["pdf"]) for item in self.records),
                "metadata_complete": sum(bool(item["metadata_complete"]) for item in self.records),
                "multiple_readers": sum(item["reader_count"] > 1 for item in self.records),
                "missing_files": sum(len(item["missing_files"]) for item in self.records),
                "tags": dict(tag_counts.most_common()),
            },
        }

    def get(self, paper_id: str) -> dict[str, Any] | None:
        return self.records_by_id.get(paper_id)

    def update_metadata(self, paper_id: str, updates: dict[str, Any]) -> dict[str, Any]:
        with self.lock:
            record = self.get(paper_id)
            if not record:
                raise KeyError(paper_id)
            metadata_path = Path(record["metadata_file"])
            metadata = json.loads(metadata_path.read_text(encoding="utf-8"))
            for key in ("title_zh", "title_original", "venue", "doi", "arxiv", "url", "abstract_zh", "notes"):
                if key in updates:
                    metadata[key] = clean_text(updates[key], 4000 if key in {"abstract_zh", "notes"} else 800)
            if "authors" in updates:
                metadata["authors"] = normalize_string_list(updates["authors"], 30)
            if "tags" in updates:
                metadata["tags"] = normalize_string_list(updates["tags"], 200)
            if "year" in updates:
                value = updates["year"]
                metadata["year"] = int(value) if str(value).isdigit() else None
            if "favorite" in updates:
                metadata["favorite"] = bool(updates["favorite"])
            if "reading_status" in updates:
                status = clean_text(updates["reading_status"], 40)
                metadata["reading_status"] = status if status in {"未读", "阅读中", "已读"} else "未读"
            translation = metadata.get("translation") if isinstance(metadata.get("translation"), dict) else {}
            if "translation_scope" in updates:
                translation["scope"] = clean_text(updates["translation_scope"], 120)
            if "translation_status" in updates:
                translation["status"] = clean_text(updates["translation_status"], 80)
            if "translation_notes" in updates:
                translation["notes"] = clean_text(updates["translation_notes"], 1200)
            metadata["translation"] = translation
            metadata["updated_at"] = str(date.today())
            atomic_write_json(metadata_path, metadata)
            self.scan()
            updated = self.get(paper_id)
            if not updated:
                raise RuntimeError("Paper disappeared after metadata update")
            return updated

    def _registered_reader(self, record: dict[str, Any], reader_path: str) -> bool:
        return any(item["path"] == reader_path for item in record.get("readers", []))

    def get_annotation(self, paper_id: str, reader_path: str) -> dict[str, Any]:
        with self.lock:
            record = self.get(paper_id)
            if not record:
                raise KeyError(paper_id)
            if not self._registered_reader(record, reader_path):
                raise ValueError("reader_not_registered")
            annotation_path = Path(record["folder"]) / "annotations.json"
            payload: dict[str, Any] = {"schema_version": 2, "paper_id": paper_id, "notes": {}}
            if annotation_path.exists():
                try:
                    loaded = json.loads(annotation_path.read_text(encoding="utf-8"))
                    if isinstance(loaded, dict):
                        payload = loaded
                except (OSError, json.JSONDecodeError):
                    pass
            notes = payload.get("notes") if isinstance(payload.get("notes"), dict) else {}
            note = notes.get(reader_path) if isinstance(notes.get(reader_path), dict) else {}
            blocks = normalize_annotation_blocks(note.get("blocks"))
            legacy_content = clean_multiline(note.get("content"))
            if not blocks and legacy_content:
                blocks = [{
                    "id": "legacy-note-1",
                    "content": legacy_content,
                    "anchor_id": "",
                    "anchor_excerpt": "",
                    "created_at": clean_text(note.get("updated_at"), 80),
                    "updated_at": clean_text(note.get("updated_at"), 80),
                }]
            return {
                "paper_id": paper_id,
                "reader": reader_path,
                "blocks": blocks,
                "updated_at": clean_text(note.get("updated_at"), 80),
                "file": str(annotation_path),
            }

    def save_annotation(self, paper_id: str, reader_path: str, blocks_value: Any) -> dict[str, Any]:
        with self.lock:
            record = self.get(paper_id)
            if not record:
                raise KeyError(paper_id)
            if not self._registered_reader(record, reader_path):
                raise ValueError("reader_not_registered")
            annotation_path = Path(record["folder"]) / "annotations.json"
            payload: dict[str, Any] = {"schema_version": 2, "paper_id": paper_id, "notes": {}}
            if annotation_path.exists():
                try:
                    loaded = json.loads(annotation_path.read_text(encoding="utf-8"))
                    if isinstance(loaded, dict):
                        payload = loaded
                except (OSError, json.JSONDecodeError):
                    pass
            notes = payload.get("notes") if isinstance(payload.get("notes"), dict) else {}
            now = datetime.now().astimezone().isoformat(timespec="seconds")
            blocks = normalize_annotation_blocks(blocks_value)
            previous = notes.get(reader_path) if isinstance(notes.get(reader_path), dict) else {}
            previous_blocks = {
                item["id"]: item
                for item in normalize_annotation_blocks(previous.get("blocks"))
            }
            for block in blocks:
                old = previous_blocks.get(block["id"], {})
                block["created_at"] = block["created_at"] or clean_text(old.get("created_at"), 80) or now
                block["updated_at"] = now
            notes[reader_path] = {"blocks": blocks, "updated_at": now}
            payload.update({"schema_version": 2, "paper_id": paper_id, "notes": notes})
            atomic_write_json(annotation_path, payload)
            return self.get_annotation(paper_id, reader_path)

    def delete_paper(self, paper_id: str) -> Path:
        with self.lock:
            record = self.get(paper_id)
            if not record:
                raise KeyError(paper_id)
            folder = Path(record["folder"]).resolve()
            papers_root = folder.parent
            trash_root = papers_root.parent / "trash"
            trash_root.mkdir(parents=True, exist_ok=True)
            stamp = datetime.now().strftime("%Y%m%d-%H%M%S")
            destination = trash_root / f"{folder.name}-{stamp}"
            counter = 1
            while destination.exists():
                destination = trash_root / f"{folder.name}-{stamp}-{counter}"
                counter += 1
            shutil.move(str(folder), str(destination))
            self.scan()
            return destination


CONFIG = load_config()
SCANNER = LibraryScanner(CONFIG)


class LibraryHandler(BaseHTTPRequestHandler):
    server_version = "PaperLibrary/2.0"

    def log_message(self, fmt: str, *args: Any) -> None:
        sys.stdout.write("[%s] %s\n" % (self.log_date_time_string(), fmt % args))

    def send_json(self, payload: Any, status: int = 200) -> None:
        body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        try:
            self.wfile.write(body)
        except (BrokenPipeError, ConnectionResetError):
            pass

    def send_file(self, path: Path) -> None:
        if not path.is_file():
            self.send_error(HTTPStatus.NOT_FOUND, "Not Found")
            return
        try:
            data = path.read_bytes()
        except OSError:
            self.send_error(HTTPStatus.INTERNAL_SERVER_ERROR, "Read Error")
            return
        mime = mimetypes.guess_type(path.name)[0] or "application/octet-stream"
        if mime.startswith("text/") or path.suffix.lower() in {".js", ".json", ".svg"}:
            mime += "; charset=utf-8"
        self.send_response(HTTPStatus.OK)
        self.send_header("Content-Type", mime)
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Cache-Control", "no-cache")
        self.end_headers()
        try:
            self.wfile.write(data)
        except (BrokenPipeError, ConnectionResetError):
            pass

    def send_reader_html(self, path: Path, record: dict[str, Any], reader_path: str) -> None:
        try:
            document = path.read_text(encoding="utf-8", errors="replace")
        except OSError:
            self.send_error(HTTPStatus.INTERNAL_SERVER_ERROR, "Read Error")
            return
        paper_id = html_module.escape(record["id"], quote=True)
        reader = html_module.escape(reader_path, quote=True)
        injection = (
            '\n<link rel="stylesheet" href="/katex/katex.min.css">'
            '\n<link rel="stylesheet" href="/formula-renderer.css">'
            '\n<script src="/katex/katex.min.js"></script>'
            '\n<script src="/katex/contrib/auto-render.min.js"></script>'
            '\n<script src="/formula-renderer.js"></script>'
            '\n<link rel="stylesheet" href="/annotation-sidebar.css">'
            f'\n<script src="/annotation-sidebar.js" data-paper-id="{paper_id}" data-reader="{reader}"></script>'
            '\n<link rel="stylesheet" href="/reader-layout.css">'
            '\n<script src="/reader-layout.js"></script>\n'
        )
        closing = document.lower().rfind("</body>")
        document = document[:closing] + injection + document[closing:] if closing >= 0 else document + injection
        body = document.encode("utf-8")
        self.send_response(HTTPStatus.OK)
        self.send_header("Content-Type", "text/html; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-cache")
        self.end_headers()
        try:
            self.wfile.write(body)
        except (BrokenPipeError, ConnectionResetError):
            pass

    def read_json_body(self) -> dict[str, Any]:
        try:
            length = min(int(self.headers.get("Content-Length", "0")), 1_000_000)
        except ValueError:
            length = 0
        if length <= 0:
            return {}
        payload = json.loads(self.rfile.read(length).decode("utf-8"))
        return payload if isinstance(payload, dict) else {}

    def do_GET(self) -> None:
        parsed = urllib.parse.urlparse(self.path)
        path = urllib.parse.unquote(parsed.path)
        if path == "/":
            self.send_file(STATIC_DIR / "index.html")
            return
        if path in {
            "/annotation-sidebar.js", "/annotation-sidebar.css",
            "/formula-renderer.js", "/formula-renderer.css",
            "/reader-layout.js", "/reader-layout.css",
        }:
            self.send_file(STATIC_DIR / path.lstrip("/"))
            return
        if path.startswith("/katex/"):
            katex_root = (STATIC_DIR / "katex").resolve()
            target = (STATIC_DIR / path.lstrip("/")).resolve()
            try:
                target.relative_to(katex_root)
            except ValueError:
                self.send_error(HTTPStatus.FORBIDDEN, "Forbidden")
                return
            self.send_file(target)
            return
        if path == "/api/catalog":
            self.send_json(SCANNER.payload())
            return
        if path.startswith("/api/annotations/"):
            paper_id = path.rsplit("/", 1)[-1]
            query = urllib.parse.parse_qs(parsed.query)
            reader = (query.get("reader") or [""])[0]
            try:
                self.send_json({"ok": True, "annotation": SCANNER.get_annotation(paper_id, reader)})
            except KeyError:
                self.send_json({"ok": False, "error": "paper_not_found"}, 404)
            except ValueError as exc:
                self.send_json({"ok": False, "error": str(exc)}, 400)
            return
        if path.startswith("/view/"):
            parts = path.split("/")
            if len(parts) < 3:
                self.send_error(HTTPStatus.NOT_FOUND, "Not Found")
                return
            record = SCANNER.get(parts[2])
            if not record:
                self.send_error(HTTPStatus.NOT_FOUND, "Paper Not Found")
                return
            relative = "/".join(parts[3:]) or record["main_file"]
            base = Path(record["folder"]).resolve()
            target = (base / relative).resolve()
            try:
                target.relative_to(base)
            except ValueError:
                self.send_error(HTTPStatus.FORBIDDEN, "Forbidden")
                return
            if target.suffix.lower() in {".html", ".htm"} and SCANNER._registered_reader(record, relative):
                self.send_reader_html(target, record, relative)
            else:
                self.send_file(target)
            return
        self.send_error(HTTPStatus.NOT_FOUND, "Not Found")

    def do_POST(self) -> None:
        parsed = urllib.parse.urlparse(self.path)
        if parsed.path == "/api/rescan":
            SCANNER.scan()
            self.send_json(SCANNER.payload())
            return
        if parsed.path.startswith("/api/annotations/"):
            paper_id = urllib.parse.unquote(parsed.path.rsplit("/", 1)[-1])
            query = urllib.parse.parse_qs(parsed.query)
            reader = (query.get("reader") or [""])[0]
            try:
                body = self.read_json_body()
                blocks = body.get("blocks")
                if not isinstance(blocks, list) and "content" in body:
                    blocks = [{"id": "legacy-note-1", "content": body.get("content", "")}]
                annotation = SCANNER.save_annotation(paper_id, reader, blocks or [])
                self.send_json({"ok": True, "annotation": annotation})
            except KeyError:
                self.send_json({"ok": False, "error": "paper_not_found"}, 404)
            except ValueError as exc:
                self.send_json({"ok": False, "error": str(exc)}, 400)
            return
        if parsed.path.startswith("/api/papers/"):
            paper_id = urllib.parse.unquote(parsed.path.rsplit("/", 1)[-1])
            try:
                updated = SCANNER.update_metadata(paper_id, self.read_json_body())
                self.send_json({"ok": True, "paper": updated})
            except KeyError:
                self.send_json({"ok": False, "error": "paper_not_found"}, 404)
            except (OSError, ValueError, json.JSONDecodeError) as exc:
                self.send_json({"ok": False, "error": str(exc)}, 400)
            return
        if parsed.path == "/api/reveal":
            query = urllib.parse.parse_qs(parsed.query)
            record = SCANNER.get((query.get("id") or [""])[0])
            if not record:
                self.send_json({"ok": False, "error": "paper_not_found"}, 404)
                return
            try:
                reveal_in_file_manager(Path(record["metadata_file"]))
                self.send_json({"ok": True})
            except OSError as exc:
                self.send_json({"ok": False, "error": str(exc)}, 500)
            return
        self.send_error(HTTPStatus.NOT_FOUND, "Not Found")

    def do_DELETE(self) -> None:
        parsed = urllib.parse.urlparse(self.path)
        if parsed.path.startswith("/api/papers/"):
            paper_id = urllib.parse.unquote(parsed.path.rsplit("/", 1)[-1])
            try:
                destination = SCANNER.delete_paper(paper_id)
                self.send_json({"ok": True, "trash_path": str(destination), "catalog": SCANNER.payload()})
            except KeyError:
                self.send_json({"ok": False, "error": "paper_not_found"}, 404)
            except OSError as exc:
                self.send_json({"ok": False, "error": str(exc)}, 500)
            return
        self.send_error(HTTPStatus.NOT_FOUND, "Not Found")


def main() -> None:
    SCANNER.scan()
    preferred_port = int(CONFIG.get("port", 8765))
    server = None
    port = preferred_port
    for candidate in range(preferred_port, preferred_port + 20):
        try:
            server = ThreadingHTTPServer(("127.0.0.1", candidate), LibraryHandler)
            port = candidate
            break
        except OSError:
            continue
    if server is None:
        raise RuntimeError("No local port is available")
    url = f"http://127.0.0.1:{port}/"
    print(f"\n中文论文馆已启动：{url}")
    print(f"已加载 {len(SCANNER.records)} 篇论文。关闭此窗口即可停止。\n")
    if os.environ.get("PAPER_LIBRARY_NO_BROWSER") != "1":
        threading.Timer(0.7, lambda: webbrowser.open(url)).start()
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        server.server_close()


if __name__ == "__main__":
    main()
