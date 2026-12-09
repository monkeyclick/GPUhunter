#!/usr/bin/env python3
"""Builds renderer/vendor/world.js from a Natural Earth admin-0 countries GeoJSON.

Usage: python3 scripts/build-world-map.py ne_50m_admin_0_countries.geojson renderer/vendor/world.js [decimals=2]

Keeps only polygon geometry plus the country name, and rounds coordinates to
shrink the file. Natural Earth data is public domain.
"""
import json, sys
src, dst = sys.argv[1], sys.argv[2]
nd = int(sys.argv[3]) if len(sys.argv) > 3 else 2
d = json.load(open(src))
def rnd(c):
    if isinstance(c[0], (int, float)):
        return [round(c[0], nd), round(c[1], nd)]
    out = [rnd(x) for x in c]
    # drop consecutive duplicate points created by rounding
    if out and isinstance(out[0][0], (int, float)):
        ded = [out[0]] + [p for i, p in enumerate(out[1:], 1) if p != out[i-1]]
        out = ded if len(ded) >= 4 else out
    return out
feats = []
for f in d["features"]:
    g = f.get("geometry")
    if not g or g["type"] not in ("Polygon", "MultiPolygon"):
        continue
    name = str(f["properties"].get("NAME") or "")[:60]
    feats.append({"type": "Feature", "properties": {"name": name},
                  "geometry": {"type": g["type"], "coordinates": rnd(g["coordinates"])}})
out = {"type": "FeatureCollection", "features": feats}
s = json.dumps(out, separators=(",", ":"), ensure_ascii=True)
open(dst, "w").write(
    "// World country outlines — Natural Earth (public domain), simplified.\n"
    "// Bundled so the map needs no tile server, API key, or network.\n"
    "// Regenerate: see README → Development.\n"
    "export default " + s + ";\n")
print(dst, len(feats), "features", len(s), "bytes")
