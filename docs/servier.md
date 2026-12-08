# Servier Medical Art for Dan

Dan can find Servier's free medical and biology drawings and show them in his
artifact panel, each with the credit line their licence asks for.

## Why Wikimedia Commons and not smart.servier.com

Servier licenses the drawings under Creative Commons (CC BY 4.0 on their site),
so they may be reused, even commercially, with credit. But the
[terms of use](https://smart.servier.com/terms-of-use) of smart.servier.com forbid
"automated methods (bots, scrapers, etc.)" on the site and its database. So Dan
never touches that site. The same drawings are on Wikimedia Commons, whose public
API is open to tools that send an honest User-Agent. Each file's licence and author
are read from Commons' own metadata, and a file is shown only when its licence allows
reuse with credit (CC BY, CC BY-SA, CC0, public domain; never NC or ND). Older uploads
may carry CC BY 3.0 rather than 4.0: the credit line always names the file's own licence.

## Tools (server/relay/src/servier.ts)

- `servier_search(query, count?, previews?)`: searches Commons for files with
  "Servier" in their name plus the user's words, keeps only Servier's reusable
  pictures, and lets Dan see small previews (250 px) of the first eight.
  Results are cached for six hours.
- `servier_show(ids, title, artifactId?)`: fetches up to six chosen drawings,
  resized by Commons (960, 500 or 330 px wide, Commons' standard sizes, smaller again if the page would
  be too big for the panel), and shows one page in the artifact panel with the
  pictures embedded (the panel's frame has no network) and this under each:

  > Image provided by Servier Medical Art (https://smart.servier.com/), licensed
  > under CC BY 4.0. Via Wikimedia Commons.

  With `artifactId` the page becomes the next version of an earlier one.

Pictures come only from `upload.wikimedia.org`, through Lookout's guarded HTTP
client. File descriptions are passed through Lookout's prompt-injection guard.
No key and no new service. Turn the tools off with `JARVIS_SERVIER=0`.

## Tests

- `server/relay/test/servier.test.mjs`: unit tests with a fake network.
- `server/test/servier-live.mjs`: against the real Commons, in the CI job
  `lookout-live` (reports without blocking the image).
