# opds-mcp

[![CI](https://github.com/kovalyoff232/opds-mcp/actions/workflows/ci.yml/badge.svg)](https://github.com/kovalyoff232/opds-mcp/actions/workflows/ci.yml)
[![Coverage](https://img.shields.io/endpoint?url=https://raw.githubusercontent.com/kovalyoff232/opds-mcp/main/.github/badges/coverage.json)](https://github.com/kovalyoff232/opds-mcp/actions/workflows/coverage-badge.yml)

An [MCP](https://modelcontextprotocol.io) server that lets an LLM browse, search and download
books from [OPDS](https://ru.wikipedia.org/wiki/OPDS) catalogs (Open Publication Distribution
System), the Atom/JSON-based feed format used by digital libraries such as Project Gutenberg,
Standard Ebooks, Feedbooks, and many self-hosted book servers.

This fork of [pastukhov/opds-mcp](https://github.com/pastukhov/opds-mcp) adds an opt-in, locked
Flibusta profile while preserving the original generic OPDS behavior.

## Profiles

| Profile | Select with | Exposed tools | Intended use |
| --- | --- | --- | --- |
| Generic OPDS | unset `OPDS_PROFILE` or set it to `generic` | `opds_browse`, `opds_search`, `opds_get_entry`, `opds_download` | Browse caller-selected OPDS 1.x/2.0 catalogs, including authenticated catalogs. |
| Locked Flibusta library | `OPDS_PROFILE=flibusta` | `flibusta_search`, `library_import`, `library_list`, `library_read`, `library_search` | Find books, import verified text into a persistent local library, read chapters and search citations without caller-selected URLs or paths. |

The generic profile is the default for upstream compatibility. The two tool surfaces are not
mixed: selecting the Flibusta profile exposes only its locked catalog and local-library tools.

## Locked Flibusta library tools

- **`flibusta_search`** searches by `title`, `author`, or both. It returns supported book formats
  and a short-lived opaque `candidateId`, not the raw acquisition URL. Optional `limit` and
  `maxPages` inputs are bounded.
- **`library_import`** accepts a `candidateId`, one advertised format and an optional safe
  `suggestedName`. It downloads, verifies, extracts and indexes the book. It accepts no URL,
  credentials, source path or output directory.
- **`library_list`** lists persistent local books with `bookId`, authors, format and chapter count.
- **`library_read`** returns a table of contents or up to 20,000 characters from one chapter,
  including `nextOffset` for continuation.
- **`library_search`** uses SQLite FTS5 across all local books or one `bookId`, returning snippets
  and a `bookId`/chapter/character-offset locator.

Supported formats are EPUB, zipped FB2 (`FB2.ZIP`), and PDF. A candidate is retained in memory
for 15 minutes. It is lost when the server restarts; search again if it expires.

### Candidate flow

1. Call `flibusta_search` with a title and/or author.
2. Choose one returned item and one of its advertised formats.
3. Call `library_import` with that item's `candidateId` and format.
4. Use `library_read` or `library_search` with the returned persistent `bookId`.

The SQLite database defaults to `<OPDS_DOWNLOAD_DIR>/.opds-mcp/library.sqlite`. Imported books
survive server restarts and identical content is deduplicated by SHA-256.

## Generic OPDS tools

The generic profile supports OPDS 1.x (Atom/XML), OPDS 2.0 (JSON), OpenSearch-based full-text
search, and acquisition downloads:

- **`opds_browse`** fetches a catalog/feed document and returns navigation links, entries,
  acquisition links, and cover images.
- **`opds_search`** discovers and uses the catalog's OpenSearch description, or accepts an
  OpenSearch description URL directly.
- **`opds_get_entry`** fetches a single entry/publication document for full details.
- **`opds_download`** downloads an acquisition URL to the configured local directory.

Generic tools accept optional `username`/`password` for HTTP Basic Auth. Their `url` argument is
optional when `OPDS_BASE_URL` is configured. This flexibility is intentionally unavailable in
the locked Flibusta profile.

## Requirements

- Node.js 20.18.1 or newer
- an MCP client that supports stdio servers

## Install

```bash
npm install
npm run build
```

## Configure in an MCP client

### Locked Flibusta profile via npx

The package is not published to the npm registry. `npx` can install and run the fork directly
from its GitHub branch:

```json
{
  "mcpServers": {
    "flibusta": {
      "command": "npx",
      "args": [
        "-y",
        "github:kovalyoff232/opds-mcp#feat/flibusta-safe-profile"
      ],
      "env": {
        "OPDS_PROFILE": "flibusta",
        "OPDS_DOWNLOAD_DIR": "/absolute/path/to/save/books",
        "OPDS_LIBRARY_DIR": "/absolute/path/to/library-state"
      }
    }
  }
}
```

Use an absolute, writable `OPDS_DOWNLOAD_DIR`. If it is omitted, downloads go to
`opds-mcp-downloads` under the operating system's temporary directory.

### Generic OPDS profile via npx

```json
{
  "mcpServers": {
    "opds": {
      "command": "npx",
      "args": [
        "-y",
        "github:kovalyoff232/opds-mcp#feat/flibusta-safe-profile"
      ],
      "env": {
        "OPDS_PROFILE": "generic",
        "OPDS_BASE_URL": "https://example.com/opds/root.xml",
        "OPDS_USERNAME": "optional-default-username",
        "OPDS_PASSWORD": "optional-default-password",
        "OPDS_DOWNLOAD_DIR": "/absolute/path/to/save/books"
      }
    }
  }
}
```

To pin another branch or commit, replace the suffix after `#` with its branch name or SHA.

### Via a local checkout

Example for Claude Desktop / Claude Code (`claude_desktop_config.json` or `.mcp.json`):

```json
{
  "mcpServers": {
    "opds": {
      "command": "npx",
      "args": ["-y", "/absolute/path/to/opds-mcp"],
      "env": {
        "OPDS_PROFILE": "generic",
        "OPDS_BASE_URL": "https://example.com/opds/root.xml",
        "OPDS_DOWNLOAD_DIR": "/absolute/path/to/save/books"
      }
    }
  }
}
```

`npx -y /absolute/path` installs dependencies and builds on first run. Alternatively, run
`npm install && npm run build` and configure the client to execute `node dist/index.js`.

### Environment variables

- **`OPDS_PROFILE`** selects `generic` (default) or `flibusta`.
- **`OPDS_DOWNLOAD_DIR`** is the server-controlled download root for either profile. It defaults
  to a directory under the OS temporary directory.
- **`OPDS_LIBRARY_DIR`** contains the locked profile's persistent SQLite index. It defaults to
  `.opds-mcp` under `OPDS_DOWNLOAD_DIR`.
- **`OPDS_BASE_URL`** is the generic profile's default catalog URL when a call omits `url`.
- **`OPDS_USERNAME` / `OPDS_PASSWORD`** are fallback Basic Auth credentials for generic tools.
  They are ignored by the locked Flibusta tool contract.

## Generic example flow

1. Call `opds_browse` with the catalog root URL.
2. Call `opds_search` with the root URL and a query.
3. Pick an `acquisitions[].href` from a result and pass it to `opds_download`, optionally after
   using `opds_get_entry` for more detail.

## Flibusta security limits

The locked profile reduces the model-controlled attack surface. It is not a guarantee that
catalog metadata or downloaded books are trustworthy.

- only HTTPS on port 443 is accepted;
- catalog requests are restricted to `ru.flibusta.is` and `flibusta.is` under `/opds/`;
- acquisition requests are restricted to the catalog hosts and `staticru.flibusta.is`, with an
  initial `/b/{numeric-book-id}/...` path;
- redirects are handled manually, limited to three, and every hop repeats URL, DNS, and public
  IP checks;
- feed bodies are capped at 2 MiB and book bodies at 50 MiB;
- search retains at most 500 candidates, each for 15 minutes;
- EPUB/FB2.ZIP downloads must have a ZIP signature and PDFs a `%PDF-` signature, with compatible
  content types;
- downloads use a private `.part` file, compute SHA-256 while streaming, remove failed partials,
  and never overwrite a different existing file;
- downloaded publications are never executed or rendered;
- EPUB/FB2 ZIP extraction is in-memory and bounded by entry count, per-entry size and total text;
- PDF extraction is bounded by page count and total text; image-only books require OCR, which is
  not included;
- one `library_read` call returns at most 20,000 characters.

See [SECURITY.md](SECURITY.md) for the trust model and vulnerability reporting instructions.

## Development

```bash
npm run dev            # run the server directly with tsx
npm run typecheck      # tsc --noEmit
npm test               # vitest, using fixture OPDS documents under fixtures/
npm run test:coverage  # vitest with a coverage report under coverage/
npm run build          # compile to dist/
```

Every pull request runs `typecheck`, `build` and `test:coverage` via
[`.github/workflows/ci.yml`](.github/workflows/ci.yml). On every push to `main`,
[`.github/workflows/coverage-badge.yml`](.github/workflows/coverage-badge.yml) recomputes the
coverage badge.

## Generic mode notes

- Only `http:`/`https:` URLs are accepted; other schemes are rejected before a generic request.
- Generic downloads are capped at 200MB by default and written under a sanitized filename in the
  configured download directory.
- Generic browse/search returns one page at a time. Follow `navigation.next` to continue.
