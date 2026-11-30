#!/usr/bin/env python3
"""Put back the descriptions, agent contacts, photo lists and addresses that
the 22 Nov 2026 link-out backfill and refreshes cleared, from the 21 Nov
backup (owner decision 27 Nov 2026, #503).

Per row (matched by id), only while the row has not been re-scraped with full
content since (translation_model <> 'full-v1'):
  description_full, description_full_es, description_full_en,
  agent_name, agent_phone, agent_email, agent_whatsapp,
  street_address, postal_code, latitude, longitude  <- backup, where the row's value is null
  image_urls                                         <- backup, when the row now holds <= 1 photo
  translation_model                                  <- backup (so run.py does not treat it as a link-out row)
Template summaries (description_short*) and every fact stay as they are.

Dry run by default (counts only). --apply writes through the Supabase
management API in batches. Needs SUPABASE_ACCESS_TOKEN in the environment.

  python3 scraper/maintenance/restore_full_content.py BACKUP.json.gz [--apply]
"""
import argparse
import gzip
import json
import os
import sys
import urllib.request

PROJECT = "iazujqtkfaqbupcdbrjp"
TEXT_COLS = ["description_full", "description_full_es", "description_full_en", "agent_name", "agent_phone",
             "agent_email", "agent_whatsapp", "street_address", "postal_code"]
NUM_COLS = ["latitude", "longitude"]


def q(sql):
    req = urllib.request.Request(
        f"https://api.supabase.com/v1/projects/{PROJECT}/database/query",
        data=json.dumps({"query": sql}).encode(), method="POST",
        headers={"Authorization": f"Bearer {os.environ['SUPABASE_ACCESS_TOKEN']}",
                 "Content-Type": "application/json", "User-Agent": "property-restore/1.0"})
    with urllib.request.urlopen(req, timeout=300) as r:
        return json.loads(r.read() or b"[]")


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("backup")
    ap.add_argument("--apply", action="store_true")
    ap.add_argument("--batch", type=int, default=400)
    a = ap.parse_args()
    rows = json.load(gzip.open(a.backup))
    recs = []
    for r in rows:
        rec = {"id": r["id"], "translation_model": r.get("translation_model")}
        for c in TEXT_COLS + NUM_COLS:
            rec[c] = r.get(c)
        imgs = r.get("image_urls") or []
        rec["image_urls"] = imgs if len(imgs) > 1 else None
        if any(rec[c] for c in TEXT_COLS) or rec["image_urls"]:
            recs.append(rec)
    print(f"backup rows {len(rows)}, with something to restore {len(recs)}")

    sets = ",\n  ".join(f"{c} = coalesce(l.{c}, b.{c})" for c in TEXT_COLS + NUM_COLS)
    cols = ", ".join(f"{c} text" for c in TEXT_COLS) + ", " + ", ".join(f"{c} double precision" for c in NUM_COLS)
    done = 0
    for i in range(0, len(recs), a.batch):
        chunk = json.dumps(recs[i:i + a.batch], ensure_ascii=False)
        assert "$RESTORE$" not in chunk
        where = "l.id = b.id and l.translation_model is distinct from 'full-v1'"
        if not a.apply:
            sql = (f"select count(*) as n from listings l join jsonb_to_recordset($RESTORE${chunk}$RESTORE$::jsonb) "
                   f"as b(id uuid) on {where}")
        else:
            sql = (f"with b as (select * from jsonb_to_recordset($RESTORE${chunk}$RESTORE$::jsonb) as "
                   f"x(id uuid, translation_model text, image_urls jsonb, {cols}))\n"
                   f"update listings l set\n  {sets},\n"
                   f"  image_urls = case when b.image_urls is not null and coalesce(jsonb_array_length(l.image_urls), 0) <= 1 "
                   f"then b.image_urls else l.image_urls end,\n"
                   f"  translation_model = b.translation_model\n"
                   f"from b where {where} returning 1")
        res = q(sql)
        n = res[0]["n"] if not a.apply else len(res)
        done += n
        print(f"batch {i // a.batch + 1}: {n} rows {'updated' if a.apply else 'would update'} (total {done})", flush=True)
    print(f"{'updated' if a.apply else 'would update'} {done} rows")


if __name__ == "__main__":
    sys.exit(main())
