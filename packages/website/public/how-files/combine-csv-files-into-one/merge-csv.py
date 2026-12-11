# Usage: python merge-csv.py combined.csv january.csv february.csv
import csv
import sys
from pathlib import Path

if len(sys.argv) < 4:
    raise SystemExit('Usage: merge-csv.py OUTPUT.csv INPUT1.csv INPUT2.csv [...]')
output, *inputs = map(Path, sys.argv[1:])
created = False
count = 0
header = None
try:
    with output.open('x', encoding='utf-8-sig', newline='') as dest:
        created = True
        writer = csv.writer(dest)
        for source in inputs:
            with source.open(encoding='utf-8-sig', newline='') as original:
                rows = csv.reader(original, strict=True)
                fields = next(rows, [])
                if not fields or not all(fields) or len(fields) != len(set(fields)):
                    raise ValueError(f'{source}: expected unique, nonempty column names')
                if header is None:
                    header = fields
                    writer.writerow(header)
                if set(fields) != set(header):
                    raise ValueError(f'{source}: column names do not match {inputs[0]}')
                order = [fields.index(name) for name in header]
                for row in rows:
                    if not row:
                        continue
                    if len(row) != len(fields):
                        raise ValueError(f'{source} near line {rows.line_num}: wrong number of fields')
                    writer.writerow([row[i] for i in order])
                    count += 1
except (OSError, UnicodeError, csv.Error, ValueError) as err:
    if created:
        output.unlink()
    raise SystemExit(str(err))
print(f'{count} data rows from {len(inputs)} files -> {output}')