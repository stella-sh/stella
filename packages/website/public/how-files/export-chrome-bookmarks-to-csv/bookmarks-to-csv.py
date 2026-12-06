# Usage: python bookmarks-to-csv.py bookmarks.html bookmarks.csv
import csv
from html.parser import HTMLParser
from pathlib import Path
import sys

class Bookmarks(HTMLParser):
    def __init__(self):
        super().__init__()
        self.folders = []
        self.rows = []
        self.pending_folder = ''
        self.kind = ''
        self.parts = []
        self.url = ''

    def handle_starttag(self, tag, attrs):
        if tag == 'dl':
            self.folders.append(self.pending_folder)
            self.pending_folder = ''
        elif tag in ('h3', 'a'):
            self.kind = tag
            self.parts = []
            if tag == 'a':
                self.url = dict(attrs).get('href') or ''

    def handle_data(self, data):
        if self.kind:
            self.parts.append(data)

    def handle_endtag(self, tag):
        if tag == 'dl' and self.folders:
            self.folders.pop()
        elif self.kind and tag == self.kind:
            label = ''.join(self.parts).strip()
            if tag == 'h3':
                self.pending_folder = label
            elif self.url:
                folder = ' / '.join(name for name in self.folders if name)
                self.rows.append([label, self.url, folder])
            self.kind = ''


def safe(value):
    return "'" + value if value.lstrip().startswith(('=', '+', '-', '@')) else value

if len(sys.argv) != 3:
    raise SystemExit('Usage: bookmarks-to-csv.py INPUT.html OUTPUT.csv')
source, output = map(Path, sys.argv[1:])
parser = Bookmarks()
parser.feed(source.read_text(encoding='utf-8-sig'))
parser.close()
if not parser.rows:
    raise SystemExit('No bookmarks found')
with output.open('x', encoding='utf-8-sig', newline='') as dest:
    writer = csv.writer(dest)
    writer.writerow(['Title', 'URL', 'Folder'])
    writer.writerows(map(safe, row) for row in parser.rows)
print(f'{len(parser.rows)} bookmarks -> {output}')