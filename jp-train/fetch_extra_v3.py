#!/usr/bin/env python3
"""Download 64 representative aviation spotting photos from Wikimedia Commons."""

import os
import re
import time

import cv2
import requests

API_URL = "https://commons.wikimedia.org/w/api.php"
USER_AGENT = "JetPhotosTrainer/3.0 (local research; contact: local@example.com)"
HEADERS = {"User-Agent": USER_AGENT}

BASE_DIR = os.path.dirname(os.path.abspath(__file__))
OUT_DIR = os.path.join(BASE_DIR, "extra_images_v3")

CATEGORIES = [
    "Category:Airbus A320 taxiing",
    "Category:Airbus A350 taxiing",
    "Category:Boeing 737-800 taxiing",
    "Category:Boeing 777-300ER taxiing",
    "Category:Boeing 787 taxiing",
    "Category:Airbus A330 landing",
    "Category:Boeing 737 landing",
    "Category:Airbus A321 taking off",
    "Category:Boeing 787 taking off",
    "Category:Airbus A350 landing",
    "Category:Boeing 777 landing",
]

PER_CATEGORY = 8
TOTAL_TARGET = 64
THUMB_WIDTH = 1280
SLEEP_BETWEEN = 0.4
BACKOFF_429 = 3.0
MAX_RETRIES = 1

EXISTING_PATTERNS = [
    (os.path.join(BASE_DIR, "extra_images"), re.compile(r"^wm_(\d+)\.jpg$")),
    (os.path.join(BASE_DIR, "extra_images_v2"), re.compile(r"^wm2_(\d+)\.jpg$")),
    (OUT_DIR, re.compile(r"^wm3_(\d+)\.jpg$")),
]


def load_existing_pageids():
    ids = set()
    for directory, pattern in EXISTING_PATTERNS:
        if not os.path.isdir(directory):
            continue
        for name in os.listdir(directory):
            m = pattern.match(name)
            if m:
                ids.add(int(m.group(1)))
    return ids


def fetch_category_files(category, session):
    """Yield (pageid, imageinfo) for files in a category, following continuation."""
    params = {
        "action": "query",
        "format": "json",
        "generator": "categorymembers",
        "gcmtype": "file",
        "gcmnamespace": 6,
        "gcmlimit": 50,
        "prop": "imageinfo",
        "iiprop": "url|size|mime",
        "iiurlwidth": THUMB_WIDTH,
        "gcmtitle": category,
    }
    while True:
        resp = session.get(API_URL, params=params, headers=HEADERS, timeout=30)
        resp.raise_for_status()
        data = resp.json()
        pages = data.get("query", {}).get("pages", {})
        for page in pages.values():
            imageinfo = page.get("imageinfo")
            if imageinfo:
                yield page["pageid"], imageinfo[0]
        if "continue" not in data:
            break
        params.update(data["continue"])


def passes_filter(info):
    if info.get("mime") != "image/jpeg":
        return False
    w = info.get("width", 0)
    h = info.get("height", 0)
    if w < 1000 or h < 600:
        return False
    return 1.2 <= w / h <= 2.1


def download_image(session, url, dest):
    """Download url to dest; verify with cv2. Return True on success."""
    for attempt in range(MAX_RETRIES + 1):
        try:
            resp = session.get(url, headers=HEADERS, timeout=30)
            if resp.status_code == 429:
                if attempt < MAX_RETRIES:
                    time.sleep(BACKOFF_429)
                    continue
                return False
            if resp.status_code != 200:
                return False
            with open(dest, "wb") as f:
                f.write(resp.content)
            if cv2.imread(dest) is None:
                os.remove(dest)
                return False
            return True
        except Exception as exc:
            print(f"    download error: {exc}")
            return False
    return False


def main():
    os.makedirs(OUT_DIR, exist_ok=True)
    existing = load_existing_pageids()
    print(f"Existing pageids found: {len(existing)}")

    session = requests.Session()
    downloaded = 0

    for category in CATEGORIES:
        if downloaded >= TOTAL_TARGET:
            break
        cat_count = 0
        print(f"\n== {category} ==")
        try:
            for pageid, info in fetch_category_files(category, session):
                if cat_count >= PER_CATEGORY or downloaded >= TOTAL_TARGET:
                    break
                if pageid in existing or not passes_filter(info):
                    continue
                url = info.get("thumburl") or info.get("url")
                if not url:
                    continue
                dest = os.path.join(OUT_DIR, f"wm3_{pageid}.jpg")
                ok = download_image(session, url, dest)
                time.sleep(SLEEP_BETWEEN)
                if not ok:
                    continue
                existing.add(pageid)
                downloaded += 1
                cat_count += 1
                print(
                    f"  [{downloaded}/{TOTAL_TARGET}] wm3_{pageid}.jpg "
                    f"({info['width']}x{info['height']})"
                )
        except Exception as exc:
            print(f"  category error: {exc}")
            continue

    print(f"\nDone. Downloaded {downloaded} images to {OUT_DIR}")


if __name__ == "__main__":
    main()

# 模型: 仅主Agent
