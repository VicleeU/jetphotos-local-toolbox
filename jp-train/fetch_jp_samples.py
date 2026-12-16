#!/usr/bin/env python3
"""Download recent accepted full-size aircraft photos from JetPhotos.

This script is deliberately polite and compliant. It uses a normal browser
User-Agent, makes a single best-effort pass, and waits ~0.3s between requests.

STOP / NO BYPASS POLICY
-----------------------
If JetPhotos (or its CDN) presents a hard block, CAPTCHA, or Cloudflare
Turnstile "Checking your browser" challenge -- detected via HTTP 403/429 status
or known challenge markers in the response body -- the script STOPS
immediately, prints a clear message naming the block, and exits with code 2.

It will NOT rotate User-Agents, solve CAPTCHAs, hop proxies, retry against the
block, or otherwise attempt to evade any anti-bot protection. There is no
bypass attempt of any kind.

Only the Python standard library and PIL are used.
"""

import html
import os
import re
import sys
import time
import urllib.error
import urllib.request

from PIL import Image

OUT_DIR = os.path.join(os.path.dirname(os.path.abspath(__file__)), "jp_accepted_samples")
TARGET_DEFAULT = 24
MIN_W = 800
MIN_H = 600
DELAY = 0.3
TIMEOUT = 20

USER_AGENT = (
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) "
    "AppleWebKit/537.36 (KHTML, like Gecko) "
    "Chrome/124.0.0.0 Safari/537.36"
)
HEADERS = {
    "User-Agent": USER_AGENT,
    "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8",
    "Accept-Language": "en-US,en;q=0.9",
}

CANDIDATE_LISTING_URLS = [
    "https://www.jetphotos.com/latest",
    "https://www.jetphotos.com/showphotos.php",
    "https://www.jetphotos.com/",
]

BLOCK_MARKERS = [
    "Attention Required! | Cloudflare",
    "Sorry, you have been blocked",
    "Checking your browser",
    "cf-challenge",
    "turnstile",
    "captcha",
    "__cf_chl",
]


def detect_block(status, body):
    """Return a description if status/body indicate a hard block, else None."""
    text = body.decode("utf-8", "ignore") if isinstance(body, bytes) else (body or "")
    low = text.lower()
    markers = [m for m in BLOCK_MARKERS if m.lower() in low]
    if status in (403, 429) or markers:
        parts = []
        if status in (403, 429):
            parts.append("HTTP {}".format(status))
        if markers:
            parts.append("challenge marker '{}'".format(markers[0]))
        return " / ".join(parts) if parts else "hard block"
    return None


def stop_on_block(block_name, url):
    """Print the primary STOP message and exit with code 2. No bypass."""
    print("STOP: JetPhotos access is blocked -- {} (URL: {})".format(block_name, url))
    print(
        "Aborting. No User-Agent rotation, no CAPTCHA solving, no proxy hopping, "
        "no retries against the block."
    )
    raise SystemExit(2)


def fetch(url):
    """Return (status, body_bytes). status is None on a transport error.

    urllib.request honours the proxy environment variables automatically.
    """
    req = urllib.request.Request(url, headers=HEADERS)
    try:
        with urllib.request.urlopen(req, timeout=TIMEOUT) as resp:
            status = resp.status
            body = resp.read()
    except urllib.error.HTTPError as exc:
        status = exc.code
        try:
            body = exc.read()
        except Exception:
            body = b""
    except Exception:
        status = None
        body = b""
    time.sleep(DELAY)
    return status, body


def extract_photo_ids(page):
    ids = []
    for match in re.finditer(r"/photo/(\d+)", page):
        pid = match.group(1)
        if pid not in ids:
            ids.append(pid)
    return ids


def extract_full_urls(page):
    urls = []
    pattern = re.compile(r'(?:https?:)?//cdn\.jetphotos\.com/full/[^\s"\'<>()]+', re.I)
    for match in pattern.finditer(page):
        url = html.unescape(match.group(0)).rstrip(" ,;")
        if url.startswith("//"):
            url = "https:" + url
        if url not in urls:
            urls.append(url)
    for match in re.finditer(r"<meta[^>]+(?:property|name)=[\"']og:image[\"'][^>]*>", page, re.I):
        content = re.search(r"content=[\"']([^\"']+)[\"']", match.group(0), re.I)
        if content:
            url = html.unescape(content.group(1))
            if "cdn.jetphotos.com/full/" in url and url not in urls:
                urls.append(url)
    return urls


def save_and_validate(pid, data):
    """Write JPEG bytes to a temp file, validate with PIL, then commit.

    Returns (outcome, info) where outcome is 'ok', 'duplicate', or 'invalid'.
    """
    dest = os.path.join(OUT_DIR, "jp_{}.jpg".format(pid))
    if os.path.exists(dest):
        return "duplicate", None
    tmp = dest + ".part"
    try:
        with open(tmp, "wb") as handle:
            handle.write(data)
        with Image.open(tmp) as image:
            image.load()
            if image.format != "JPEG":
                raise ValueError("not a JPEG")
            width, height = image.size
            if width < MIN_W or height < MIN_H:
                raise ValueError("too small ({}x{})".format(width, height))
        os.replace(tmp, dest)
        return "ok", (dest, width, height)
    except Exception as exc:
        if os.path.exists(tmp):
            os.remove(tmp)
        return "invalid", str(exc)


def try_add(pid, urls, target, results, added_ids):
    """Try the candidate full-size URLs for one photo until one validates."""
    if pid in added_ids or len(results) >= target:
        return
    for url in urls:
        status, data = fetch(url)
        block = detect_block(status, data)
        if block:
            stop_on_block(block, url)
        if status != 200 or not data:
            continue
        outcome, info = save_and_validate(pid, data)
        if outcome == "ok":
            added_ids.add(pid)
            results.append(info)
            print("{} {}x{}".format(os.path.basename(info[0]), info[1], info[2]))
            break
        if outcome == "duplicate":
            added_ids.add(pid)
            break
        print("  skipped jp_{}.jpg (invalid: {})".format(pid, info))


def main():
    try:
        target = int(os.environ.get("JP_TARGET", TARGET_DEFAULT))
    except ValueError:
        target = TARGET_DEFAULT
    target = max(1, min(30, target))

    os.makedirs(OUT_DIR, exist_ok=True)
    results = []
    added_ids = set()

    listing_html = None
    for url in CANDIDATE_LISTING_URLS:
        print("Fetching listing: {}".format(url))
        status, body = fetch(url)
        block = detect_block(status, body)
        if block:
            stop_on_block(block, url)
        if status == 200 and body:
            listing_html = body.decode("utf-8", "ignore")
            break
        print("  unavailable (status {}); trying next candidate".format(status))

    if listing_html is None:
        print("No listing page could be loaded (no block detected).")
    else:
        ids = extract_photo_ids(listing_html)
        direct_urls = extract_full_urls(listing_html)
        print("Found {} photo id(s) and {} direct full-size URL(s).".format(
            len(ids), len(direct_urls)))

        for pid in ids:
            if len(results) >= target:
                break
            page_url = "https://www.jetphotos.com/photo/" + pid
            status, body = fetch(page_url)
            block = detect_block(status, body)
            if block:
                stop_on_block(block, page_url)
            urls = []
            if status == 200 and body:
                urls = extract_full_urls(body.decode("utf-8", "ignore"))
            try_add(pid, urls, target, results, added_ids)

        for url in direct_urls:
            if len(results) >= target:
                break
            match = re.search(r"(\d+)\.jpg", url)
            if not match:
                continue
            try_add(match.group(1), [url], target, results, added_ids)

    print("Downloaded {} images".format(len(results)))
    print("Resolutions: " + ", ".join(
        "{}: {}x{}".format(os.path.basename(path), width, height)
        for path, width, height in results
    ))


if __name__ == "__main__":
    main()
