# Usage: python mbox-to-eml.py archive.mbox Messages
import mailbox
import sys
from pathlib import Path

if len(sys.argv) != 3:
    raise SystemExit('Usage: mbox-to-eml.py INPUT.mbox NEW_OUTPUT_FOLDER')
source, output = map(Path, sys.argv[1:])
# Open the source only for reading. No mailbox maintenance or rewrites.
box = mailbox.mbox(source, create=False)
try:
    if not len(box):
        raise SystemExit('No messages found in this MBOX')
    output.mkdir()
    for index, key in enumerate(box.iterkeys(), 1):
        raw = box.get_bytes(key, from_=False)
        # Write conventional CRLF mail line endings, including for Gmail's LF archive.
        raw = raw.replace(b'\r\n', b'\n').replace(b'\n', b'\r\n')
        with (output / f'{index:06}.eml').open('xb') as eml:
            eml.write(raw)
finally:
    box.close()
print(f'{index} messages -> {output}')