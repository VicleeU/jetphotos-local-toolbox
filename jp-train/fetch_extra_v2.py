#!/usr/bin/env python3
"""Download ~105 diverse high-resolution aviation photos from Wikimedia Commons."""

import json
import os
import re
import time
import urllib.parse
import urllib.request

import cv2

API_URL = "https://commons.wikimedia.org/w/api.php"
USER_AGENT = "JetPhotosTrainer/2.0 (local research)"

BASE_DIR = os.path.dirname(os.path.abspath(__file__))
OLD_DIR = os.path.join(BASE_DIR, "extra_images")
OUT_DIR = os.path.join(BASE_DIR, "extra_images_v2")

TARGET = 105
PER_CATEGORY = 12
MAX_ROUNDS = 6

CATEGORIES = [
    "Category:Aircraft taking off",
    "Category:Aircraft landing",
    "Category:Airliners in flight",
    "Category:Boeing 747 in flight",
    "Category:Airbus A380 in flight",
    "Category:Airbus A340 in flight",
    "Category:ATR 72",
    "Category:Bombardier CRJ700 series",
    "Category:McDonnell Douglas MD-80",
    "Category:Aircraft at night",
    "Category:Airliners taxiing",
    "Category:Embraer E-Jet family",
    "Category:De Havilland Canada Dash 8",
]


def api_get(params):
    params = dict(params)
    params.update({"format": "json", "formatversion": "2"})
    url = API_URL + "?" + urllib.parse.urlencode(params)
    req = urllib.request.Request(url, headers={"User-Agent": USER_AGENT})
    with urllib.request.urlopen(req, timeout=30) as resp:
        return json.loads(resp.read().decode("utf-8"))


def existing_pageids():
    seen = set()
    sources = (
        (OLD_DIR, re.compile(r"^wm_(\d+)\.jpg$")),
        (OUT_DIR, re.compile(r"^wm2_(\d+)\.jpg$")),
    )
    for directory, pattern in sources:
        try:
            names = os.listdir(directory)
        except OSError:
            continue
        for name in names:
            match = pattern.match(name)
            if match:
                seen.add(int(match.group(1)))
    return seen


def collect_category(category, seen, wanted):
    params = {
        "action": "query",
        "generator": "categorymembers",
        "gcmtitle": category,
        "gcmtype": "file",
        "gcmnamespace": "6",
        "gcmlimit": "50",
        "prop": "imageinfo",
        "iiprop": "url|size|mime",
        "iiurlwidth": "1600",
    }
    picked = 0
    token = None
    while picked < wanted:
        query = dict(params)
        if token:
            query["gcmcontinue"] = token
        try:
            data = api_get(query)
        except Exception as exc:
            print("  [warn] API error for {}: {}".format(category, exc))
            break

        pages = (data.get("query") or {}).get("pages", [])
        for page in sorted(pages, key=lambda p: p.get("pageid", 0)):
            if picked >= wanted:
                break
            pid = page.get("pageid")
            if not pid or pid in seen:
                continue
            info = (page.get("imageinfo") or [None])[0]
            if not info or info.get("mime") != "image/jpeg":
                continue
            width, height = info.get("width", 0), info.get("height", 0)
            if width < 1000 or height < 600 or height == 0:
                continue
            if not (1.15 <= width / height <= 2.1):
                continue
            seen.add(pid)
            picked += 1
            yield pid, info

        token = (data.get("continue") or {}).get("gcmcontinue")
        if not token:
            break


def download_image(pid, info):
    url = info.get("thumburl") or info.get("url")
    if not url:
        raise ValueError("no image url")
    dest = os.path.join(OUT_DIR, "wm2_{}.jpg".format(pid))
    req = urllib.request.Request(url, headers={"User-Agent": USER_AGENT})
    with urllib.request.urlopen(req, timeout=60) as resp, open(dest, "wb") as fh:
        fh.write(resp.read())
    if cv2.imread(dest) is None:
        try:
            os.remove(dest)
        except OSError:
            pass
        raise ValueError("cv2 could not decode image")


def main():
    os.makedirs(OUT_DIR, exist_ok=True)
    seen = existing_pageids()
    downloaded = 0

    for round_no in range(1, MAX_ROUNDS + 1):
        if downloaded >= TARGET:
            break
        before = downloaded
        print("\n=== Round {} ===".format(round_no))
        for category in CATEGORIES:
            if downloaded >= TARGET:
                break
            print("[category] {}".format(category))
            for pid, info in collect_category(category, seen, PER_CATEGORY):
                if downloaded >= TARGET:
                    break
                try:
                    download_image(pid, info)
                except Exception as exc:
                    print("  [skip] pageid {}: {}".format(pid, exc))
                    continue
                downloaded += 1
                print("  [{}/{}] wm2_{}.jpg".format(downloaded, TARGET, pid))
                time.sleep(0.15)
        if downloaded == before:
            print("No new images this round; stopping.")
            break

    final_count = len([
        name for name in os.listdir(OUT_DIR)
        if re.match(r"^wm2_\d+\.jpg$", name)
    ])
    print("\nDone. Downloaded {} images this run; {} total in {}.".format(
        downloaded, final_count, OUT_DIR))


if __name__ == "__main__":
    main()
