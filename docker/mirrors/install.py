"""Choose a mirror from inside the build network, then let pip/apt verify the packages."""

import json
import os
import platform
import re
import subprocess
import sys
from concurrent.futures import ThreadPoolExecutor, as_completed
from http.client import HTTPException
from pathlib import Path
from urllib.parse import urljoin, urlsplit
from urllib.request import Request, urlopen


def probe(group, source):
    if group == "debian":
        suite = platform.freedesktop_os_release()["VERSION_CODENAME"]
        url = source + f"debian/dists/{suite}/InRelease"
        signature = b"-----BEGIN PGP SIGNED MESSAGE"
    else:
        project, suffix = (
            ("torchvision", "cp312-cp312-linux_x86_64.whl")
            if group == "cu124"
            else ("flask", "py3-none-any.whl")
        )
        with urlopen(source + project + "/", timeout=3) as index:
            links = re.findall(r'href=["\x27]([^"\x27]+)', index.read(1_000_000).decode())
            wheel = next(link for link in reversed(links) if urlsplit(link).path.endswith(suffix))
            url = urljoin(index.url, wheel)
        signature = b"PK\x03\x04"
    with urlopen(Request(url, headers={"Range": "bytes=0-65535"}), timeout=3) as response:
        return response.read(65536).startswith(signature)


def ranked(group, sources):
    # Start installing as soon as the first real sample arrives. A failed sample
    # can still be a usable fallback (e.g. a mirror that blocks Range requests).
    with ThreadPoolExecutor(max_workers=6) as pool:
        pending = {pool.submit(probe, group, url): url for url in sources}
        fallback = []
        for future in as_completed(pending):
            try:
                if future.result():
                    yield pending[future]
                    continue
            except (OSError, HTTPException, StopIteration, ValueError):
                pass
            fallback.append(pending[future])
        yield from fallback


def install_debian(source, packages):
    sources = Path("/etc/apt/sources.list.d/debian.sources")
    original = sources.read_text()
    apt = ["apt-get", "-o", "Acquire::Retries=1", "-o", "Acquire::https::Timeout=20"]
    try:
        sources.write_text(re.sub(r"https?://deb\.debian\.org/", source, original))
        subprocess.run([*apt, "update", "--error-on=any"], check=True)
        subprocess.run([*apt, "install", "-y", "--no-install-recommends", *packages], check=True)
    finally:
        sources.write_text(original)


def install(group, packages):
    sources = json.loads(Path(__file__).with_name("sources.json").read_text())[group]
    mirrors = ranked(group, sources)
    if group == "cu124":
        index = os.environ["TORCH_INDEX_URL"]
        if index.rstrip("/") != "https://download.pytorch.org/whl/cu124":
            mirrors = [index]

    for source in mirrors:
        print(f"[{group}] {urlsplit(source).hostname}", flush=True)
        try:
            if group == "debian":
                install_debian(source, packages)
            else:
                pip = [sys.executable, "-m", "pip", "install", "--disable-pip-version-check"]
                timeout = "180" if group == "cu124" else "30"
                options = ["--no-input", "--retries", "1", "--timeout", timeout]
                subprocess.run([*pip, *options, "--index-url", source, *packages], check=True)
            return
        except subprocess.CalledProcessError as error:
            print(f"[{group}] install failed ({error.returncode})", flush=True)
    raise SystemExit(f"[{group}] all sources failed")


if __name__ == "__main__":
    install(sys.argv[1], sys.argv[2:])
