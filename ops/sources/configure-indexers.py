#!/usr/bin/env python3
"""Configure reviewed public definitions and perform bounded, read-only searches.

This does not configure a download client, enqueue media, or run an AI turn.
"""
import argparse
import concurrent.futures
import copy
import json
from pathlib import Path
import urllib.error
import urllib.parse
import urllib.request

NAMES = ["1337x", "Torrent Downloads", "EZTV", "LimeTorrents", "The Pirate Bay", "TorrentProject2", "TorrentsCSV"]


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--query", default="Halloween Baking Championship")
    parser.add_argument("--report", default="/var/lib/torplex/operations/prowlarr-source-health.json")
    args = parser.parse_args()
    key = Path("/var/lib/torplex-source-secrets/prowlarr.env").read_text().strip().split("=", 1)[1]

    def api(path, payload=None, method=None, timeout=35):
        request = urllib.request.Request("http://127.0.0.1:9696/api/v1/" + path,
            data=json.dumps(payload).encode() if payload is not None else None,
            headers={"X-Api-Key": key, "Content-Type": "application/json"}, method=method)
        try:
            with urllib.request.urlopen(request, timeout=timeout) as response:
                raw = response.read()
                return json.loads(raw) if raw else None
        except urllib.error.HTTPError as error:
            raw = error.read().decode()[:2000].replace(key, "[redacted]")
            raise RuntimeError(f"HTTP {error.code}: {raw}") from None

    schema = api("indexer/schema", timeout=60)
    existing = {row["name"]: row for row in api("indexer")}
    profiles = api("appprofile")
    profile = next((row for row in profiles if row["name"] == "Torplex manual searches"), None)
    if not profile:
        profile = api("appprofile", {"name": "Torplex manual searches", "enableRss": False,
            "enableAutomaticSearch": False, "enableInteractiveSearch": True, "minimumSeeders": 1})

    def configure(name):
        row = existing.get(name)
        if not row:
            row = copy.deepcopy(next(x for x in schema if x["name"] == name))
            row.update(enable=True, appProfileId=profile["id"])
            for field in row["fields"]:
                if field["name"] == "baseUrl":
                    field["value"] = row["indexerUrls"][0]
            try:
                row = api("indexer?forceSave=true", row)
            except Exception as error:
                reason = str(error).replace(key, "[redacted]")
                row["enable"] = False
                try:
                    row = api("indexer?forceSave=true", row)
                    result = {"name": name, "configured": True, "enabled": False, "id": row["id"], "error": reason}
                except Exception as save_error:
                    result = {"name": name, "configured": False, "error": reason,
                        "saveError": str(save_error).replace(key, "[redacted]")}
                print(json.dumps(result), flush=True)
                return result
        result = {"name": name, "id": row["id"], "configured": True, "enabled": row["enable"]}
        if not row["enable"]:
            result["note"] = "Saved disabled; inspect the recorded failure and retest explicitly before enabling."
            print(json.dumps(result), flush=True)
            return result
        try:
            query = urllib.parse.urlencode({"query": args.query, "indexerIds": row["id"], "type": "search", "limit": 100})
            releases = api("search?" + query, timeout=40)
            result.update(query=args.query, resultCount=len(releases), titles=[x.get("title") for x in releases[:3]])
        except Exception as error:
            result["error"] = str(error).replace(key, "[redacted]")
        print(json.dumps(result), flush=True)
        return result

    with concurrent.futures.ThreadPoolExecutor(max_workers=2) as pool:
        results = list(pool.map(configure, NAMES))
    report = {"sources": results, "health": api("health"), "indexerStatus": api("indexerstatus")}
    failed_ids = {row["indexerId"] for row in report["indexerStatus"] if row.get("mostRecentFailure")}
    for result in results:
        if result.get("enabled") and result.get("resultCount") == 0 and result.get("id") in failed_ids:
            row = api("indexer/" + str(result["id"]))
            row["enable"] = False
            api("indexer/" + str(row["id"]) + "?forceSave=true", row, method="PUT")
            result.update(enabled=False, error="Provider search failed and entered cooldown; retain Nova fallback when available.")
    Path(args.report).write_text(json.dumps(report, indent=2))
    Path(args.report).chmod(0o600)
    print(json.dumps({"report": args.report, "configured": sum(bool(r.get("configured")) for r in results)}))


if __name__ == "__main__":
    main()
