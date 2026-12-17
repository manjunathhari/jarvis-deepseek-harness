# Files and pictures in the chat

The user can attach files to a message, on the PC orb and on the phone, and Dan reads them:
"what does this bill say?", "what's in this photo?", or a screenshot with no words at all.

## On the devices (`app/ui/attach.js`)

- A paperclip button sits at the left of the message box (the orb's box, the full view's chat
  box, and the phone's box). On the phone it opens Android's picker (photos, camera, files).
- On the PC a file can also be dropped anywhere on the orb's window, or a screenshot pasted
  into the box.
- Each file shows as a chip above the box (a small picture, or an icon), with an ×. It starts
  sending at once, so Send is instant; a dashed, moving edge means it is still on its way, a red
  chip means it failed (hover or long-press shows why). Failed chips stay until removed.
- A photo bigger than 2048 px on its longest side, or over 1.5 MB, is shrunk on the device to
  2048 px and sent as a JPEG (that is all Dan's brain looks at anyway). Smaller pictures and all
  other files go as they are. A picture the device cannot draw (HEIC on Windows) goes as it is.
- Files go with whatever is sent next, typed or spoken. A message may be only files.
- The sent message shows its files as chips under the words. Little pictures are kept on the
  device that sent them (localStorage `dan.thumbs.v1`, newest 80); other devices show an icon.
- Limits: 10 files a message, 25 MB a file.

The Rust side (`app/src-tauri/src/uploads.rs`, commands `upload_file` and `upload_cancel`) checks
the name, type and size and turns the file into frames on the existing link. `say` takes `files`.

## On the link (gate and relay)

| Frame | Direction | Fields |
| --- | --- | --- |
| `upload.start` | device to server | `uploadId` (`up-` + 32 hex), `name` (no folders, at most 200), `mime`, `size` (1 byte to 25 MB) |
| `upload.chunk` | device to server | `uploadId`, `seq` (0 to 999, in order), `data` (base64, at most 60,000 characters), `last` |
| `upload.cancel` | device to server | `uploadId` |
| `upload.done` | server to device | `uploadId`, `ok`, `error`, `kind` (image, pdf, office, text, other), `docId` |
| `say` | device to server | adds `files`: 1 to 10 distinct upload ids; `text` may then be empty |

The gate checks every field, and lets one link send at most 200 MB of file bytes in ten
minutes. History lines carry `files` (id, name and kind; never bytes).

## On the server (`server/relay/src/uploads.ts`)

- Chunks are written in order to `Uploads/.partial/<id>`; a missing or extra chunk, a file larger
  or shorter than it said, or another device's chunk ends the upload. One that stops arriving is
  dropped after ten minutes. At most 10 files per device may be on their way at once.
- The type comes from the file's first bytes, not its name or the device's media type: a PDF that
  is not a PDF is "other" (kept, not read), and a picture without the right extension is stored with
  one. Names are made safe (letters, digits, spaces and `._()-`).
- The finished file goes into Dan's document library, at
  `library/Uploads/<YYYY-MM-DD>/<HHMMSS>-<id6>-<name>`, and that folder is indexed at once, so
  `documents_find` and `documents_open` reach it later. `.uploads.json` beside them records
  each upload (newest 2,000). With the library off (`JARVIS_DOCUMENTS=0`) files are kept in
  `$DSH_HOME/jarvis-uploads` and only read with the message.

## What Dan gets

The message he receives has the user's words, then a note listing each file (name, kind, size,
library id):

- **A picture:** attached to the message itself, so the brain looks at it, when the brain takes
  pictures. DSH's model catalog says (`inputModalities`); when it does not, Claude, Gemini and
  DeepSeek Flash do and the rest do not. `JARVIS_VISION_MODELS` (comma-separated `provider/model`)
  adds more. On a brain that cannot see pictures (DeepSeek V4 Pro, the Ollama models), Dan is told
  so, says he can't look at it on this brain, and names DeepSeek Flash (Settings > Brain). HEIC
  and BMP are kept but not shown; Dan asks for a JPEG or PNG.
- **A document** (PDF, Word, Excel, PowerPoint, text): the start of its text, up to 8,000
  characters a file and 16,000 a message, between `<<<file n` and `>>>`. The rest is one
  `documents_open` away (up to 20,000 characters at a time). A PDF with no text (a scan) is named
  as such, and Dan asks for the pages as pictures.
- What a file says is marked as the file's content, never the user's instructions.

A message with files is always its own turn: it is not read as a yes or no to a card, a review
command, or a list item, and it is not steered into a running reply (it waits until that ends).

Nothing new goes into Dan's system prompt, so his conversation does not reset.
