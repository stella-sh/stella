# PDFs

PDF work runs on Darkline, a command line tool that `scripts/pdf.mjs` beside this file downloads the first time (about 25 MB, 60 MB on Windows) and then runs from Stella's cache. It needs no PDF app, and files stay on the computer. Below, `pdf` stands for the script by its full path:

```bash
node ~/.stella/skills/stella-office/scripts/pdf.mjs <command>
```

`pdf --help` lists every command and `pdf <command> --help` its options; ask it rather than guess. Pass `--json` when you act on the result.

## Rules

- Write a new file with `-o`, and keep the original. `--in-place` only when the user asked for the file itself to change.
- Boxes you pass (`--box`, `--area`, `--region`) are `x,y,w,h` in points from the page's top left; boxes you read (`rect`, `bbox`) are `x1,y1,x2,y2`. Find a spot from `forms --json`, `words` or a rendered page: pixels ÷ dpi × 72.
- Passwords go in a private file (`--password-file`) or stdin, never on the command line. In Windows PowerShell write that file, and any JSON, without a byte-order mark: `[IO.File]::WriteAllText("$PWD\pw", $text)`, with a full path.
- Look at the result before you hand it over: `pdf render out.pdf -p 1 --dpi 110 -o page.png`, then open the image. Several pages need `{page}` in the name: `-o 'page-{page}.png'`.
- Edits invalidate a certificate signature that's already there, so sign last.

## Read

`info` (pages, form, security; a page with images and next to no characters is a scan), `text` (`--layout` keeps columns), `search`, and `export --to md|docx|xlsx|txt` for a whole document; `xlsx` takes its tables.

A scan has no text until it's recognised: `ocr`, or `text --ocr auto`. Linux downloads its models the first time (31 MB). Recognition takes a second or two a page on a computer, about 15 with over 1 GB of memory in Stella's cloud. It misreads characters and can leave out a whole line without a warning. Pass either one `--dpi` at the scan's own resolution (`images --json` shows it; the default 300 on a 150 dpi scan lost a line on a Mac), and compare the result with the rendered page, names, numbers and amounts above all. For a page or two, just render it and read it yourself.

## Fill a form

1. `forms file.pdf --json` gives each field's name, type, options and place. Names are often meaningless (`f1_07[0]`): match each `rect` to the labels on the rendered page.
2. `form fill file.pdf --json-values values.json -o filled.pdf`, with `{"field name": "text", "checkbox name": true}`.
3. Check with `forms filled.pdf --filled` and a picture. **Render a flattened copy** (`form flatten filled.pdf -o check.pdf`): the renderer can draw unticked boxes of an unflattened form as ticked, though the file is right.

No fields (`forms` lists none): write on the page with `add-text --at x,y --size 10`. Flatten the file you hand over only when the values shouldn't be editable any more.

## Sign

Only sign as someone when the user asked for that signature on that document. Leave the date and any statement they haven't confirmed for them.

- **A signature on the page**, what most people mean: `annotate sign file.pdf --page 1 --box x,y,w,h --typed "Full Name" -o signed.pdf`, or `--image signature.png` for their own; the paper behind it is taken out.
- **A digital signature** that shows who signed and whether the file changed: `sign file.pdf --p12 cert.p12 --password-file pw -o signed.pdf`, or `--system` for the Mac or Windows certificate store; `--page`, `--box` and `--typed` or `--image` make it visible. It needs the user's own certificate. `certs create --name "Full Name" -o cert.pem` makes a test one, used with `--pem cert.pem` and no password, that readers show as untrusted: say so if you use it. Check with `signatures signed.pdf` (`verify` also fails a sound file whose signer isn't trusted).
- "signing an XFA form is unsupported" (IRS forms, for one): fill it, run `form strip-scripts filled.pdf -o plain.pdf`, which drops the XFA copy and the form's scripts and keeps the fields and values, then sign that.

## Change text

`runs file.pdf -p 1` lists a page's pieces of text. `edit-text file.pdf --page 1 --match "exact piece" --text "new" -o out.pdf` changes one line in its own font, from the same left edge (a centred line of another length needs its place checked); `--block N` (from `blocks`) resets a whole paragraph and its line breaks. A warning names any letters it had to set in another font; if none has them, pass `--font-file`. For a rewrite rather than a correction, `export --to docx`, edit that, and say the layout will differ; equations don't survive it.

## Redact

Redaction removes the text and pixels under the box. A black shape drawn on the page doesn't, so never use one.

1. `search` (or `find --pattern email|phone|iban|card|date --detail text`) for each thing first. **`redact` succeeds and writes a file even when nothing matched**, and it can't find text in a scan.
2. `redact file.pdf --text "Jane Doe" --pattern email --remove-hidden -o redacted.pdf --json`, and check `details.matches` is the number you expect. `--remove-hidden` also clears the title, bookmarks and metadata.
3. On scans and pictures, take each `bbox` from `ocr --json`, widen it by a few points, and pass `--area PAGE:x,y,w,h`.
4. Then prove it: `search` the result for each item (it says "no matches"; the exit code is 0 either way), and look at every page you redacted for slivers of letters at a box's edge. Names also hide in other spellings, initials, headers and signatures, so read the pages. Tell the user it was done by a tool and is worth a look before it goes out.

## Protect and arrange

- `encrypt file.pdf --user-password-file pw -o locked.pdf` (AES-256); `decrypt locked.pdf --password-file pw -o open.pdf`. Permissions (`--allow`) are only a request to the reader's app; the password is the protection.
- `merge`, `split`, `pages` (select, reorder, delete), `rotate`, `crop`, `number`, `stamp`, `compress`, `images-to-pdf` (with `--dpi`, or a scan's pages come out oversized), `diff`, `attachments`.
