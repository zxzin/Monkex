"""Build a self-contained observer backend and curated web resources."""
from pathlib import Path
import json
import shutil
import subprocess
import sys

ROOT = Path(__file__).resolve().parents[1]
WEB_FILES = ["index.html", "styles.css", "app.js", "banana-tree.js", "read-play.js", "task-navigation.js", "locale.js",
    "reminders.html", "reminders.js", "reminders.css",
    "en/index.html", "en/app.js", "en/banana-tree.js", "en/read-play.js", "en/task-navigation.js",
    "assets/monkey-banana-2026-09-07/banana-tree.png",
    "assets/monkey-banana-2026-09-07/gold-chain-monkey.png",
    "assets/monkey-banana-2026-09-07/pixel-banana-v4-diagonal.png",
    "assets/monkey-banana-2026-09-07/pixel-banana-peel-v1.png",
    "assets/monkey-banana-2026-09-07/pixel-banana-green-v1.png",
    "assets/monkex-coins-2026-09-07/banana-coin-v1.png",
    "assets/monkex-health-2026-10-30/clever-monkey-expressions.png",
    "assets/monkey-run-2026-09-07/run-atlas.png"]


def build_antigravity_access(output):
    """Compile the macOS-only, non-prompting Accessibility reader."""
    sources = sorted((ROOT / "twin_shell" / "antigravity_native").glob("*.swift"))
    destination = output / "monkex-antigravity-access"
    output.mkdir(parents=True, exist_ok=True)
    subprocess.run(["xcrun", "swiftc", "-O", *map(str, sources), "-o", str(destination)], check=True)
    return destination


def main():
    output = ROOT / "build/monkex"
    if sys.argv[1:] == ["--antigravity-helper-only"] and sys.platform == "darwin":
        print(build_antigravity_access(output))
        return
    subprocess.run(["node", str(ROOT / "scripts/build_monkex_english.mjs"), "--app-only"], check=True)
    native = ROOT / "desktop_shell/src-tauri"
    output.mkdir(parents=True, exist_ok=True)
    triple = next(line.split(": ", 1)[1] for line in subprocess.check_output(
        ["rustc", "-vV"], text=True).splitlines() if line.startswith("host:"))
    mac_resources = (["--add-binary", str(build_antigravity_access(output)) + ":."]
                     if sys.platform == "darwin" else [])
    subprocess.run([sys.executable, "-m", "PyInstaller", "--noconfirm", "--clean", "--onefile", *mac_resources,
        "--name", "monkex-backend", "--paths", str(ROOT), "--exclude-module", "twin_core",
        "--distpath", str(output / "dist"), "--workpath", str(output / "work"),
        "--specpath", str(output), str(ROOT / "scripts/work_twin_shell.py")], check=True)
    suffix = ".exe" if sys.platform == "win32" else ""
    (native / "binaries").mkdir(exist_ok=True)
    shutil.copy2(output / "dist" / ("monkex-backend" + suffix),
                 native / "binaries" / ("monkex-backend-" + triple + suffix))
    resources = native / "release-web"
    for relative in WEB_FILES:
        destination = resources / relative
        destination.parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(ROOT / "shell" / relative, destination)
    expected = set(WEB_FILES)
    actual = {str(p.relative_to(resources)).replace("\\", "/") for p in resources.rglob("*") if p.is_file()}
    if actual != expected:
        raise SystemExit("Release web folder contains unexpected files; inspect before packaging")
    print(json.dumps({"platform": triple, "web_files": len(actual), "backend": "bundled"}))


if __name__ == "__main__":
    main()
