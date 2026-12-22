"""Real Chrome CDP evidence for the automatic photo-avatar pipeline.

Runs the actual v4 wizard against a running app with local MediaPipe models,
checks structured steps, saves to IndexedDB, reloads/restores, deletes, and
records a negative no-face input that must not be saveable. Writes JSON,
screenshots and the transparent output PNG into --output-dir.
"""
from __future__ import annotations

import argparse
import base64
import hashlib
import json
import sys
import time
import urllib.parse
from datetime import datetime, timezone
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from tools.verify_camera_chrome import Browser, close_scenery, wait_online
from tools.audit.identity import build_matches, local_identity
DEFAULT_PHOTO = ROOT / "assets" / "avatar" / "psyche-v1" / "references" / "neutral.png"
NEGATIVE_PHOTO = ROOT / "web" / "avatar-preview" / "photos" / "lake.jpg"

INDEX_JS = """(async () => {
  const req = indexedDB.open('psyche-avatars-v1', 1);
  const db = await new Promise((resolve) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => resolve(null);
  });
  if (!db) return { db: false, count: 0, rows: [] };
  const rows = await new Promise((resolve) => {
    const tx = db.transaction('avatars', 'readonly');
    const q = tx.objectStore('avatars').getAll();
    q.onsuccess = () => resolve(q.result || []);
    q.onerror = () => resolve([]);
  });
  db.close();
  return { db: true, count: rows.length, rows };
})()"""


def screenshot(browser: Browser, path: Path) -> None:
    result = browser.call("Page.captureScreenshot", {"format": "png"})
    path.write_bytes(base64.b64decode(result["data"]))


def upload_and_detect(browser: Browser, photo: Path) -> dict:
    browser.eval("window.__psycheOpenCustom?.(); document.querySelector('#choose-photo').click(); 1")
    # The wizard now consumes /ready (including SHA-256 model verification)
    # before showing, so wait for the asynchronously opened dialog.
    deadline = time.monotonic() + 10
    res = None
    while time.monotonic() < deadline:
        browser.pump(0.2)
        res = browser.call("Runtime.evaluate", {
            "expression": "document.querySelector('#photo-wizard [data-pw-input]')",
        })
        if (res.get("result") or {}).get("objectId"):
            break
    if not (res and (res.get("result") or {}).get("objectId")):
        raise RuntimeError("photo wizard did not open (readiness likely not ready)")
    browser.call("DOM.setFileInputFiles", {
        "files": [str(photo.resolve())],
        "objectId": res["result"]["objectId"],
    })
    browser.pump(0.8)
    browser.eval("""(() => {
      const c = document.querySelector('#photo-wizard [data-pw-consent]');
      c.checked = true; c.dispatchEvent(new Event('change', { bubbles: true }));
      return true;
    })()""")
    model_text = browser.eval("document.querySelector('#photo-wizard [data-pw-models]')?.textContent || ''")
    start_disabled = browser.eval("document.querySelector('#photo-wizard [data-pw-start]')?.disabled")
    browser.click("#photo-wizard [data-pw-start]")
    deadline = time.monotonic() + 60
    result_msg = ""
    while time.monotonic() < deadline:
        browser.pump(0.5)
        result_msg = browser.eval("document.querySelector('#photo-wizard [data-pw-result-msg]')?.textContent || ''")
        if result_msg:
            break
    return {
        "file": photo.name,
        "file_sha256": hashlib.sha256(photo.read_bytes()).hexdigest(),
        "model_status": model_text,
        "start_disabled_after_consent": browser.eval("document.querySelector('#photo-wizard [data-pw-start]')?.disabled"),
        "result_title": browser.eval("document.querySelector('#photo-wizard [data-pw-result-title]')?.textContent || ''"),
        "result_message": result_msg,
        "result_error": browser.eval("document.querySelector('#photo-wizard [data-pw-result-msg]')?.dataset.error || ''"),
        "quality": browser.eval("document.querySelector('#photo-wizard [data-pw-quality]')?.textContent || ''"),
        "steps": browser.eval("[...document.querySelectorAll('#photo-wizard [data-pw-result-steps] li')].map(li => li.textContent)"),
        "apply_hidden": browser.eval("document.querySelector('#photo-wizard [data-pw-apply]')?.hidden"),
        "calibrate_button_present": browser.eval("Boolean(document.querySelector('#photo-wizard [data-pw-calibrate]'))"),
        "manual_panel_visible": browser.eval("(() => { const p = document.querySelector('#photo-wizard [data-pw-panel=\\\"calibrate\\\"]'); return Boolean(p && !p.hidden); })()"),
    }


def inspect_record(browser: Browser, output_dir: Path | None = None) -> dict:
    data = browser.eval(INDEX_JS)
    rows = data.get("rows") or []
    out = {"db": data.get("db"), "count": len(rows)}
    if not rows:
        return out
    record = rows[0]
    asset = record.get("transparentAsset") or ""
    stats = browser.eval("""(async () => {
      const req = indexedDB.open('psyche-avatars-v1', 1);
      const db = await new Promise((resolve) => { req.onsuccess = () => resolve(req.result); req.onerror = () => resolve(null); });
      if (!db) return null;
      const rows = await new Promise((resolve) => { const tx = db.transaction('avatars', 'readonly'); const q = tx.objectStore('avatars').getAll(); q.onsuccess = () => resolve(q.result || []); q.onerror = () => resolve([]); });
      db.close();
      const r = rows[0] || {};
      const img = new Image(); img.src = r.transparentAsset || '';
      await img.decode().catch(() => {});
      const c = document.createElement('canvas'); c.width = img.naturalWidth || 1; c.height = img.naturalHeight || 1;
      const ctx = c.getContext('2d'); ctx.drawImage(img, 0, 0);
      const w = c.width, h = c.height;
      const corners = [[0, 0], [w - 1, 0], [0, h - 1], [w - 1, h - 1]].map(([x, y]) => ctx.getImageData(x, y, 1, 1).data[3]);
      const data = ctx.getImageData(0, 0, w, h).data;
      let visible = 0, borderOpaque = 0, borderTotal = 0;
      for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
        const a = data[(y * w + x) * 4 + 3];
        if (a > 128) visible++;
        if (x === 0 || y === 0 || x === w - 1 || y === h - 1) { borderTotal++; if (a > 128) borderOpaque++; }
      }
      return { width: w, height: h, cornersAlpha: corners, visibleRatio: visible / (w * h),
               borderOpaqueRatio: borderOpaque / Math.max(1, borderTotal) };
    })()""")
    out.update({
        "avatarId": record.get("avatarId"),
        "source": record.get("source"),
        "rigManifestType": (record.get("rigManifest") or {}).get("type"),
        "detection": record.get("detection"),
        "quality": record.get("quality"),
        "transparent_len": len(asset),
        "transparent_sha256": hashlib.sha256(asset.encode("utf-8")).hexdigest() if asset else None,
        "alpha_stats": stats,
        "current": browser.eval("localStorage.getItem('psyche.avatar.current.v1')"),
        "canvas_look": browser.eval("document.querySelector('#avatar')?.dataset.look || ''"),
        "role": browser.eval("window.__psycheRole?.() || ''"),
        "saved_cards": browser.eval("document.querySelectorAll('#saved-grid .saved-card').length"),
    })
    if output_dir is not None and asset.startswith("data:image/png;base64,"):
        raw = base64.b64decode(asset.split(",", 1)[1])
        (output_dir / "photo-transparent.png").write_bytes(raw)
        out["transparent_png"] = "photo-transparent.png"
        out["transparent_png_bytes"] = len(raw)
    return out


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--url", required=True)
    parser.add_argument("--output-dir", required=True)
    parser.add_argument("--photo", default=str(DEFAULT_PHOTO))
    parser.add_argument("--negative-photo", default=str(NEGATIVE_PHOTO))
    args = parser.parse_args()
    parsed = urllib.parse.urlsplit(args.url)
    if parsed.hostname not in {"127.0.0.1", "localhost", "::1"}:
        raise SystemExit("loopback URL required")
    photo = Path(args.photo)
    negative = Path(args.negative_photo)
    outdir = Path(args.output_dir)
    outdir.mkdir(parents=True, exist_ok=True)
    evidence = {
        "date": datetime.now(timezone.utc).isoformat(), "url": args.url,
        "scope": ("Real Chrome upload/detection/alpha gate/IndexedDB save/reload restore/delete "
                  "and no-face negative using repo fictional portrait asset."),
    }
    browser = Browser(fake_media=False)
    try:
        browser.call("DOM.enable")
        browser.navigate(args.url, wait=3.0)
        close_scenery(browser)
        wait_online(browser)
        # Start from a clean browser-local avatar store for this isolated profile.
        browser.eval("""(async () => {
          const req = indexedDB.open('psyche-avatars-v1', 1);
          const db = await new Promise((resolve) => {
            req.onsuccess = () => resolve(req.result); req.onerror = () => resolve(null);
          });
          if (db) {
            await new Promise((resolve) => {
              const tx = db.transaction('avatars', 'readwrite');
              const q = tx.objectStore('avatars').clear();
              q.onsuccess = () => resolve(); q.onerror = () => resolve();
            });
            db.close();
          }
          localStorage.removeItem('psyche.avatar.current.v1');
          return 1;
        })()""")
        evidence["server_build"] = browser.eval("window.__psycheBuild || null")
        evidence["identity"] = local_identity()
        identity_ok, identity_error = build_matches(evidence["identity"], evidence["server_build"])
        evidence["buildBinding"] = {"matched": identity_ok, "error": identity_error}
        evidence["readiness"] = browser.eval("window.__psycheReadiness ? {ready: window.__psycheReadiness.ready, status: window.__psycheReadiness.status, components: window.__psycheReadiness.components} : null")
        evidence["detect"] = upload_and_detect(browser, photo)
        evidence["detect_passed"] = (not evidence["detect"]["apply_hidden"]
                                     and evidence["detect"]["result_error"] == "false"
                                     and len(evidence["detect"]["steps"]) == 7)
        screenshot(browser, outdir / "photo-result.png")
        if evidence["detect_passed"]:
            browser.click("#photo-wizard [data-pw-apply]")
            browser.pump(2.0)
            evidence["saved"] = inspect_record(browser, outdir)
            evidence["saved_passed"] = (
                evidence["saved"].get("count") == 1
                and evidence["saved"].get("source") == "photo"
                and evidence["saved"].get("rigManifestType") == "pr65-webgl2"
                and (evidence["saved"].get("detection") or {}).get("manual") is False
                and ((evidence["saved"].get("detection") or {}).get("checks") or {}).get("matteEdge") is True
                and ((evidence["saved"].get("detection") or {}).get("checks") or {}).get("mouthRig") is True
                and all(a == 0 for a in (evidence["saved"].get("alpha_stats") or {}).get("cornersAlpha", [1]))
                and (evidence["saved"].get("alpha_stats") or {}).get("visibleRatio", 0) > 0.05
            )
            screenshot(browser, outdir / "photo-saved.png")
            browser.call("Page.reload")
            browser.pump(4.0)
            close_scenery(browser)
            wait_online(browser)
            deadline = time.monotonic() + 10
            while time.monotonic() < deadline:
                if browser.eval("document.querySelector('#avatar')?.dataset.look === 'photo'"):
                    break
                browser.pump(0.3)
            evidence["restored"] = inspect_record(browser)
            evidence["restore_passed"] = (
                evidence["restored"].get("count") == 1
                and evidence["restored"].get("canvas_look") == "photo"
                and evidence["restored"].get("role") == "custom"
                and len(evidence["restored"].get("alpha_stats", {}).get("cornersAlpha", [])) == 4
            )
            screenshot(browser, outdir / "photo-restored.png")
        else:
            screenshot(browser, outdir / "photo-result-failed.png")

        # Negative: a landscape / no-face photo must fail and expose no save or manual fallback.
        browser.navigate(args.url, wait=3.0)
        close_scenery(browser)
        wait_online(browser)
        evidence["negative"] = upload_and_detect(browser, negative)
        evidence["negative_passed"] = (
            evidence["negative"]["apply_hidden"] is True
            and evidence["negative"]["result_error"] == "true"
            and evidence["negative"]["calibrate_button_present"] is False
            and evidence["negative"]["manual_panel_visible"] is False
            and not (evidence["negative"]["result_message"] or "").strip() == ""
        )
        screenshot(browser, outdir / "photo-negative.png")

        # Delete the saved photo and verify reload does not resurrect it.
        if evidence.get("saved_passed"):
            browser.navigate(args.url, wait=3.0)
            close_scenery(browser)
            wait_online(browser)
            browser.eval("window.__psycheOpenCustom?.(); 1")
            browser.pump(0.8)
            evidence["delete_click"] = browser.eval("""(() => {
              const card = document.querySelector('#saved-grid .saved-card');
              if (!card) return 'no-card';
              const btn = [...card.querySelectorAll('button')].find((b) => b.textContent === '删除');
              if (!btn) return 'no-delete';
              btn.click(); return 'clicked';
            })()""")
            browser.pump(1.0)
            evidence["after_delete"] = inspect_record(browser)
            browser.call("Page.reload")
            browser.pump(3.0)
            close_scenery(browser)
            wait_online(browser)
            evidence["after_delete_reload"] = inspect_record(browser)
            evidence["delete_passed"] = (
                evidence["after_delete"].get("count") == 0
                and evidence["after_delete_reload"].get("count") == 0
                and evidence["after_delete_reload"].get("canvas_look") != "photo"
            )
        evidence["exceptions"] = list(browser.exceptions)[:20]
        raw_errors = [item for item in browser.console if item.get("type") == "error"]
        evidence["console_error_logs"] = raw_errors[:20]
        evidence["console_errors"] = [item for item in raw_errors
                                      if not str(item.get("text", "")).startswith("INFO:")][:20]
    except Exception as error:
        evidence["fatal_error"] = f"{type(error).__name__}: {error}"
    finally:
        browser.close()
    evidence["photo_readiness_ready"] = bool(
        ((evidence.get("readiness") or {}).get("components") or {})
        .get("photo_avatar", {}).get("ready") is True)
    evidence["passed"] = bool(
        (evidence.get("buildBinding") or {}).get("matched") is True
        and evidence.get("photo_readiness_ready")
        and evidence.get("detect_passed") and evidence.get("saved_passed")
        and evidence.get("restore_passed") and evidence.get("negative_passed")
        and evidence.get("delete_passed")
        and not evidence.get("fatal_error") and not evidence.get("exceptions")
        and not evidence.get("console_errors")
    )
    path = outdir / "photo-evidence.json"
    path.write_text(json.dumps(evidence, ensure_ascii=False, indent=2), encoding="utf-8")
    print(json.dumps({
        "passed": evidence["passed"],
        "detect": evidence.get("detect_passed"), "saved": evidence.get("saved_passed"),
        "restore": evidence.get("restore_passed"), "negative": evidence.get("negative_passed"),
        "delete": evidence.get("delete_passed"), "fatal_error": evidence.get("fatal_error"),
        "output": str(path),
    }, ensure_ascii=False))
    return 0 if evidence["passed"] else 1


if __name__ == "__main__":
    raise SystemExit(main())
