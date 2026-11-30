#!/usr/bin/env python3
"""Gera wiki-search-index.json a partir dos HTML/CSV reais da Wiki Desordem.

Uso: python3 tools/generate_wiki_index.py
O arquivo gerado é consumido por wiki-search.js no navegador.
"""

import csv
import html
import json
import re
import unicodedata
from collections import Counter
from datetime import datetime, timezone
from html.parser import HTMLParser
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
WIKI_ROOT = ROOT / "Sistema"
OUTPUT = ROOT / "wiki-search-index.json"

STOPWORDS = {
    "a", "as", "ao", "aos", "com", "como", "da", "de", "do", "das", "dos", "e", "em",
    "entre", "for", "isso", "já", "mais", "mas", "me", "no", "nos", "num", "uma",
    "um", "ou", "para", "pela", "pelas", "pelo", "pelos", "por", "que", "se", "sem",
    "ser", "sua", "suas", "seu", "seus", "te", "um", "uma", "vez", "porém", "são",
    "essa", "esse", "esta", "este", "após", "antes", "até", "cada", "lá", "onde",
}

PAGE_TITLE_RE = re.compile(r"[0-9a-f]{32}$", re.IGNORECASE)
SPACE_RE = re.compile(r"\s+")


def clean_name(value):
    value = re.sub(r"\.(html|csv)$", "", value, flags=re.IGNORECASE)
    value = PAGE_TITLE_RE.sub("", value)
    value = re.sub(r"[-_]+", " ", value)
    return SPACE_RE.sub(" ", value).strip()


def normalize(value):
    value = unicodedata.normalize("NFD", str(value).lower())
    value = "".join(ch for ch in value if unicodedata.category(ch) != "Mn")
    return value


def slugify(value):
    slug = re.sub(r"[^a-z0-9]+", "-", normalize(value)).strip("-")
    return slug or "secao"


class WikiHtmlParser(HTMLParser):
    def __init__(self):
        super().__init__(convert_charrefs=True)
        self.skip_depth = 0
        self.parts = []
        self.heading = None
        self.headings = []
        self.title = ""
        self.in_title = False
        self.title_parts = []

    def handle_starttag(self, tag, attrs):
        attributes = dict(attrs)
        if tag in ("style", "script", "noscript"):
            self.skip_depth += 1
            return
        if self.skip_depth:
            return
        if tag == "title":
            self.in_title = True
            self.title_parts = []
        if re.fullmatch(r"h[1-6]", tag):
            self.heading = {"tag": tag, "id": attributes.get("id", ""), "parts": []}
        if tag == "br":
            self.parts.append(" ")

    def handle_endtag(self, tag):
        if tag in ("style", "script", "noscript"):
            self.skip_depth = max(0, self.skip_depth - 1)
            return
        if self.skip_depth:
            return
        if tag == "title":
            self.in_title = False
            title = SPACE_RE.sub(" ", "".join(self.title_parts)).strip()
            if title and not self.title:
                self.title = clean_name(title)
        if self.heading and tag == self.heading["tag"]:
            text = SPACE_RE.sub(" ", "".join(self.heading["parts"])).strip()
            if text:
                self.headings.append({
                    "id": self.heading["id"] or slugify(text),
                    "text": text[:180],
                })
            self.heading = None

    def handle_data(self, data):
        if self.skip_depth:
            return
        text = html.unescape(data)
        if self.in_title:
            self.title_parts.append(text)
        if self.heading:
            self.heading["parts"].append(text)
        self.parts.append(text)


def section_from_path(relative_path):
    parts = relative_path.split("/")
    if parts and parts[0] == "Sistema":
        parts = parts[1:]
    if parts and parts[0] == "DESORDEM":
        parts = parts[1:]
    parts = [clean_name(part) for part in parts[:-1]]
    return " / ".join(part for part in parts if part)


def top_keywords(content, headings, section, extra=()):
    words = re.findall(r"[a-z]{4,}", normalize(content))
    counter = Counter(word for word in words if word not in STOPWORDS)
    keywords = []
    for source in list(extra) + [heading["text"] for heading in headings] + [section]:
        for word in re.findall(r"[a-z]{4,}", normalize(source)):
            if word not in STOPWORDS and word not in keywords:
                keywords.append(word)
    for word, _ in counter.most_common(20):
        if word not in keywords:
            keywords.append(word)
    return keywords[:32]


def build_document(relative_path):
    absolute = ROOT / relative_path
    raw = absolute.read_text(encoding="utf-8", errors="ignore")
    section = section_from_path(relative_path)
    title = clean_name(absolute.name)

    if relative_path.lower().endswith(".csv"):
        reader = csv.reader(raw.splitlines())
        rows = [row for row in reader if any(cell.strip() for cell in row)]
        header = rows[0] if rows else []
        cells = []
        for row in rows:
            cells.extend(cell.strip() for cell in row if cell.strip())
        content = SPACE_RE.sub(" ", " | ".join(cells)).strip()[:8000]
        headings = []
        if header:
            headings = [{"id": "cabecalho", "text": " | ".join(header)[:180]}]
        extra = [cell for row in rows[1:] for cell in row[:1] if cell.strip()]
        keywords = top_keywords(content, headings, section, extra)
        kind = "tabela"
    else:
        parser = WikiHtmlParser()
        parser.feed(raw)
        headings = parser.headings
        title = parser.title or title
        content = SPACE_RE.sub(" ", html.unescape(" ".join(parser.parts))).strip()[:8000]
        keywords = top_keywords(content, headings, section)
        kind = "pagina"

    return {
        "path": relative_path,
        "title": title,
        "section": section,
        "kind": kind,
        "headings": headings,
        "keywords": keywords,
        "content": content,
    }


def main():
    paths = []
    for absolute in sorted(WIKI_ROOT.rglob("*")):
        if absolute.suffix.lower() in (".html", ".csv"):
            paths.append(absolute.relative_to(ROOT).as_posix())

    documents = []
    for relative_path in paths:
        try:
            documents.append(build_document(relative_path))
        except Exception as error:  # não aborta o índice por um arquivo isolado
            print(f"aviso: falha ao indexar {relative_path}: {error}")

    payload = {
        "version": 1,
        "generatedAt": datetime.now(timezone.utc).isoformat(),
        "documents": documents,
    }
    OUTPUT.write_text(
        json.dumps(payload, ensure_ascii=False, separators=(",", ":")),
        encoding="utf-8",
    )
    print(f"OK: {len(documents)} documentos indexados em {OUTPUT.name}")


if __name__ == "__main__":
    main()
