# Usage: python vcf-to-csv.py contacts.vcf contacts.csv
import csv
import sys
from pathlib import Path
import vobject

if len(sys.argv) != 3:
    raise SystemExit('Usage: vcf-to-csv.py INPUT.vcf OUTPUT.csv')
source, output = map(Path, sys.argv[1:])

def values(card, key):
    return ' | '.join(str(line.value).removeprefix('tel:') if key == 'tel' else str(line.value)
                      for line in card.contents.get(key, []))

def safe(value):
    # Formula-like text stays text when a spreadsheet opens this CSV.
    # A normal international number (+ followed by digits/phone punctuation) is left intact.
    clean = value.lstrip()
    phone = clean.startswith('+') and all(c in '+0123456789- .()|xX' for c in clean)
    return "'" + value if clean.startswith(('=', '+', '-', '@')) and not phone else value

with source.open(encoding='utf-8-sig') as file:
    rows = []
    for card in vobject.readComponents(file):
        if card.name != 'VCARD':
            continue
        name = values(card, 'fn')
        if not name and card.contents.get('n'):
            n = card.n.value
            name = ' '.join(str(part) for part in (n.prefix, n.given, n.additional, n.family, n.suffix) if part)
        org = ' | '.join(' / '.join(line.value) if isinstance(line.value, list) else str(line.value)
                         for line in card.contents.get('org', []))
        rows.append([safe(field) for field in (name, values(card, 'email'), values(card, 'tel'), org)])
if not rows:
    raise SystemExit('No vCards found')
with output.open('x', encoding='utf-8-sig', newline='') as dest:
    writer = csv.writer(dest)
    writer.writerow(['Name', 'Email', 'Phone', 'Organization'])
    writer.writerows(rows)
print(f'{len(rows)} contacts -> {output}')