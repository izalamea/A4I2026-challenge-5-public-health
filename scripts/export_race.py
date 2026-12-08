"""Write frontend/counties/<fips>.race.json: ACS 2016-2020 race and ethnicity counts per census tract.

The dashboard compares the neighborhoods the van visited with the county. Race is used only to report
that outcome, never to choose where to go (the planner never sees it). These are public Census figures
and do not change, so run once:

    python3 scripts/export_race.py
"""
import json, os, pathlib, runpy, subprocess

ROOT = pathlib.Path(__file__).resolve().parent.parent
PROJECT = os.environ.get("PROJECT", "qwiklabs-gcp-00-bc77d9885078")
COUNTIES = runpy.run_path(str(ROOT / "agent/clinic_planner/counties.py"))["COUNTIES"]
for fips in COUNTIES:
    sql = f"""SELECT LPAD(geo_id, 11, '0') g, total_pop t, white_pop w, black_pop b, hispanic_pop h, asian_pop a
              FROM `bigquery-public-data.census_bureau_acs.censustract_2020_5yr`
              WHERE STARTS_WITH(LPAD(geo_id, 11, '0'), '{fips}') AND total_pop > 0"""
    out = subprocess.run(["bq", f"--project_id={PROJECT}", "query", "--use_legacy_sql=false", "--format=json",
                          "--max_rows=20000", sql], check=True, capture_output=True, text=True).stdout
    rows = json.loads(out[out.index("["):])
    doc = {r["g"]: [round(float(r[k])) for k in "twbha"] for r in rows}  # total, white, black, hispanic, asian
    (ROOT / "frontend/counties" / f"{fips}.race.json").write_text(json.dumps(doc, separators=(",", ":")) + "\n")
    print(fips, len(doc), "tracts")
