#!/usr/bin/env python3
"""Rewrite a `wrangler d1 export` dump so it imports into a fresh D1 database (RT-0367 E2, docs/RECOVERY.md).

`wrangler d1 execute --file` splits a large file into batches, so `PRAGMA defer_foreign_keys` does not cover the whole
import and the raw export fails with FOREIGN KEY constraint errors. This writes tables parents-first, inserts
self-references (requests.waiting_blocked_by, merged_into, ...) as NULL and sets them with UPDATEs at the end, then
recreates indexes and triggers. Usage: python3 -I scripts/d1-dump-ordered.py export.sql ordered.sql
"""
import sqlite3,sys
from pathlib import Path
src,dst=sys.argv[1],sys.argv[2]
BIG=80000  # D1 refuses a statement over 100 KB (SQLITE_TOOBIG); longer text values are inserted empty and appended in chunks
CHUNK=20000
chunked=[]
db=sqlite3.connect(':memory:'); db.executescript(Path(src).read_text(encoding='utf-8'))
tables=[r[0] for r in db.execute(r"SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite\_%' ESCAPE '\' AND name NOT LIKE '\_cf\_%' ESCAPE '\'")]
deps={t:{r[2] for r in db.execute(f'PRAGMA foreign_key_list("{t}")') if r[2]!=t} for t in tables}
order=[];seen=set()
def visit(t,stack=()):
  if t in seen: return
  if t in stack: raise SystemExit('cycle '+t)
  for p in deps[t]:
    if p in deps: visit(p,stack+(t,))
  seen.add(t);order.append(t)
for t in tables: visit(t)
def lit(v):
  if v is None or (isinstance(v,float) and v!=v): return 'NULL'
  if isinstance(v,float) and v in (float('inf'),float('-inf')): return '9e999' if v>0 else '-9e999'
  if isinstance(v,(int,float)): return repr(v)
  if isinstance(v,bytes): return "X'"+v.hex()+"'"
  return "'"+str(v).replace("'","''")+"'"
out=open(dst,'w'); out.write('PRAGMA defer_foreign_keys=TRUE;\n')
for t in order: out.write(db.execute("SELECT sql FROM sqlite_master WHERE name=?",(t,)).fetchone()[0]+';\n')
n=0
later=[]
for t in order:
  cols=[r[1] for r in db.execute(f'PRAGMA table_info("{t}")')]
  selfcols={r[3] for r in db.execute(f'PRAGMA foreign_key_list("{t}")') if r[2]==t}
  pk=[r[1] for r in db.execute(f'PRAGMA table_info("{t}")') if r[5]]
  rowid=not pk
  if rowid: pk=['rowid']
  for row in db.execute(f'SELECT {"rowid, " if rowid else ""}* FROM "{t}"'):
    if rowid: rid,row=row[0],row[1:]
    vals=[]
    big=[]
    for c,v in zip(cols,row):
      if c in selfcols and v is not None:
        later.append((t,c,v,pk,[rid] if rowid else [row[cols.index(k)] for k in pk])); v=None
      vals.append(lit(v))
    # D1 refuses a statement over 100 KB: move the largest non-key text/blob values out until it fits (fail loud otherwise)
    def size(): return sum(len(x.encode('utf-8')) for x in vals)  # bytes: D1 limits bytes, Vietnamese text is multi-byte
    keyvals=[rid] if rowid else [row[cols.index(k)] for k in pk]
    while size()>BIG:
      cand=[(len(vals[i].encode('utf-8')),i) for i,c in enumerate(cols) if c not in pk and isinstance(row[i],(str,bytes)) and len(vals[i])>1000 and vals[i] not in ("''","X''")]
      if not cand: print('WARNING: statement for',t,'is',size(),'bytes and cannot be split; D1 will refuse it',file=sys.stderr); break
      _,i=max(cand); big.append((cols[i],row[i])); vals[i]="X''" if isinstance(row[i],bytes) else "''"
    out.write(f'INSERT INTO "{t}" ({"rowid," if rowid else ""}{",".join(chr(34)+c+chr(34) for c in cols)}) VALUES({lit(rid)+"," if rowid else ""}{",".join(vals)});\n'); n+=1
    for c,v in big:
      where=' AND '.join(f'"{k}"={lit(x)}' for k,x in zip(pk,keyvals))
      for i in range(0,len(v),CHUNK):
        part=f'"{c}"||{lit(v[i:i+CHUNK])}'
        out.write(f'UPDATE "{t}" SET "{c}"={"CAST("+part+" AS BLOB)" if isinstance(v,bytes) else part} WHERE {where};\n')
      chunked.append((t,c))
for t,c,v,pk,kv in later: out.write(f'UPDATE "{t}" SET "{c}"={lit(v)} WHERE '+' AND '.join(f'"{k}"={lit(x)}' for k,x in zip(pk,kv))+';\n')
print('deferred self refs',len(later),'chunked values',len(chunked))
for (s,) in db.execute("SELECT sql FROM sqlite_master WHERE type IN ('index','trigger','view') AND sql IS NOT NULL"): out.write(s+';\n')
out.close()
print('tables',len(order),'rows',n)
